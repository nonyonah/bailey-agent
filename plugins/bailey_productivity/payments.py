"""Agent-facing payment prototype. No external writes, credentials or signing."""
import json
from pathlib import Path
from .payment_provider import PaycrestPublicClient
from .payment_store import Prototype

SCHEMA = {
    'name': 'bailey_payments',
    'description': (
        'Nigeria/Base/Paycrest prototype. Use wallet_address when asked for your/Bailey agent wallet address or deposit address. '
        'It reads the configured Privy address for Base Sepolia; never invent an address or use a personal wallet. '
        'Use wallet_balance for the authenticated user\'s live Base Sepolia balances. '
        'Use testnet_self_transfer to PREPARE a fixed 0.01 test USDC self-transfer with gas sponsorship; external passkey approval required. '
        'Use test_status to check authorized, submitting, broadcast or confirmed; authorization is not completion. '
        'Public rate previews and NGN institutions; '
        'prepare simulation proposals and enrolled iMessage tester fund_test/buy_test requests with external passkey review. Use tester_summary, test_catalog and test_status to inspect. No live order, transfer, '
        'card charge or card balance access. Passkey approval happens on the external review site only. Paycrest pays bank accounts, '
        'including a card-associated account only when the issuer supports that route. '
        'Onboard is a payments app, not a required infrastructure provider. '
        'Never collect card PAN/CVC, bank account numbers or wallet secrets in this tool. '
        'Explain simulation and distinguish NGN bank payout from card funding. '
        'Report tester_summary display_balance verbatim: units are integer minor units, not currency amounts. '
        'Simulation receipts require settled status; onchain success requires confirmed status and a verified transaction hash.'),
    'parameters': {'type': 'object', 'additionalProperties': False,
        'properties': {
            'action': {'type': 'string', 'enum': ['capabilities', 'wallet_address', 'wallet_balance', 'rate', 'institutions',
                                                 'prepare_simulation', 'list', 'status', 'cancel',
                                                 'tester_summary', 'fund_test', 'buy_test', 'test_status', 'stop_tests', 'test_catalog', 'testnet_receipt', 'testnet_self_transfer']},
            'amount': {'type': 'string', 'description': 'Stablecoin amount as decimal text, >0 and <=100; not an NGN amount.'},
            'token': {'type': 'string', 'enum': ['USDC', 'USDT']},
            'proposal_id': {'type': 'string'},
            'item': {'type': 'string', 'enum': ['demo-notebook','demo-subscription']},
            'tx_hash': {'type': 'string', 'description': 'Base Sepolia transaction hash; network receipt is not proof of fiat payout.'},
            'request_key': {'type': 'string', 'maxLength': 100, 'description': 'Reuse for retries of the same request; change for a new request.'}},
        'required': ['action']}}

CAPABILITIES = {
    'market': 'Nigeria', 'network': 'base', 'provider': 'paycrest',
    'kyb': 'Owner reports completed; authenticated API access not verified',
    'verve': 'excluded', 'live_payments': False, 'chat_payment_approval': False,
    'tools': 'Public rate reads; local simulation proposals; enrolled iMessage tester funding/shop rehearsals with passkey review',
    'testnet': 'Base Sepolia (84532); public wallet reads and wallet-signed self-transfer on review site; Paycrest fiat and merchant legs remain simulated',
    'funding_routes': [
        'Paycrest converts Base stablecoins to NGN paid into an eligible bank account',
        'A card-associated bank account may fund that card if supported by its issuer',
        'Stablecoin or bank-account funding can instead be completed in the card app'],
    'not_verified': ['Specific card/issuer funding acceptance', 'Card balance',
                     'Direct stablecoin-to-card API', 'Merchant checkout integration'],
    'onboard': 'A payments app, not required Bailey infrastructure',
    'approval': 'Enrolled test actions use external passkey verification; no chat yes or mainnet execution' ,
}


def store(home):
    home = Path(home)
    if home.is_symlink() or not home.is_dir() or home.stat().st_mode & 0o077:
        raise ValueError('Payment prototype requires a private Hermes home')
    path = home / 'bailey-payment-prototype.db'
    if path.is_symlink() or (path.exists() and path.stat().st_mode & 0o077):
        raise ValueError('Payment prototype database must be private and not symlinked')
    return Prototype(path)


def tester_identity():
    # Pinned Hermes task-local route, never an argument chosen by the model.
    from gateway.session_context import get_session_env, bound_session_key
    if not bound_session_key() or get_session_env('HERMES_SESSION_PLATFORM') != 'photon':
        raise ValueError('Tester tools require an authenticated iMessage session')
    if get_session_env('HERMES_SESSION_CHAT_TYPE') not in ('dm', 'direct', 'private'):
        raise ValueError('Tester payment tools are direct-message only')
    user = get_session_env('HERMES_SESSION_USER_ID')
    if not user:
        raise ValueError('Verified sender identity unavailable')
    return 'photon:' + user


