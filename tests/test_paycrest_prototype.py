import io
import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import HTTPError, URLError
from bailey.payments.paycrest import FundingIntent, PaycrestError, PaycrestPublicClient
from bailey.payments.prototype import Prototype


class Response(io.BytesIO):
    status = 200


class Opener:
    def __init__(self, data=None, error=None):
        self.data, self.error, self.requests = data, error, []

    def open(self, request, timeout):
        self.requests.append(request)
        if self.error:
            raise self.error
        return Response(json.dumps(self.data).encode())


class PaycrestTests(unittest.TestCase):
    def test_rate_uses_base_sell_and_never_sends_credentials(self):
        opener = Opener({'status': 'success', 'data': {'sell': {'rate': '1500.25'}, 'buy': {'rate': '1'}}})
        result = PaycrestPublicClient(opener).rate('10.50')
        self.assertEqual(result['indicativePayout'], '15752.6250')
        request = opener.requests[0]
        self.assertEqual(request.full_url, 'https://api.paycrest.io/v2/rates/base/USDC/10.50/NGN')
        self.assertEqual(request.get_method(), 'GET')
        self.assertFalse(request.has_header('Api-key'))
        self.assertFalse(result['executableQuote'])

    def test_invalid_or_unavailable_quotes_fail_closed(self):
        for data in ({'status': 'error', 'data': {}}, {'status': 'success', 'data': {}},
                     {'status': 'success', 'data': {'sell': {'rate': 'NaN'}}},
                     {'status': 'success', 'data': {'sell': {'rate': '-1'}}}):
            with self.assertRaises(PaycrestError):
                PaycrestPublicClient(Opener(data)).rate('10')
        with self.assertRaises(PaycrestError):
            PaycrestPublicClient(Opener(error=URLError('private diagnostic'))).rate('10')

    def test_http_errors_do_not_disclose_provider_body(self):
        client = PaycrestPublicClient(Opener(error=HTTPError('url', 429, 'secret', {}, None)))
        with self.assertRaisesRegex(PaycrestError, 'HTTP 429'):
            client.rate('10')

    def test_bad_amounts_and_tokens_rejected_before_network(self):
        opener = Opener()
        for amount in ('NaN', 'Infinity', '1e2', '-1', '0', '100.01', '1/NGN', '0.0000001'):
            with self.assertRaises(ValueError):
                PaycrestPublicClient(opener).rate(amount)
        with self.assertRaises(ValueError):
            PaycrestPublicClient(opener).rate('10', 'ETH')
        self.assertEqual(opener.requests, [])

    def test_payload_is_ngn_bank_payout_not_card(self):
        intent = FundingIntent('10', 'USDC', 'DEMO', '0000000000', 'TEST', '0x' + '1'*40, 'test')
        payload = intent.payload()
        self.assertEqual(payload['source']['network'], 'base')
        self.assertEqual(payload['destination']['currency'], 'NGN')
        self.assertEqual(payload['amountIn'], 'crypto')
        with self.assertRaises(ValueError):
            FundingIntent('10', 'USDC', 'DEMO', '1234567890123456', 'TEST', '0x'+'1'*40, 'test').payload()

    def test_local_order_survives_restart_and_duplicate_approval(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'state.db'
            preview = Prototype(path).prepare('10', now=100)
            result = Prototype(path).approve(preview['id'], now=101)
            again = Prototype(path).approve(preview['id'], now=1000)
            self.assertEqual(result['receipt'], again['receipt'])
            self.assertEqual(len(Prototype(path).orders()), 1)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_expiry_and_unresolved_results_block_new_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Prototype(Path(directory)/'state.db')
            preview = app.prepare('10', now=100)
            with self.assertRaisesRegex(ValueError, 'expired'):
                app.approve(preview['id'], now=190)
            app.approve(preview['id'], 'unknown', now=101)
            second = app.prepare('5', now=102)
            with self.assertRaisesRegex(ValueError, 'unresolved'):
                app.approve(second['id'], now=103)
