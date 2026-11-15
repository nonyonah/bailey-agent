"""Paycrest v2 Base/NGN contract adapter. Contains no live write method."""
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import json
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, HTTPRedirectHandler


class PaycrestError(ValueError):
    pass


def amount_string(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{1,8}(?:\.\d{1,6})?', value):
        raise ValueError('Use a decimal string with at most six fractional digits')
    amount = Decimal(value)
    if amount <= 0 or amount > Decimal('100'):
        raise ValueError('Prototype amount must be greater than zero and at most 100')
    return format(amount, 'f')


def positive_decimal(value):
    try:
        result = Decimal(str(value))
    except InvalidOperation as exc:
        raise PaycrestError('Invalid provider rate') from exc
    if not result.is_finite() or result <= 0:
        raise PaycrestError('Invalid provider rate')
    return result


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class PaycrestPublicClient:
    """Fixed HTTPS origin, bounded response/timeout, no credentials or retries."""
    def __init__(self, opener=None):
        self.opener = opener or build_opener(NoRedirect())

    def _get(self, path):
        request = Request('https://api.paycrest.io/v2' + path,
                          headers={'Accept': 'application/json', 'User-Agent': 'Bailey-prototype/0.1'})
        try:
            with self.opener.open(request, timeout=15) as response:
                if response.status != 200:
                    raise PaycrestError('Paycrest returned an unexpected HTTP status')
                raw = response.read(1_048_577)
            if len(raw) > 1_048_576:
                raise PaycrestError('Paycrest response exceeded size limit')
            envelope = json.loads(raw, parse_float=Decimal)
        except HTTPError as exc:
            raise PaycrestError(f'Paycrest HTTP {exc.code}; no order was created') from None
        except (URLError, TimeoutError, OSError):
            raise PaycrestError('Paycrest unavailable; no order was created') from None
        except (ValueError, UnicodeError):
            raise PaycrestError('Paycrest returned invalid JSON') from None
        if not isinstance(envelope, dict) or envelope.get('status') != 'success' or 'data' not in envelope:
            raise PaycrestError('Paycrest response did not indicate success')
        return envelope['data']

    def rate(self, amount, token='USDC'):
        if token not in ('USDC', 'USDT'):
            raise ValueError('Prototype supports USDC or USDT on Base only')
        value = self._get(f'/rates/base/{token}/{amount_string(amount)}/NGN')
        sell = value.get('sell') if isinstance(value, dict) else None
        if not isinstance(sell, dict) or 'rate' not in sell:
            raise PaycrestError('No off-ramp liquidity quote returned')
        rate = positive_decimal(sell['rate'])
        return {'mode': 'public_rate_preview', 'network': 'base', 'token': token,
                'currency': 'NGN', 'amount': amount_string(amount), 'rate': str(rate),
                'indicativePayout': str(Decimal(amount) * rate),
                'feesFinal': False, 'executableQuote': False}

    def institutions(self):
        value = self._get('/institutions/NGN')
        if not isinstance(value, list) or any(
            not isinstance(item, dict) or not all(isinstance(item.get(k), str) for k in ('code', 'name', 'type'))
            for item in value
        ):
            raise PaycrestError('Malformed institution list')
        return value

    def tokens(self):
        return self._get('/tokens')


@dataclass(frozen=True)
class FundingIntent:
    amount: str
    token: str
    institution: str
    account_identifier: str
    account_name: str
    refund_address: str
    reference: str

    def payload(self):
        if self.token not in ('USDC', 'USDT'):
            raise ValueError('Choose USDC or USDT on Base')
        if not re.fullmatch(r'[A-Z0-9]{4,20}', self.institution):
            raise ValueError('Invalid institution code')
        if not re.fullmatch(r'\d{10}', self.account_identifier):
            raise ValueError('NGN bank account must contain ten digits, not a card PAN')
        if not self.account_name.strip() or len(self.account_name) > 100:
            raise ValueError('Account name required')
        if not re.fullmatch(r'0x[0-9a-fA-F]{40}', self.refund_address) or int(self.refund_address[2:], 16) == 0:
            raise ValueError('Nonzero EVM refund address required')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', self.reference):
            raise ValueError('Invalid client reference')
        return {'amount': amount_string(self.amount), 'amountIn': 'crypto',
                'source': {'type': 'crypto', 'currency': self.token, 'network': 'base',
                           'refundAddress': self.refund_address},
                'destination': {'type': 'fiat', 'currency': 'NGN', 'recipient': {
                    'institution': self.institution, 'accountIdentifier': self.account_identifier,
                    'accountName': self.account_name.strip(), 'memo': 'Bailey funding'}},
                'reference': self.reference}
