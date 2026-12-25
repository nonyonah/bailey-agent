"""Bounded client for the commerce v1 API. The key stays in this process only."""
from decimal import Decimal, InvalidOperation
import json
import re
import socket
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler


class CommerceError(ValueError):
    """A refusal or failure, carrying the API's own error code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _unreachable(exc, timeout):
    """Why a call never got an answer, in words the person on the other end can act on.

    A bare "unavailable" hides the difference between a name that does not resolve,
    a refusing port and a slow server, which is the difference between a DNS change,
    a dead process and a timeout."""
    if isinstance(exc, URLError):
        cause = exc.reason
        if isinstance(cause, socket.gaierror):
            return 'the API host does not resolve'
        if isinstance(cause, ConnectionRefusedError):
            return 'the API refused the connection'
        if isinstance(cause, TimeoutError):
            return f'the API did not answer within {timeout}s'
        return str(cause) or cause.__class__.__name__
    if isinstance(exc, TimeoutError):
        return f'the API did not answer within {timeout}s'
    return getattr(exc, 'strerror', None) or exc.__class__.__name__


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class CommerceClient:
    """Fixed origin, no redirects, bounded response, no retry that could double-buy."""

    def __init__(self, base_url, api_key, opener=None, timeout=45):
        parts = urlsplit(base_url.rstrip('/'))
        if parts.scheme != 'https' and not (parts.scheme == 'http' and parts.hostname in ('127.0.0.1', 'localhost')):
            raise CommerceError('invalid_input', 'commerce API must be https')
        if not parts.netloc:
            raise CommerceError('invalid_input', 'commerce API base URL is invalid')
        if not isinstance(api_key, str) or len(api_key) < 20:
            raise CommerceError('unauthorized', 'a commerce API key is required')
        self.origin = f'{parts.scheme}://{parts.netloc}'
        self._key = api_key
        self.opener = opener or build_opener(NoRedirect())
        self.timeout = timeout

    def _call(self, method, path, body=None):
        data = None if body is None else json.dumps(body, sort_keys=True).encode()
        request = Request(self.origin + path, method=method, data=data, headers={
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'X-API-Key': self._key,
            'X-Client': 'bailey',
            'User-Agent': 'Bailey-commerce/0.1',
            # A tunnel (ngrok) may serve a browser-warning page without this.
            'ngrok-skip-browser-warning': 'true',
        })
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(1_048_577)
        except HTTPError as exc:
            try:
                payload = json.loads(exc.read(65_536) or b'{}')
            except (ValueError, UnicodeError):
                payload = {}
            raise CommerceError(payload.get('error', 'internal'),
                                payload.get('message', f'commerce API returned HTTP {exc.code}')) from None
        except (URLError, TimeoutError, OSError) as exc:
            raise CommerceError('store_unavailable',
                                f'commerce API unreachable at {self.origin}: '
                                f'{_unreachable(exc, self.timeout)}; nothing was started') from None
        if len(raw) > 1_048_576:
            raise CommerceError('internal', 'commerce API response exceeded the size limit')
        try:
            return json.loads(raw, parse_float=Decimal)
        except (ValueError, UnicodeError):
            raise CommerceError('internal', 'commerce API returned invalid JSON') from None

    def warm(self, timeout=75):
        """Best effort: wake a sleeping instance before a purchase needs it.

        A free-tier service that slept answers its first request late, and that wait
        lands on whatever the person was doing. The health route has no side effects,
        so paying it here costs nothing and moves the delay off the purchase. Never
        raises: a warm-up that fails just means the next call reports its own fault."""
        request = Request(self.origin + '/healthz', method='GET', headers={
            'Accept': 'application/json',
            'User-Agent': 'Bailey-commerce/0.1',
            'ngrok-skip-browser-warning': 'true',
        })
        try:
            with self.opener.open(request, timeout=timeout) as response:
                response.read(4096)
        except Exception:
            return False
        return True

    def search(self, query, user_ref=None, category=None, limit=10, merchant=None, city=None,
               origin=None, destination=None, departure_date=None, adults=None, check_in=None, check_out=None):
        if not isinstance(query, str) or not query.strip() or len(query) > 200:
            raise CommerceError('invalid_input', 'search needs a query of up to 200 characters')
        payload = {'query': query.strip(), 'limit': int(limit)}
        if category:
            payload['category'] = category
        if user_ref:
            payload['user_ref'] = user_ref
        if merchant:
            payload['merchant'] = merchant
        if city:
            payload['city'] = city
        if origin:
            payload['origin'] = origin
        if destination:
            payload['destination'] = destination
        if departure_date:
            payload['departure_date'] = departure_date
        if adults:
            payload['adults'] = int(adults)
        if check_in:
            payload['check_in'] = check_in
        if check_out:
            payload['check_out'] = check_out
        return self._call('POST', '/v1/search', payload)

    def item(self, item_id):
        return self._call('GET', f'/v1/items/{quote(item_id)}')

    def quote(self, item_id, delivery, quantity=1, mode='handoff', user_ref=None, guest=None, showing=None, traveler=None, payment_method=None, special_requests=None):
        payload = {'item_id': item_id, 'quantity': int(quantity), 'mode': mode, 'delivery': delivery}
        if user_ref:
            payload['user_ref'] = user_ref
        if guest:
            payload['guest'] = guest
        if showing:
            payload['showing'] = showing
        if traveler:
            payload['traveler'] = traveler
        if payment_method:
            payload['payment_method'] = payment_method
        if special_requests is not None:
            payload['special_requests'] = special_requests
        return self._call('POST', '/v1/quote', payload)

    def buy(self, quote_id, mode, idempotency_key, max_spend, user_ref):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', idempotency_key or ''):
            raise CommerceError('invalid_input', 'idempotency key must be 1 to 100 url-safe characters')
        payload = {'quote_id': quote_id, 'idempotency_key': idempotency_key,
                   'max_spend': max_spend, 'user_ref': user_ref}
        if mode:
            payload['mode'] = mode
        return self._call('POST', '/v1/orders', payload)

    def order(self, order_id):
        if not re.fullmatch(r'ord_[0-9a-f]{24}', order_id or ''):
            raise CommerceError('invalid_input', 'order id is not a commerce order')
        return self._call('GET', f'/v1/orders/{order_id}')

    def cancel(self, order_id):
        if not re.fullmatch(r'ord_[0-9a-f]{24}', order_id or ''):
            raise CommerceError('invalid_input', 'order id is not a commerce order')
        return self._call('POST', f'/v1/orders/{order_id}/cancel', {})

    def pay_card(self, order_id):
        """Ask the vault to pay an approved order on the merchant's own checkout."""
        if not re.fullmatch(r'ord_[0-9a-f]{24}', order_id or ''):
            raise CommerceError('invalid_input', 'order id is not a commerce order')
        return self._call('POST', f'/v1/orders/{order_id}/pay-card', {})

    def place_order(self, order_id):
        """Fill the cart at the store for the person to log in and pay there."""
        if not re.fullmatch(r'ord_[0-9a-f]{24}', order_id or ''):
            raise CommerceError('invalid_input', 'order id is not a commerce order')
        return self._call('POST', f'/v1/orders/{order_id}/place', {})

    def place_transfer(self, order_id, delivery):
        """Create the order at the merchant and read the bank account its payment page states."""
        if not re.fullmatch(r'ord_[0-9a-f]{24}', order_id or ''):
            raise CommerceError('invalid_input', 'order id is not a commerce order')
        return self._call('POST', f'/v1/orders/{order_id}/place-transfer', {'address': delivery})

    def login(self, merchant='jumia', user_ref=None):
        """Where the person signs in themselves; we never take a password or code."""
        if not re.fullmatch(r'[a-z0-9_-]{1,40}', merchant or ''):
            raise CommerceError('invalid_input', 'merchant name is not recognized')
        query = f'?user_ref={quote(user_ref)}' if user_ref else ''
        return self._call('GET', f'/v1/sessions/{merchant}{query}')

    def store_signin(self, merchant, user_ref, city=None, device=None):
        """A link where the person signs in to a store themselves; the browser keeps the session."""
        if merchant not in ('konga', 'jumia'):
            raise CommerceError('invalid_input', 'store_signin is for konga or jumia')
        if not user_ref:
            raise CommerceError('invalid_input', 'a user_ref is required for store_signin')
        payload = {'user_ref': user_ref}
        if city:
            payload['city'] = str(city)[:80]
        if device in ('desktop', 'mobile'):
            payload['device'] = device
        return self._call('POST', f'/v1/sessions/{merchant}/signin', payload)

    def konga_signin(self, user_ref, city=None, device=None):
        """A Konga sign-in link. Kept for callers that named the store."""
        return self.store_signin('konga', user_ref, city=city, device=device)

    def link_session(self, storage_state, merchant='jumia', user_ref=None, ttl_seconds=None):
        if not isinstance(storage_state, dict):
            raise CommerceError('invalid_input', 'storage_state must be a Playwright storage state object')
        payload = {'storage_state': storage_state}
        if user_ref:
            payload['user_ref'] = user_ref
        if ttl_seconds:
            payload['ttl_seconds'] = int(ttl_seconds)
        return self._call('POST', f'/v1/sessions/{merchant}', payload)

    def unlink_session(self, merchant='jumia', user_ref=None):
        query = f'?user_ref={quote(user_ref)}' if user_ref else ''
        return self._call('DELETE', f'/v1/sessions/{merchant}{query}')

    def signin_handoff(self, origin, label=None, kind='password'):
        """One-time link where the person types a secret this process never sees."""
        if not isinstance(origin, str) or not re.fullmatch(r'https?://[^\s/]{1,200}', origin):
            raise CommerceError('invalid_input', 'a page origin is required')
        if kind not in ('password', 'code'):
            raise CommerceError('invalid_input', 'kind must be password or code')
        payload = {'origin': origin, 'kind': kind}
        if label:
            payload['label'] = str(label)[:120]
        return self._call('POST', '/v1/signin', payload)

    def signin_claim(self, token):
        """Read the password once, for the browser to type."""
        if not re.fullmatch(r'[a-f0-9]{32}', token or ''):
            raise CommerceError('invalid_input', 'that is not a sign-in token')
        return self._call('POST', f'/v1/signin/{token}/claim', {})

    def vault_link(self, user_ref):
        """A link where the person stores their own card; we only learn their Agentcard user id."""
        if not user_ref:
            raise CommerceError('invalid_input', 'a user_ref is required for vault_link')
        return self._call('POST', '/v1/vault/session', {'user_ref': user_ref})

    def vault_card(self, user_ref):
        """Whether this person has a stored card, and in which mode."""
        if not user_ref:
            raise CommerceError('invalid_input', 'a user_ref is required for vault_card')
        return self._call('GET', f'/v1/vault/card?user_ref={quote(user_ref)}')

    def vault_session(self, session_id):
        if not re.fullmatch(r'vs_[A-Za-z0-9]{8,}', session_id or ''):
            raise CommerceError('invalid_input', 'that is not a vault session id')
        return self._call('GET', f'/v1/vault/session/{session_id}')

    def transfer_prepare(self, to, amount, network='devnet'):
        """A plain SOL move, gated by the same approve link as a swap."""
        return self._call('POST', '/v1/transfer/prepare', {
            'to': to, 'amount': str(amount), 'network': network})

    def stocks(self, chain=None):
        """The tokenized stocks this deployment can buy, on either rail, and the limits it enforces."""
        suffix = f'?chain={quote(str(chain))}' if chain else ''
        return self._call('GET', f'/v1/stocks{suffix}')

    def buy_stock(self, symbol, amount, user_ref, chain=None):
        payload = {'symbol': str(symbol), 'amount': str(amount), 'user_ref': user_ref}
        if chain:
            payload['chain'] = str(chain)
        return self._call('POST', '/v1/stocks/buy', payload)

    def create_stock_plan(self, symbol, amount, frequency, user_ref, rule=None, chain=None):
        payload = {'symbol': str(symbol), 'amount': str(amount), 'frequency': str(frequency), 'user_ref': user_ref}
        if rule:
            payload['rule'] = rule
        if chain:
            payload['chain'] = str(chain)
        return self._call('POST', '/v1/stocks/plans', payload)

    def stock_plans(self, user_ref):
        return self._call('GET', f'/v1/stocks/plans?user_ref={quote(str(user_ref))}')

    def cancel_stock_plan(self, plan_id, user_ref):
        return self._call('POST', f'/v1/stocks/plans/{quote(str(plan_id))}/cancel', {'user_ref': user_ref})

    def stock_attempts(self, user_ref):
        return self._call('GET', f'/v1/stocks/attempts?user_ref={quote(str(user_ref))}')

    def stock_portfolio(self, user_ref):
        """What is held, priced against the last price seen, and the week's cap left."""
        return self._call('GET', f'/v1/stocks/positions?user_ref={quote(str(user_ref))}')

    def swap_wallet(self):
        """The agent's own Solana wallet, so the person can be shown where to send SOL."""
        return self._call('GET', '/v1/swap/wallet')

    def swap_quote(self, input_symbol, output_symbol, amount, slippage_bps=50):
        return self._call('POST', '/v1/swap/quote', {
            'input': input_symbol, 'output': output_symbol, 'amount': str(amount), 'slippage_bps': int(slippage_bps)})

    def swap_prepare(self, input_symbol, output_symbol, amount, wallet=None, slippage_bps=50, mode='agent'):
        payload = {'input': input_symbol, 'output': output_symbol, 'amount': str(amount),
                   'slippage_bps': int(slippage_bps), 'mode': mode}
        if mode == 'wallet':
            if not re.fullmatch(r'[1-9A-HJ-NP-Za-km-z]{32,44}', wallet or ''):
                raise CommerceError('invalid_input', 'a Solana wallet address is required to build the swap')
            payload['wallet'] = wallet
        return self._call('POST', '/v1/swap/prepare', payload)

    def summary(self):
        return self._call('GET', '/v1/usage/summary')


def naira(amount):
    """Decimal text to exact kobo. Only the API's own text ever lands here."""
    try:
        value = Decimal(str(amount))
    except (InvalidOperation, ValueError) as exc:
        raise CommerceError('invalid_input', 'amount must be decimal text') from exc
    kobo = value * 100
    if kobo != kobo.to_integral_value() or value <= 0:
        raise CommerceError('invalid_input', 'amount must be a positive naira value')
    return int(kobo)


def from_env(env):
    base = env.get('BAILEY_COMMERCE_API_URL', '')
    key = env.get('BAILEY_COMMERCE_API_KEY', '')
    if not base or not key:
        raise CommerceError('internal', 'the commerce service is not configured; ask the operator')
    return CommerceClient(base, key)
