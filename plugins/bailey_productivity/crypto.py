"""Market data tool: prices in naira, markets, charts and trending, straight from CoinGecko."""
import json

from bailey.crypto.client import CryptoError, ATTRIBUTION, change, from_env, money

SCHEMA = {
    'name': 'bailey_crypto',
    'description': (
        'Live cryptocurrency market data from CoinGecko. Use price for a coin\'s value in naira and dollars, '
        'search to turn a name or ticker into a coin id, markets for the largest coins or a whole category, '
        'alert to watch a price and message the person when it crosses (they do not have to stay in the chat), '
        'portfolio to value a Solana wallet, '
        '(coins_id like "solana-ecosystem" works), coin for supply and all-time high, chart for how it moved '
        'over a week or a month, trending for what people are searching now. '
        'Every number comes from the API at call time: never quote a price from memory, and always name the '
        'source. Amounts are returned already formatted in naira unless asked otherwise. If a coin is not found, '
        'search first and ask which match the person means rather than guessing.'
    ),
    'parameters': {'type': 'object', 'additionalProperties': False,
        'properties': {
            'action': {'type': 'string', 'enum': ['price', 'search', 'markets', 'coin', 'chart', 'trending',
                                                 'portfolio', 'alert', 'alerts', 'alert_cancel']},
            'direction': {'type': 'string', 'enum': ['above', 'below']},
            'threshold': {'type': 'number', 'description': 'Price to watch for, in the chosen currency.'},
            'alert_id': {'type': 'string', 'maxLength': 20},
            'address': {'type': 'string', 'maxLength': 60, 'description': 'A Solana wallet address, for portfolio.'},
            'coins': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 25,
                      'description': 'Coin ids such as solana or bitcoin. Use search when unsure.'},
            'query': {'type': 'string', 'maxLength': 80},
            'coin_id': {'type': 'string', 'maxLength': 80},
            'currency': {'type': 'string', 'enum': ['ngn', 'usd', 'gbp', 'eur']},
            'category': {'type': 'string', 'maxLength': 80, 'description': 'CoinGecko category id, e.g. solana-ecosystem.'},
            'days': {'type': 'integer', 'minimum': 1, 'maximum': 365},
            'limit': {'type': 'integer', 'minimum': 1, 'maximum': 50}},
        'required': ['action']}}

ALLOWED_KEYS = {'action', 'coins', 'query', 'coin_id', 'currency', 'category', 'days', 'limit', 'address',
                'direction', 'threshold', 'alert_id'}
ACTIONS = {'price', 'search', 'markets', 'coin', 'chart', 'trending', 'portfolio', 'alert', 'alerts', 'alert_cancel'}


def _price(api, args):
    ids = args.get('coins') or ([args['coin_id']] if args.get('coin_id') else [])
    if not ids:
        raise CryptoError('invalid_input', 'which coins? pass coin ids, or search for one first')
    data = api.price(ids, 'ngn,usd')
    rows, lines = [], []
    for coin_id, values in data.items():
        row = {
            'id': coin_id,
            'naira': money(values.get('ngn'), 'ngn'),
            'dollars': money(values.get('usd'), 'usd'),
            'change_24h': change(values.get('ngn_24h_change')),
            'market_cap_naira': money(values.get('ngn_market_cap'), 'ngn'),
        }
        rows.append(row)
        lines.append(f"{coin_id.upper()} {row['naira']} ({row['change_24h']} 24h) · {row['dollars']}")
    return {'prices': rows, 'summary': '\n'.join(lines), 'attribution': ATTRIBUTION}


def _search(api, args):
    payload = api.search(args.get('query', ''))
    matches = [{'id': coin['id'], 'symbol': coin['symbol'], 'name': coin['name'],
                'rank': coin.get('market_cap_rank')} for coin in (payload.get('coins') or [])[:8]]
    lines = [f"{match['symbol']} — {match['name']} ({match['id']})" for match in matches]
    return {'matches': matches, 'summary': '\n'.join(lines) or 'nothing matched', 'attribution': ATTRIBUTION}


