"""CoinGecko market data: prices, markets, charts, trending. Pro root, key from the environment only."""
import json
import os
import re
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

PRO_ROOT = 'https://pro-api.coingecko.com/api/v3'
DEMO_ROOT = 'https://api.coingecko.com/api/v3'
CACHE_SECONDS = 45
MAX_IDS = 25
ATTRIBUTION = 'Data by CoinGecko API'

_SYMBOLS = {'ngn': '₦', 'usd': '$', 'gbp': '£', 'eur': '€'}
_CACHE = {}


class CryptoError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _key():
    value = os.environ.get('COINGECKO_API_KEY', '').strip()
    if not value:
        raise CryptoError('not_configured', 'the market data key is not configured')
    return value


def _root():
    return PRO_ROOT if _key().startswith('CG-') else DEMO_ROOT


class Client:
    """Small, cached, and refuses to invent: every number comes back from a live call."""

    def __init__(self, opener=None, timeout=20):
        self.opener = opener or build_opener()
        self.timeout = timeout

    def _get(self, path, params=None):
        query = ''
        if params:
            pairs = [f'{key}={value}' for key, value in params.items() if value not in (None, '')]
            query = '?' + '&'.join(pairs) if pairs else ''
        url = _root() + path + query
        cached = _CACHE.get(url)
        now = time.time()
        if cached and now - cached[0] < CACHE_SECONDS:
            return cached[1]
        headers = {'Accept': 'application/json', 'User-Agent': 'Bailey-crypto/0.1'}
        if _root() == PRO_ROOT:
            headers['x-cg-pro-api-key'] = _key()
        else:
            headers['x-cg-demo-api-key'] = _key()
        request = Request(url, headers=headers)
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                payload = json.loads(response.read(1_048_577))
        except HTTPError as exc:
            if exc.code == 401:
                raise CryptoError('unauthorized', 'the market data key was refused') from None
            if exc.code == 429:
                raise CryptoError('rate_limited', 'the market data API is rate limiting; try again in a minute') from None
            if exc.code == 404:
                raise CryptoError('not_found', 'that coin or page is not in the market data API') from None
            raise CryptoError('upstream', f'the market data API returned HTTP {exc.code}') from None
        except (URLError, TimeoutError, OSError):
            raise CryptoError('unavailable', 'the market data API is unreachable') from None
        except ValueError:
            raise CryptoError('upstream', 'the market data API returned invalid JSON') from None
        _CACHE[url] = (now, payload)
        if len(_CACHE) > 200:
            for stale in sorted(_CACHE, key=lambda item: _CACHE[item][0])[:100]:
                _CACHE.pop(stale, None)
        return payload

    def price(self, ids, currencies='ngn,usd'):
        wanted = [value.strip().lower() for value in ids if value.strip()][:MAX_IDS]
        if not wanted:
            raise CryptoError('invalid_input', 'at least one coin id is required')
        return self._get('/simple/price', {
            'ids': ','.join(wanted),
            'vs_currencies': currencies,
            'include_24hr_change': 'true',
            'include_market_cap': 'true',
            'precision': 'full',
        })

    def token_price(self, contracts, currencies='ngn,usd'):
        """Prices for many SPL mints in one call, so a wallet costs one credit, not forty."""
        wanted = [str(value).strip() for value in contracts if str(value or '').strip()][:50]
        if not wanted:
            raise CryptoError('invalid_input', 'at least one token address is required')
        return self._get('/simple/token_price/solana', {
            'contract_addresses': ','.join(wanted),
            'vs_currencies': currencies,
            'include_24hr_change': 'true',
        })

    def markets(self, currency='ngn', per_page=10, page=1, category=None):
        return self._get('/coins/markets', {
            'vs_currency': currency,
            'order': 'market_cap_desc',
            'per_page': max(1, min(int(per_page), 50)),
            'page': max(1, int(page)),
            'sparkline': 'false',
            'price_change_percentage': '24h',
            'category': category,
        })

    def search(self, query):
        text = (query or '').strip()
        if len(text) < 2 or len(text) > 80:
            raise CryptoError('invalid_input', 'a search needs 2 to 80 characters')
        return self._get('/search', {'query': text})

    def coin(self, coin_id):
        return self._get(f'/coins/{_slug(coin_id)}', {
            'localization': 'false', 'tickers': 'false', 'market_data': 'true',
            'community_data': 'false', 'developer_data': 'false', 'sparkline': 'false',
        })

    def chart(self, coin_id, days=7, currency='usd'):
        payload = self._get(f'/coins/{_slug(coin_id)}/market_chart', {
            'vs_currency': currency, 'days': max(1, min(int(days), 365)),
        })
        return payload

    def trending(self):
        return self._get('/search/trending')

    def contract(self, platform, address):
        """Map an on-chain token contract to its CoinGecko id."""
        return self._get(f'/coins/{_slug(platform)}/contract/{_slug(address)}')


def _slug(value):
    text = str(value or '').strip().lower()
    if not re.fullmatch(r'[a-z0-9][a-z0-9._-]{0,80}', text):
        raise CryptoError('invalid_input', 'that coin id is not valid')
    return text


def from_env(env=None):
    source = os.environ if env is None else env
    if not source.get('COINGECKO_API_KEY'):
        raise CryptoError('not_configured', 'the market data key is not configured')
    return Client()


def money(value, currency):
    try:
        amount = float(value)
    except (TypeError, ValueError):
        return f'{value} {currency.upper()}'
    symbol = _SYMBOLS.get(currency.lower(), currency.upper() + ' ')
    if amount >= 1000:
        shown = f'{amount:,.0f}'
    elif amount >= 1:
        shown = f'{amount:,.2f}'
    else:
        shown = f'{amount:,.6f}'.rstrip('0').rstrip('.')
    return f'{symbol}{shown}'


def change(value):
    try:
        amount = float(value)
    except (TypeError, ValueError):
        return ''
    sign = '+' if amount >= 0 else ''
    return f'{sign}{amount:.2f}%'