def tester_dispatch(args):
    import os
    from .payment_engine import Engine, CATALOG
    origin = os.environ.get('BAILEY_PAYMENT_ORIGIN', '')
    path = os.environ.get('BAILEY_PAYMENT_DB', '')
    if not origin.startswith('https://') or not path:
        raise ValueError('Tester approval service is not configured')
    engine = Engine(path)
    user = engine.user_channel(tester_identity())
    action = args['action']
    if action == 'wallet_address':
        return engine.wallet(user)
    if action == 'wallet_balance':
        from .payment_testnet import balances
        return balances(engine.wallet(user)['address'])
    if action == 'testnet_self_transfer':
        if not Path('/etc/bailey/testnet-worker-ready').is_file():
            raise ValueError('Sponsored test transfers await private signer configuration; no approval or transfer created')
        result=engine.prepare(user,'testnet_self_transfer',request_key=args.get('request_key'))
        return {**result,'approval_url':origin+'/#proposal='+result['id'],
                'approval_required':'Review 0.01 test USDC self-transfer and verify your passkey. Gas sponsorship requested.'}
    if action == 'testnet_receipt':
        from .payment_testnet import receipt
        return receipt(args.get('tx_hash'))
    if action == 'tester_summary':
        return {**engine.summary(user), 'review_site': origin, 'testnet_chain_id': 84532}
    if action == 'test_catalog':
        return {'mode': 'SIMULATION', 'items': [{'id': k, 'merchant': v[0], 'title': v[1], 'price_sim_ngn': str(v[2]/100)} for k,v in CATALOG.items()]}
    if action in ('fund_test', 'buy_test'):
        if args.get('token', 'USDC') != 'USDC':
            raise ValueError('Tester workflow uses USDC fixtures only')
        result = engine.prepare(user, 'fund' if action == 'fund_test' else 'purchase',
                                args.get('amount'), args.get('item'), args.get('request_key'))
        return {**result, 'approval_url': origin + '/#proposal=' + result['id'],
                'approval_required': 'Open review link and verify your enrolled passkey; chat cannot approve'}
    if action == 'test_status':
        return engine.get(user, args.get('proposal_id'))
    if action == 'stop_tests':
        return engine.stop(user)
    raise ValueError('Unknown tester action')


def dispatch(args, home=None, client=None):
    if not isinstance(args, dict) or set(args) - {'action', 'amount', 'token', 'proposal_id', 'item', 'request_key', 'tx_hash'}:
        raise ValueError('Unsupported payment tool arguments')
    action = args.get('action')
    if action in ('wallet_address','wallet_balance','tester_summary','fund_test','buy_test','test_status','stop_tests','test_catalog','testnet_receipt','testnet_self_transfer'):
        return tester_dispatch(args)
    if action == 'capabilities':
        return dict(CAPABILITIES)
    if action == 'rate':
        return (client or PaycrestPublicClient()).rate(args.get('amount'), args.get('token', 'USDC'))
    if action == 'institutions':
        return (client or PaycrestPublicClient()).institutions()
    if home is None:
        from hermes_constants import get_hermes_home
        home = get_hermes_home()
    app = store(home)
    if action == 'prepare_simulation':
        return app.prepare(args.get('amount'), args.get('token', 'USDC'))
    if action == 'list':
        return {'mode': 'SIMULATION', 'proposals': app.orders()[:50]}
    if action in ('status', 'cancel'):
        identifier = args.get('proposal_id')
        if not isinstance(identifier, str) or not identifier:
            raise ValueError('Proposal ID required')
        with app.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM orders WHERE id=?', (identifier,)).fetchone()
            if row is None:
                raise ValueError('Unknown simulation proposal')
            if action == 'cancel':
                if row['status'] != 'proposed':
                    raise ValueError('Only an unexecuted simulation proposal can be cancelled')
                db.execute("UPDATE orders SET status='cancelled' WHERE id=?", (identifier,))
            return {'mode': 'SIMULATION', 'proposal_id': identifier,
                    'status': 'cancelled' if action == 'cancel' else row['status'],
                    'preview': json.loads(row['preview']), 'simulated_receipt': row['receipt'],
                    'live_funds_moved': False}
    raise ValueError('Unsupported payment action; live execution and approval are unavailable')


def handle(args, **kwargs):
    try:
        return json.dumps({'success': True, 'result': dispatch(args)}, ensure_ascii=False)
    except (ValueError, TypeError) as exc:
        return json.dumps({'success': False, 'error': str(exc), 'live_funds_moved': False})
    except Exception:
        return json.dumps({'success': False, 'error': 'Payment prototype unavailable; no live action was attempted'})
