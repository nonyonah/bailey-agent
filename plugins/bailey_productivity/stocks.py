"""Agent-facing tokenized-stock tool: a catalogue, one-off buys and repeating plans.

Same shape as the commerce tool: this only *asks*, the service enforces the
limits, and nothing here can approve a payment or sign a transaction. A plan that
is already running is named here; a plan's scheduled runs happen in the commerce
worker, not in this process.
"""
import json
import logging
import os
from decimal import Decimal, InvalidOperation

from .payments import tester_identity
from bailey.commerce.client import CommerceClient, CommerceError, from_env

log = logging.getLogger(__name__)

MAX_BUY_USD = Decimal('5')
FREQUENCIES = ('daily', 'weekly')
RULES = ('always', 'dip')
# base is Coinbase's tokenized stocks; solana is Jupiter's routing over CoinGecko's catalogue.
CHAINS = ('base', 'solana')
CAPABILITIES = {
    'market': 'Base mainnet (8453) for real buys, Base Sepolia for the mock',
    'asset': 'Coinbase tokenized stocks, bought with USDC',
    'limits_enforced_by': 'the commerce service, in code; this tool cannot raise them',
    'approval': 'Creating, editing or cancelling a plan and every mainnet buy need your passkey on the review site. A scheduled run inside the limits does not ask.',
    'rules': ('A plan can buy every run (always), or only when the stock is under its own trailing average '
              'by a set percentage (dip). A dip plan records why it held back.'),
    'commands': 'stocks, buy 2 AAPL, dca AAPL 5 weekly, dca AAPL 5 weekly dip 3, plans, portfolio, cancel <id>',
}

SCHEMA = {
    'name': 'bailey_stocks',
    'description': (
        'Buy tokenized stocks on Base with USDC, one at a time or on a schedule. '
        'Use list when the person says "stocks", or asks what they can buy. '
        'Use buy for one purchase now; the person says "buy 2 AAPL". '
        'Use plan_create when they say "dca AAPL 5 weekly": symbol, USDC per run, and daily or weekly. '
        'A plan rule is always (default) or dip; "dca AAPL 5 weekly dip 3" means buy only when AAPL is 3% '
        'under its own 7-day average. '
        'Use plans for "plans" and plan_cancel for "cancel <id>". '
        'Use portfolio when they ask how their investments are doing: cost, value, gain or loss, and the week left. '
        'Use attempts to answer why a buy did not happen: every attempt is logged with its reason. '
        'The service enforces the per-buy cap, the weekly cap, the symbol allowlist and a global switch in code, '
        'so never promise a buy it might refuse and never invent a limit: report the refusal it returns in plain words. '
        'On the mock network nothing is signed and the id says mock; never present a mock fill as a real purchase. '
        'A scheduled run inside the limits buys without asking, so say plainly that a plan will spend on its own. '
        'Never ask for a seed phrase, private key or card number, and never claim a trade you have not been told succeeded.'
    ),
    'parameters': {'type': 'object', 'additionalProperties': False,
        'properties': {
            'action': {'type': 'string', 'enum': ['capabilities', 'list', 'buy', 'plan_create', 'plans',
                                                 'plan_cancel', 'attempts', 'positions', 'portfolio']},
            'rule': {'type': 'string', 'enum': list(RULES),
                     'description': 'always buys every run; dip waits for a price below the trailing average.'},
            'dip_pct': {'type': 'string', 'maxLength': 5,
                        'description': 'For a dip rule: how far under the average, in percent. Default 3.'},
            'window_days': {'type': 'integer', 'minimum': 1, 'maximum': 30,
                            'description': 'For a dip rule: the trailing window in days. Default 7.'},
            'symbol': {'type': 'string', 'maxLength': 10,
                       'description': 'Onchain symbol such as AAPLc. A bare ticker is resolved by the service when unambiguous.'},
            'amount': {'type': 'string', 'maxLength': 12,
                       'description': 'USDC amount as decimal text: per buy, or per run for a plan.'},
            'frequency': {'type': 'string', 'enum': list(FREQUENCIES)},
            'chain': {'type': 'string', 'enum': CHAINS,
                      'description': 'base fills through Coinbase’s tokenized stocks; solana fills through Jupiter, with CoinGecko pricing and a liquidity gate.'},
            'plan_id': {'type': 'string', 'maxLength': 32},
            'request_key': {'type': 'string', 'maxLength': 100,
                            'description': 'Reuse for a retry of the same request; change it for a new one.'}},
        'required': ['action']}}

ALLOWED_KEYS = {'action', 'symbol', 'amount', 'frequency', 'rule', 'dip_pct', 'window_days', 'plan_id', 'request_key', 'chain'}


def _client():
    return from_env(os.environ)


def _usd(value):
    """Decimal text only, and never above this tool's own ceiling, the service's second check."""
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError('an amount in USDC is required, such as 2 or 1.50') from exc
    if amount != amount.quantize(Decimal('0.01')) or amount <= 0:
        raise ValueError('a USDC amount has at most two decimals and must be positive')
    if amount > MAX_BUY_USD:
        raise ValueError(f'a single buy is at most {MAX_BUY_USD} USDC at a time')
    return f'{amount:.2f}'