def _markets(api, args):
    currency = args.get('currency') or 'ngn'
    rows = api.markets(currency, args.get('limit') or 10, 1, args.get('category'))
    coins, lines = [], []
    for row in rows:
        item = {
            'id': row.get('id'),
            'symbol': (row.get('symbol') or '').upper(),
            'name': row.get('name'),
            'price': money(row.get('current_price'), currency),
            'change_24h': change(row.get('price_change_percentage_24h')),
            'market_cap': money(row.get('market_cap'), currency),
        }
        coins.append(item)
        lines.append(f"{item['symbol']} {item['price']} ({item['change_24h']})")
    return {'currency': currency, 'coins': coins, 'summary': '\n'.join(lines), 'attribution': ATTRIBUTION}


def _coin(api, args):
    coin_id = args.get('coin_id')
    if not coin_id:
        raise CryptoError('invalid_input', 'a coin id is required; search first when unsure')
    data = api.coin(coin_id)
    market = data.get('market_data') or {}
    naira = (market.get('current_price') or {}).get('ngn')
    dollars = (market.get('current_price') or {}).get('usd')
    ath = (market.get('ath') or {}).get('usd')
    result = {
        'id': data.get('id'),
        'name': data.get('name'),
        'symbol': (data.get('symbol') or '').upper(),
        'price_naira': money(naira, 'ngn') if naira is not None else None,
        'price_dollars': money(dollars, 'usd') if dollars is not None else None,
        'change_24h': change((market.get('price_change_percentage_24h') or None)),
        'change_7d': change((market.get('price_change_percentage_7d') or None)),
        'all_time_high_dollars': money(ath, 'usd') if ath is not None else None,
        'circulating_supply': market.get('circulating_supply'),
        'categories': [name for name in (data.get('categories') or []) if name][:5],
        'summary': (data.get('description') or {}).get('en', '')[:400],
        'attribution': ATTRIBUTION,
    }
    return result


def _chart(api, args):
    coin_id = args.get('coin_id')
    if not coin_id:
        raise CryptoError('invalid_input', 'a coin id is required for a chart')
    currency = args.get('currency') or 'usd'
    days = args.get('days') or 7
    payload = api.chart(coin_id, days, currency)
    prices = [point[1] for point in (payload.get('prices') or []) if isinstance(point, list) and len(point) > 1]
    if not prices:
        raise CryptoError('not_found', 'no price history came back for that coin')
    first, last = prices[0], prices[-1]
    move = ((last - first) / first * 100) if first else 0.0
    return {
        'id': coin_id,
        'days': days,
        'currency': currency,
        'first': money(first, currency),
        'last': money(last, currency),
        'high': money(max(prices), currency),
        'low': money(min(prices), currency),
        'change': change(move),
        'direction': 'up' if move >= 0 else 'down',
        'summary': f"{coin_id.upper()} over {days}d: {change(move)}, high {money(max(prices), currency)}, low {money(min(prices), currency)}",
        'attribution': ATTRIBUTION,
    }


def _trending(api, args):
    payload = api.trending()
    coins = []
    for entry in (payload.get('coins') or [])[:8]:
        item = entry.get('item') or {}
        data = item.get('data') or {}
        coins.append({
            'id': item.get('id'),
            'symbol': (item.get('symbol') or '').upper(),
            'name': item.get('name'),
            'rank': item.get('market_cap_rank'),
            'change_24h': change(((data.get('price_change_percentage_24h') or {}).get('usd'))),
        })
    lines = [f"{coin['symbol']} — {coin['name']} ({coin['change_24h']} 24h)" for coin in coins]
    return {'coins': coins, 'summary': '\n'.join(lines), 'attribution': ATTRIBUTION}