def _rule(args):
    """The plan's rule, refused here if it is a shape the service would reject."""
    kind = (args.get('rule') or 'always').strip().lower()
    if kind not in RULES:
        raise ValueError('a plan rule is always or dip')
    if kind == 'always':
        return {'kind': 'always'}
    dip_pct = args.get('dip_pct')
    window_days = args.get('window_days')
    rule = {'kind': 'dip'}
    if dip_pct is not None:
        try:
            value = Decimal(str(dip_pct))
        except (InvalidOperation, ValueError, TypeError) as exc:
            raise ValueError('a dip percentage is required, such as 3') from exc
        if value <= 0 or value > 50:
            raise ValueError('a dip rule buys below the trailing average by 0.1% to 50%')
        rule['dip_pct'] = float(value)
    if window_days is not None:
        if not isinstance(window_days, int) or window_days < 1 or window_days > 30:
            raise ValueError('a dip rule looks back 1 to 30 days')
        rule['window_days'] = window_days
    return rule


def dispatch(args, client=None):
    if not isinstance(args, dict) or set(args) - ALLOWED_KEYS:
        raise ValueError('Unsupported stock tool arguments')
    action = args.get('action')
    if action == 'capabilities':
        return dict(CAPABILITIES)
    api = client or _client()
    if action == 'list':
        chain = (args.get('chain') or '').strip().lower() or None
        catalogue = api.stocks(chain)
        limits = catalogue.get('limits') or {}
        solana = (catalogue.get('solana') or {}).get('stocks') or []
        base = catalogue.get('stocks') or []
        rows = solana if chain == 'solana' else base
        return {
            'network': catalogue.get('network'),
            'enabled': catalogue.get('enabled'),
            'limits': {
                'per_buy': (limits.get('per_buy') or {}).get('amount'),
                'weekly': (limits.get('weekly') or {}).get('amount'),
                'symbols': limits.get('symbols') or [],
            },
            'stocks': rows,
            'solana': catalogue.get('solana') or None,
            'summary': '\n'.join(
                f"{row['symbol']} — {row['name']}" + (f" (${row['price_usd']:.2f})" if row.get('price_usd') else '')
                for row in rows[:25]),
            'instruction': ('Name only stocks on this list. The caps are in USDC and enforced by the service. '
                            'Say which network it is: a mock fill on Sepolia buys nothing real.'),
        }
    identity = tester_identity()
    if action == 'buy':
        symbol = (args.get('symbol') or '').strip()
        if not symbol:
            raise ValueError('which stock? give a symbol such as AAPLc')
        result = api.buy_stock(symbol, _usd(args.get('amount')), identity, chain=args.get('chain'))
        buy = result.get('buy') or {}
        return {**result, 'summary': (f"{buy.get('spent')} USDC → {buy.get('received')} {buy.get('symbol')}"
                                      if buy else 'no buy reported'),
                'instruction': result.get('next_step') or 'Report the result exactly; never round a fill.'}
    if action == 'plan_create':
        symbol = (args.get('symbol') or '').strip()
        frequency = (args.get('frequency') or '').strip().lower()
        if not symbol:
            raise ValueError('which stock? give a symbol such as AAPLc')
        if frequency not in FREQUENCIES:
            raise ValueError('a plan repeats daily or weekly')
        result = api.create_stock_plan(symbol, _usd(args.get('amount')), frequency, identity, rule=_rule(args),
                                       chain=args.get('chain'))
        return {**result,
                'instruction': ('Send the summary, then say plainly that each run spends on its own inside the limits. '
                                'On mainnet, creating the plan needs your passkey on the review site first.')}
    if action == 'plans':
        return api.stock_plans(identity)
    if action == 'plan_cancel':
        plan_id = (args.get('plan_id') or '').strip()
        if not plan_id:
            raise ValueError('which plan? give its id, such as pln_…')
        return api.cancel_stock_plan(plan_id, identity)
    if action == 'attempts':
        return api.stock_attempts(identity)
    if action in ('positions', 'portfolio'):
        portfolio = api.stock_portfolio(identity)
        return {**portfolio,
                'instruction': ('Read the summary line by line: what is held, what it cost, what it is worth now. '
                                'Never invent a price or a gain the service did not report.')}
    raise ValueError('Unknown stock action')


def handle(args, client=None, **kwargs):
    try:
        return json.dumps({'success': True, 'result': dispatch(args, client=client)}, ensure_ascii=False)
    except (CommerceError, ValueError, TypeError) as exc:
        return json.dumps({'success': False, 'error': str(exc),
                           'code': getattr(exc, 'code', 'invalid_input'),
                           'live_funds_moved': False}, ensure_ascii=False)
    except Exception as exc:
        log.exception('stock tool failed before any buy was made')
        return json.dumps({'success': False,
                           'error': f'stock fault before any buy was made: {type(exc).__name__}: {exc}',
                           'code': 'internal', 'live_funds_moved': False}, ensure_ascii=False)