def _portfolio(api, args):
    """A Solana wallet, valued: balances read on chain, prices read from CoinGecko."""
    from bailey.crypto import solana
    address = args.get('address')
    if not address:
        raise CryptoError('invalid_input', 'a Solana wallet address is required')
    holdings = [item for item in solana.balances(address) if float(item.get('amount') or 0) > 0]
    if not holdings:
        return {'address': address, 'holdings': [], 'total_naira': money(0, 'ngn'), 'total_dollars': money(0, 'usd'),
                'unpriced': 0, 'summary': 'that wallet holds no SOL or tokens', 'attribution': ATTRIBUTION}
    mints = [item['mint'] for item in holdings if item.get('mint')][:40]
    prices = api.token_price(mints, 'ngn,usd')
    rows, total_ngn, total_usd, unpriced = [], 0.0, 0.0, 0
    for item in holdings:
        mint = item.get('mint')
        quote = prices.get(mint) if mint else None
        if not quote:
            unpriced += 1
            continue
        amount = float(item['amount'])
        naira = amount * float(quote.get('ngn') or 0)
        dollars = amount * float(quote.get('usd') or 0)
        total_ngn += naira
        total_usd += dollars
        rows.append({'mint': mint, 'amount': amount, 'value_naira': money(naira, 'ngn'),
                     'value_dollars': money(dollars, 'usd'),
                     'change_24h': change(quote.get('ngn_24h_change'))})
    rows.sort(key=lambda row: float(row['value_dollars'].replace('$', '').replace(',', '') or 0), reverse=True)
    lines = [f"{row['value_naira']} — {row['amount']:,.4f}".rstrip() for row in rows[:8]]
    return {
        'address': address,
        'holdings': rows,
        'total_naira': money(total_ngn, 'ngn'),
        'total_dollars': money(total_usd, 'usd'),
        'unpriced_tokens': unpriced,
        'summary': f"Wallet {address[:4]}…{address[-4:]}: {money(total_ngn, 'ngn')} ({money(total_usd, 'usd')})\n" + '\n'.join(lines),
        'attribution': ATTRIBUTION,
    }



def _alert(api, args):
    """Create a price alert the assistant checks on a timer, not a watch you have to sit in."""
    from bailey.crypto import alerts as store
    coin_id = (args.get('coin_id') or (args.get('coins') or [None])[0] or '').strip()
    if not coin_id:
        raise CryptoError('invalid_input', 'which coin? a coin id is required')
    direction = args.get('direction') or 'above'
    threshold = args.get('threshold')
    if threshold is None:
        raise CryptoError('invalid_input', 'a threshold price is required')
    currency = args.get('currency') or 'ngn'
    try:
        alert = store.add(coin_id, direction, threshold, currency, note=args.get('query'))
    except ValueError as exc:
        raise CryptoError('invalid_input', str(exc)) from None
    return {'alert': alert, 'summary': f"watching {coin_id.upper()} {direction} {money(threshold, currency)}",
            'attribution': ATTRIBUTION}


def _alerts(api, args):
    from bailey.crypto import alerts as store
    items = store.load()
    lines = [f"{item['id']}: {item['coin_id'].upper()} {item['direction']} {money(item['threshold'], item['currency'])}"
             for item in items]
    return {'alerts': items, 'summary': '\n'.join(lines) or 'no alerts are set', 'attribution': ATTRIBUTION}


def _alert_cancel(api, args):
    from bailey.crypto import alerts as store
    alert_id = args.get('alert_id')
    if not alert_id:
        raise CryptoError('invalid_input', 'which alert? pass the id from a list')
    removed = store.remove(alert_id)
    return {'removed': removed, 'summary': f"alert {alert_id} {'cancelled' if removed else 'was not found'}",
            'attribution': ATTRIBUTION}


def dispatch(args, client=None):
    if not isinstance(args, dict) or set(args) - ALLOWED_KEYS:
        raise CryptoError('invalid_input', 'unsupported market data arguments')
    action = args.get('action')
    if action not in ACTIONS:
        raise CryptoError('invalid_input', 'unknown market data action')
    api = client or from_env()
    handler = {'price': _price, 'search': _search, 'markets': _markets, 'coin': _coin,
               'chart': _chart, 'trending': _trending, 'portfolio': _portfolio,
               'alert': _alert, 'alerts': _alerts, 'alert_cancel': _alert_cancel}[action]
    return handler(api, args)


def handle(args, client=None, **kwargs):
    try:
        return json.dumps({'success': True, 'result': dispatch(args, client=client)}, ensure_ascii=False)
    except CryptoError as exc:
        return json.dumps({'success': False, 'error': str(exc), 'code': exc.code}, ensure_ascii=False)
    except (ValueError, TypeError) as exc:
        return json.dumps({'success': False, 'error': str(exc), 'code': 'invalid_input'}, ensure_ascii=False)
    except Exception:
        return json.dumps({'success': False, 'error': 'market data is unavailable right now; nothing was invented',
                           'code': 'unavailable'}, ensure_ascii=False)
