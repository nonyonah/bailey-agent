import importlib.util
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import sys
import tempfile
import types
import threading
import unittest
from unittest import mock
from unittest.mock import patch
from urllib.error import URLError

import os

from bailey.commerce.client import CommerceClient, CommerceError

# The Solana actions ship dormant; these tests cover them, so switch them on here.
os.environ['BAILEY_SOLANA'] = 'on'

# Load the plugin package the same way the other plugin tests do, so the tool is
# exercised through its real module boundaries.
spec = importlib.util.spec_from_file_location(
    'bailey_commerce_test_plugin',
    Path(__file__).parents[1] / 'plugins/bailey_productivity/__init__.py',
    submodule_search_locations=[str(Path(__file__).parents[1] / 'plugins/bailey_productivity')],
)
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
with patch.dict('os.environ', {}, clear=False):
    try:
        commerce = __import__('bailey_commerce_test_plugin.commerce', fromlist=['commerce'])
    except Exception:  # pragma: no cover - the plugin needs the same env the others do
        commerce = None

IDENTITY = 'photon:+2348000000000'

def fake_crypto(balances=None, side_effect=None):
    """Stand in for bailey.crypto when only the wallet read is under test."""
    package = types.ModuleType('bailey.crypto')
    solana = types.ModuleType('bailey.crypto.solana')
    solana.balances = mock.Mock(side_effect=side_effect) if side_effect else mock.Mock(return_value=balances or [])
    package.solana = solana
    return {'bailey.crypto': package, 'bailey.crypto.solana': solana}


KEY = 'bc_live_' + 'k' * 30


class FakeCommerce(BaseHTTPRequestHandler):
    calls = []
    responses = {}

    def log_message(self, *args):
        pass

    def _handle(self, method):
        length = int(self.headers.get('content-length', 0))
        body = json.loads(self.rfile.read(length) or b'{}') if length else {}
        FakeCommerce.calls.append({'method': method, 'path': self.path, 'headers': dict(self.headers), 'body': body})
        route = f'{method} {self.path.split("?")[0]}'
        status, payload = FakeCommerce.responses.get(route, (404, {'error': 'not_found', 'message': 'no route'}))
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self._handle('GET')

    def do_POST(self):
        self._handle('POST')


class CommerceToolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), FakeCommerce)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f'http://127.0.0.1:{cls.server.server_address[1]}'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        FakeCommerce.calls = []
        FakeCommerce.responses = {
            'GET /healthz': (200, {'ok': True}),
            'POST /v1/search': (200, {'items': [{'id': 'jumia:abc', 'merchant': 'jumia', 'title': 'Notebook',
                                                'price': {'amount': '5200.00', 'currency': 'NGN'},
                                                'image': 'https://ng.jumia.is/unsafe/product/36/6199814/1.jpg',
                                                'url': 'https://www.jumia.com.ng/x-418991663.html'}],
                                     'cached': False}),
            'POST /v1/quote': (200, {'quote_id': 'qte_' + 'a' * 24, 'merchant': 'jumia', 'title': 'Notebook',
                                     'quantity': 1, 'unit_price': {'amount': '5200.00', 'currency': 'NGN'},
                                     'subtotal': {'amount': '5200.00', 'currency': 'NGN'},
                                     'fees': {'delivery': {'amount': '1500.00', 'currency': 'NGN'},
                                              'service': {'amount': '0.00', 'currency': 'NGN'}, 'other': []},
                                     'delivery': 'Lagos', 'total': {'amount': '6700.00', 'currency': 'NGN'},
                                     'total_is_final': True, 'payment_method': 'merchant_checkout',
                                     'mode': 'handoff', 'expires_at': '2026-12-04T12:00:00.000Z'}),
            'POST /v1/orders': (201, {'order_id': 'ord_' + 'b' * 24, 'status': 'awaiting_user', 'merchant': 'jumia',
                                      'title': 'Notebook', 'quantity': 1,
                                      'total': {'amount': '6700.00', 'currency': 'NGN'},
                                      'max_spend': {'amount': '7000.00', 'currency': 'NGN'},
                                      'approval_required': True, 'approved': False, 'receipt': None,
                                      'created_at': '2026-12-04T12:00:00.000Z',
                                      'updated_at': '2026-12-04T12:00:00.000Z',
                                      'approval_url': 'https://review.bailey.test/approve/#order=ord_b&terms=x'}),
            'GET /v1/orders/ord_' + 'b' * 24: (200, {'order_id': 'ord_' + 'b' * 24, 'status': 'awaiting_user'}),
        }
        self.env = {'BAILEY_COMMERCE_API_URL': self.origin, 'BAILEY_COMMERCE_API_KEY': KEY}
        self.client = CommerceClient(self.origin, KEY)

    def dispatch(self, action, **fields):
        if commerce is None:
            self.skipTest('plugin module unavailable in this environment')
        with patch.dict('os.environ', self.env), patch.object(commerce, 'tester_identity', return_value=IDENTITY):
            return commerce.dispatch({'action': action, **fields}, client=self.client)

    def test_solana_actions_stay_out_of_the_schema_until_switched_on(self):
        import importlib
        self.assertIn('swap', commerce.SCHEMA['parameters']['properties']['action']['enum'])
        try:
            del os.environ['BAILEY_SOLANA']
            dormant = importlib.reload(commerce)
            self.assertNotIn('swap', dormant.SCHEMA['parameters']['properties']['action']['enum'])
            self.assertNotIn('transfer', dormant.SCHEMA['parameters']['properties']['action']['enum'])
            with self.assertRaises(Exception) as caught:
                dormant.dispatch({'action': 'swap', 'amount': '0.01'})
            self.assertEqual(getattr(caught.exception, 'code', ''), 'merchant_unsupported')
        finally:
            os.environ['BAILEY_SOLANA'] = 'on'
            importlib.reload(commerce)

    def test_schema_has_no_approval_or_execution_action(self):
        actions = commerce.SCHEMA['parameters']['properties']['action']['enum']
        for forbidden in ('approve', 'execute', 'pay', 'send'):
            self.assertNotIn(forbidden, actions)
        self.assertFalse(commerce.CAPABILITIES['live_funds_moved'])
        self.assertFalse(commerce.CAPABILITIES['chat_approval'])

    def test_search_uses_the_verified_identity_and_names_bailey(self):
        result = self.dispatch('search', query='notebook')
        self.assertEqual(result['items'][0]['price']['amount'], '5200.00')
        call = FakeCommerce.calls[0]
        self.assertEqual(call['headers']['X-Client'], 'bailey')
        self.assertEqual(call['body']['user_ref'], IDENTITY)
        self.assertNotIn(KEY, json.dumps(result))

    def test_search_answers_with_a_photo_card_per_product(self):
        posted = []

        class Chat:
            def post_message(self, text):
                posted.append(text)
                return {'ok': True}

        commerce.bind_context(Chat())
        self.addCleanup(commerce.bind_context, None)
        with patch.object(commerce, '_card_image', return_value='/home/bailey/data/media/products/card-1.jpg'):
            result = self.dispatch('search', query='notebook')
        card = result['cards'][0]
        self.assertEqual(card['number'], 1)
        self.assertEqual(card['price'], '₦5,200')
        presentation = result['presentation']
        self.assertIn('MEDIA:/home/bailey/data/media/products/card-1.jpg', presentation)
        self.assertNotIn('![', presentation)
        self.assertIn('1. Notebook — ₦5,200 · Jumia', presentation)
        # The store page stays in Bailey's browser. Chat gets the choice, not the link.
        self.assertEqual(posted, [])
        self.assertNotIn('https://www.jumia.com.ng/x-418991663.html', presentation)
        self.assertNotIn('https://www.jumia.com.ng/x-418991663.html', json.dumps(result))
        self.assertIn('reply with a number', presentation.lower())
        self.assertIn('approval_url', result['instruction'])

    def test_a_flight_search_asks_opencommerce_not_wakanow(self):
        with patch.object(commerce, '_card_image', return_value='/tmp/card.jpg'):
            result = self.dispatch('search', query='a flight from Lagos to Abuja', origin='LOS', destination='ABV', adults=1)
        body = FakeCommerce.calls[0]['body']
        self.assertEqual(body['merchant'], 'opencommerce')
        self.assertNotIn('wakanow', body['merchant'])
        self.assertIn('not a Wakanow page', result['instruction'])
        self.assertIn('approval_url', result['instruction'])
        self.assertNotIn('https://www.jumia.com.ng', json.dumps(result))
        with patch.object(commerce, '_card_image', return_value='/tmp/card.jpg'):
            shop = self.dispatch('search', query='rice', merchant='chowdeck')
        self.assertEqual(FakeCommerce.calls[-1]['body']['merchant'], 'chowdeck')
        self.assertNotIn('Wakanow', shop['instruction'])

    def test_a_hotel_search_asks_opencommerce_not_booking(self):
        with patch.object(commerce, '_card_image', return_value='/tmp/card.jpg'):
            result = self.dispatch('search', query='a hotel in Enugu', merchant='booking', city='Enugu', check_in='2026-12-28', check_out='2026-12-30', adults=2)
        body = FakeCommerce.calls[0]['body']
        self.assertEqual(body['merchant'], 'opencommerce')
        self.assertEqual(body['check_in'], '2026-12-28')
        self.assertEqual(body['adults'], 2)
        self.assertIn('opencommerce', result['instruction'])
        self.assertNotIn('Booking.com rooms', result['instruction'])
        self.assertIn('approval_url', result['instruction'])

    def test_buy_requires_a_request_key_and_returns_a_link_for_the_person(self):
        with self.assertRaisesRegex(CommerceError, 'request_key'):
            self.dispatch('buy', item_id='jumia:abc', coordinates={'latitude': 6.5, 'longitude': 3.3}, max_spend='7000.00')
        result = self.dispatch('buy', item_id='jumia:abc', coordinates={'latitude': 6.5, 'longitude': 3.3},
                               max_spend='7000.00', request_key='buy-1')
        self.assertTrue(result['approval_required'])
        self.assertTrue(result['approval_url'].startswith('https://review.bailey.test/'))
        self.assertIn('That is the only link', result['instruction'])
        self.assertIn('Chat cannot approve', result['instruction'])
        order_call = [call for call in FakeCommerce.calls if call['path'] == '/v1/orders'][0]
        self.assertEqual(order_call['body']['user_ref'], IDENTITY)
        self.assertEqual(order_call['body']['idempotency_key'], 'buy-1')
        self.assertEqual(order_call['body']['max_spend'], {'amount': '7000.00', 'currency': 'NGN'})

    def test_refuses_a_local_ceiling_above_the_tool_limit(self):
        with self.assertRaisesRegex(CommerceError, 'at most'):
            self.dispatch('buy', item_id='jumia:abc', coordinates={'latitude': 6.5, 'longitude': 3.3},
                          max_spend='60000.00', request_key='buy-2')

    def test_refuses_unknown_arguments_and_unknown_actions(self):
        with self.assertRaisesRegex(CommerceError, 'unsupported'):
            self.dispatch('search', query='x', card_number='4242')
        with self.assertRaisesRegex(CommerceError, 'unknown commerce action'):
            self.dispatch('approve')

    def test_quote_needs_a_delivery_and_never_guesses(self):
        with self.assertRaisesRegex(CommerceError, 'delivery address or coordinates'):
            self.dispatch('quote', item_id='jumia:abc')
        quoted = self.dispatch('quote', item_id='jumia:abc', address={
            'name': 'Ada', 'phone': '+2348000000000', 'street': '1 Marina', 'city': 'Lagos', 'state': 'Lagos'})
        self.assertEqual(quoted['total']['amount'], '6700.00')

    def test_status_passes_the_order_id_through(self):
        result = self.dispatch('status', order_id='ord_' + 'b' * 24)
        self.assertEqual(result['status'], 'awaiting_user')

    def test_a_crash_names_the_fault_instead_of_calling_the_service_unavailable(self):
        with self.assertLogs(commerce.log, level='ERROR') as logged:
            with patch.object(commerce, 'dispatch', side_effect=RuntimeError('a broken assumption')):
                payload = json.loads(commerce.handle({'action': 'search', 'query': 'x'}, client=self.client))
        self.assertFalse(payload['success'])
        self.assertEqual(payload['code'], 'internal')
        self.assertIn('RuntimeError: a broken assumption', payload['error'])
        self.assertNotIn('unavailable', payload['error'].lower())
        self.assertFalse(payload['live_funds_moved'])
        self.assertIn('Traceback', logged.output[0])

    def test_cinema_buy_pays_with_the_vault_card_and_opens_no_approval_page(self):
        order_id = 'ord_' + 'd' * 24
        FakeCommerce.responses.update({
            'POST /v1/quote': (200, {'quote_id': 'qte_' + 'c' * 24, 'merchant': 'cinema',
                                     'title': 'Viva Enugu. The Angry Birds Movie 3.',
                                     'quantity': 2, 'unit_price': {'amount': '10000.00', 'currency': 'NGN'},
                                     'subtotal': {'amount': '20000.00', 'currency': 'NGN'},
                                     'fees': {'delivery': {'amount': '0.00', 'currency': 'NGN'},
                                              'service': {'amount': '0.00', 'currency': 'NGN'}, 'other': []},
                                     'delivery': 'Ada Okonkwo', 'total': {'amount': '20000.00', 'currency': 'NGN'},
                                     'total_is_final': False, 'payment_method': 'card', 'mode': 'handoff',
                                     'expires_at': '2026-12-04T12:00:00.000Z'}),
            'POST /v1/orders': (201, {'order_id': order_id, 'status': 'awaiting_user', 'merchant': 'cinema',
                                      'title': 'Viva Enugu. The Angry Birds Movie 3.', 'quantity': 2,
                                      'total': {'amount': '20000.00', 'currency': 'NGN'},
                                      'max_spend': {'amount': '20000.00', 'currency': 'NGN'},
                                      'approval_required': True, 'approved': False, 'receipt': None,
                                      'payment_method': 'card',
                                      'created_at': '2026-12-04T12:00:00.000Z',
                                      'updated_at': '2026-12-04T12:00:00.000Z',
                                      'next_step': 'No approval page is opened for this cinema. Call POST /v1/orders/:id/pay-card.'}),
            f'POST /v1/orders/{order_id}/pay-card': (200, {'order_id': order_id, 'status': 'paying'}),
        })
        result = self.dispatch(
            'buy', item_id='cinema:viva:enugu',
            showing={'film': 'The Angry Birds Movie 3', 'date': '2026-12-26', 'time': '12:05', 'tickets': 2,
                     'ticket_type': 'Ticket, Popcorn & Ice cream(BB)', 'snack': 'none'},
            guest={'first_name': 'Ada', 'last_name': 'Okonkwo', 'email': 'ada@example.com', 'phone': '+2348012345678'},
            payment_method='card',
            address={'name': 'Ada', 'phone': '+2348000000000', 'street': '1 Marina', 'city': 'Enugu', 'state': 'Enugu'},
            max_spend='20000.00', request_key='cinema-1')
        self.assertEqual(result['status'], 'paying')
        self.assertNotIn('approval_url', result)
        self.assertIn('pay_card', result['instruction'])
        paths = [call['path'] for call in FakeCommerce.calls]
        self.assertIn(f'/v1/orders/{order_id}/pay-card', paths)
        quote_call = [call for call in FakeCommerce.calls if call['path'] == '/v1/quote'][0]
        self.assertEqual(quote_call['body']['payment_method'], 'card')
        self.assertEqual(quote_call['body']['showing']['ticket_type'], 'Ticket, Popcorn & Ice cream(BB)')

    def test_cinema_buy_returns_the_approval_link_before_the_card_pays(self):
        order_id = 'ord_' + '9' * 24
        approval = f'https://review.bailey.test/approve?order={order_id}'
        FakeCommerce.responses.update({
            'POST /v1/quote': (200, {'quote_id': 'qte_' + '9' * 24, 'merchant': 'cinema',
                                     'title': 'Viva Enugu. The Angry Birds Movie 3.',
                                     'quantity': 1, 'unit_price': {'amount': '10000.00', 'currency': 'NGN'},
                                     'subtotal': {'amount': '10000.00', 'currency': 'NGN'},
                                     'fees': {'delivery': {'amount': '0.00', 'currency': 'NGN'},
                                              'service': {'amount': '0.00', 'currency': 'NGN'}, 'other': []},
                                     'delivery': 'Ada Okonkwo', 'total': {'amount': '10000.00', 'currency': 'NGN'},
                                     'total_is_final': False, 'payment_method': 'card', 'mode': 'handoff',
                                     'expires_at': '2026-12-04T12:00:00.000Z'}),
            'POST /v1/orders': (201, {'order_id': order_id, 'status': 'awaiting_user', 'merchant': 'cinema',
                                      'title': 'Viva Enugu. The Angry Birds Movie 3.', 'quantity': 1,
                                      'total': {'amount': '10000.00', 'currency': 'NGN'},
                                      'max_spend': {'amount': '10000.00', 'currency': 'NGN'},
                                      'approval_required': True, 'approved': False, 'receipt': None,
                                      'payment_method': 'card', 'approval_url': approval,
                                      'created_at': '2026-12-04T12:00:00.000Z',
                                      'updated_at': '2026-12-04T12:00:00.000Z',
                                      'next_step': 'Send this approval link to the person as a message of its own.'}),
        })
        result = self.dispatch(
            'buy', item_id='cinema:viva:enugu',
            showing={'film': 'The Angry Birds Movie 3', 'date': '2026-12-26', 'time': '12:05', 'tickets': 1,
                     'ticket_type': 'Ticket, Popcorn & Ice cream(BB)', 'snack': 'none'},
            guest={'first_name': 'Ada', 'last_name': 'Okonkwo', 'email': 'ada@example.com', 'phone': '+2348012345678'},
            payment_method='card',
            address={'name': 'Ada', 'phone': '+2348000000000', 'street': '1 Marina', 'city': 'Enugu', 'state': 'Enugu'},
            max_spend='10000.00', request_key='cinema-approval')
        self.assertEqual(result['approval_url'], approval)
        self.assertTrue(result['approval_required'])
        self.assertIn('pay_card', result['instruction'])
        paths = [call['path'] for call in FakeCommerce.calls]
        self.assertNotIn(f'/v1/orders/{order_id}/pay-card', paths, 'nothing is charged before the person approves')

    def test_cinema_pay_card_reports_the_cinema_outcome(self):
        order_id = 'ord_' + '8' * 24
        FakeCommerce.responses.update({
            f'GET /v1/orders/{order_id}': (200, {'order_id': order_id, 'status': 'awaiting_user', 'merchant': 'cinema'}),
            f'POST /v1/orders/{order_id}/pay-card': (200, {'order_id': order_id, 'status': 'paying'}),
        })
        result = self.dispatch('pay_card', order_id=order_id)
        self.assertEqual(result['status'], 'paying')
        self.assertIn('pay_card', result['instruction'])
        self.assertNotIn('PIN', result['instruction'])

    def test_cinema_buy_returns_the_bank_account_details_for_account(self):
        order_id = 'ord_' + 'e' * 24
        FakeCommerce.responses.update({
            'POST /v1/quote': (200, {'quote_id': 'qte_' + 'f' * 24, 'merchant': 'cinema',
                                     'title': 'Viva Enugu. The Angry Birds Movie 3.',
                                     'quantity': 2, 'unit_price': {'amount': '10000.00', 'currency': 'NGN'},
                                     'subtotal': {'amount': '20000.00', 'currency': 'NGN'},
                                     'fees': {'delivery': {'amount': '0.00', 'currency': 'NGN'},
                                              'service': {'amount': '0.00', 'currency': 'NGN'}, 'other': []},
                                     'delivery': 'Ada Okonkwo', 'total': {'amount': '20000.00', 'currency': 'NGN'},
                                     'total_is_final': False, 'payment_method': 'account', 'mode': 'handoff',
                                     'expires_at': '2026-12-04T12:00:00.000Z'}),
            'POST /v1/orders': (201, {'order_id': order_id, 'status': 'awaiting_user', 'merchant': 'cinema',
                                      'title': 'Viva Enugu. The Angry Birds Movie 3.', 'quantity': 2,
                                      'total': {'amount': '20000.00', 'currency': 'NGN'},
                                      'max_spend': {'amount': '20000.00', 'currency': 'NGN'},
                                      'approval_required': True, 'approved': False, 'receipt': None,
                                      'payment_method': 'account',
                                      'created_at': '2026-12-04T12:00:00.000Z',
                                      'updated_at': '2026-12-04T12:00:00.000Z',
                                      'next_step': 'No approval page is opened for this cinema. Call POST /v1/orders/:id/place-transfer.'}),
            f'POST /v1/orders/{order_id}/place-transfer': (200, {
                'order_id': order_id, 'status': 'awaiting_payment', 'merchant_order_ref': 'bk_1',
                'status_url': 'https://checkout.nomba.com/pay/abc12345', 'confirmed': False,
                'instruction': {'kind': 'transfer', 'method': 'Bank transfer', 'bank': 'Nombank MFB',
                                'accountName': 'VIVA CINEMAS LTD', 'accountNumber': '7311061265',
                                'amount': {'units': 2000000, 'currency': 'NGN'}},
                'next_step': 'Hand the person the bank, the account name, the account number and the amount.'}),
        })
        result = self.dispatch(
            'buy', item_id='cinema:viva:enugu',
            showing={'film': 'The Angry Birds Movie 3', 'date': '2026-12-26', 'time': '12:05', 'tickets': 2,
                     'ticket_type': 'Ticket, Popcorn & Ice cream(BB)', 'snack': 'none'},
            guest={'first_name': 'Ada', 'last_name': 'Okonkwo', 'email': 'ada@example.com', 'phone': '+2348012345678'},
            payment_method='account',
            address={'name': 'Ada', 'phone': '+2348000000000', 'street': '1 Marina', 'city': 'Enugu', 'state': 'Enugu'},
            max_spend='20000.00', request_key='cinema-2')
        self.assertNotIn('approval_url', result)
        self.assertEqual(result['bank_details']['accountNumber'], '7311061265')
        self.assertEqual(result['bank_details']['bank'], 'Nombank MFB')
        self.assertEqual(result['merchant_order_ref'], 'bk_1')
        self.assertIn('bank', result['instruction'])
        self.assertNotIn('https://checkout.nomba.com', json.dumps(result['instruction']))

    def test_buy_warms_a_sleeping_instance_before_the_purchase(self):
        with patch.dict('os.environ', self.env), patch.object(commerce, 'tester_identity', return_value=IDENTITY):
            result = commerce.dispatch({'action': 'buy', 'item_id': 'jumia:abc', 'max_spend': '7000.00',
                                        'request_key': 'warm-1', 'address': {
                                            'name': 'Ada', 'phone': '+2348000000000', 'street': '1 Marina',
                                            'city': 'Lagos', 'state': 'Lagos'}}, client=self.client)
        first = FakeCommerce.calls[0]
        self.assertEqual(first['method'], 'GET')
        self.assertEqual(first['path'], '/healthz')
        self.assertIn('approval_url', result)

    def test_handle_reports_failure_without_claiming_money_moved(self):
        with patch.dict('os.environ', self.env), patch.object(commerce, 'tester_identity', side_effect=ValueError('Tester tools require an authenticated iMessage session')):
            payload = json.loads(commerce.handle({'action': 'search', 'query': 'x'}))
        self.assertFalse(payload['success'])
        self.assertIn('authenticated iMessage session', payload['error'])


if __name__ == '__main__':
    unittest.main()


class VaultToolTests(unittest.TestCase):
    def test_vault_link_never_asks_for_card_details(self):
        seen = []

        class FakeApi:
            def vault_link(self, user_ref):
                seen.append(user_ref)
                return {'id': 'vs_test', 'url': 'https://vault.agentcard.sh/v?vs=test', 'test_mode': True}

        with patch.object(commerce, 'tester_identity', return_value='photon:+2348000000000'):
            result = json.loads(commerce.handle({'action': 'vault_link'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertIn('vault.agentcard.sh', result['result']['url'])
        instruction = result['result']['instruction'].lower()
        self.assertIn('never ask for a card number', instruction)
        # The card is stored against the verified sender, never against a name the model chose.
        self.assertEqual(seen, ['photon:+2348000000000'])

    def test_vault_status_reads_the_remembered_user(self):
        seen = []

        class FakeApi:
            def vault_card(self, user_ref):
                seen.append(user_ref)
                return {'linked': True, 'user_id': 'usr_test123456', 'linked_at': '2026-12-07T00:00:00Z'}

        with patch.object(commerce, 'tester_identity', return_value='photon:+2348000000001'):
            result = json.loads(commerce.handle({'action': 'vault_status'}, client=FakeApi()))
        self.assertTrue(result['result']['linked'])
        self.assertEqual(seen, ['photon:+2348000000001'])


class SwapToolTests(unittest.TestCase):
    def test_swap_uses_the_agent_wallet_when_no_address_is_given(self):
        seen = {}

        class FakeApi:
            def swap_prepare(self, input_symbol, output_symbol, amount, wallet=None, slippage_bps=50, mode='agent'):
                seen.update({'wallet': wallet, 'mode': mode})
                return {'summary': '0.05 SOL -> 3.01 USDC', 'approval_url': 'https://review/swap?t=abc', 'mode': mode}
        result = json.loads(commerce.handle({'action': 'swap', 'input_token': 'SOL', 'output_token': 'USDC',
                                             'amount': '0.05'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertEqual(seen, {'wallet': None, 'mode': 'agent'})

    def test_swap_returns_a_link_and_says_nothing_moved(self):
        class FakeApi:
            def swap_prepare(self, input_symbol, output_symbol, amount, wallet=None, slippage_bps=50, mode='agent'):
                assert (input_symbol, output_symbol, amount, wallet, mode) == ('SOL', 'USDC', '0.05', '9WzD' + 'x' * 28, 'wallet')
                return {'summary': '0.05 SOL → 3.01 USDC', 'approval_url': 'https://review/swap?t=abc', 'expires_at': 'soon'}
        result = json.loads(commerce.handle({'action': 'swap', 'input_token': 'SOL', 'output_token': 'USDC',
                                             'amount': '0.05', 'wallet': '9WzD' + 'x' * 28}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertIn('/swap?t=', result['result']['approval_url'])
        self.assertIn('nothing moves', result['result']['instruction'].lower())

    def test_wallet_states_the_address_and_both_network_balances_in_full(self):
        class FakeApi:
            def swap_wallet(self):
                return {'address': '4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt', 'chain': 'solana',
                        'network': 'mainnet', 'balances': {'mainnet': 0, 'devnet': 0.5}}
        result = json.loads(commerce.handle({'action': 'wallet'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertEqual(result['result']['address'], '4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt')
        self.assertIn('4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt', result['result']['summary'])
        self.assertIn('mainnet: 0.0000 SOL', result['result']['summary'])
        self.assertIn('devnet: 0.5000 SOL', result['result']['summary'])
        self.assertIn('in full', result['result']['instruction'].lower())

    def test_wallet_says_unknown_when_the_service_could_not_read_the_chain(self):
        class FakeApi:
            def swap_wallet(self):
                return {'address': '4ZQKoaUuzDtWtvtAsgGJrwweBZWj68Arfk35g3e5QCRt', 'chain': 'solana',
                        'network': 'mainnet', 'balances': {'mainnet': None, 'devnet': None}}
        result = json.loads(commerce.handle({'action': 'wallet'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertIn('mainnet: unknown', result['result']['summary'])
        self.assertNotIn('0.0000', result['result']['summary'])

    def test_transfer_returns_a_link_and_says_nothing_moved_yet(self):
        seen = {}

        class FakeApi:
            def transfer_prepare(self, to, amount, network='devnet'):
                seen.update({'to': to, 'amount': amount, 'network': network})
                return {'summary': 'Send 0.01 SOL to AB73…41NU on devnet', 'approval_url': 'https://review/swap?t=abc'}
        result = json.loads(commerce.handle({'action': 'transfer', 'to': 'AB73NU2ocZ49HJMS3jQ8RoC2FNxTPuckAuuw7tY441NU',
                                             'amount': '0.01'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertEqual(seen['network'], 'devnet')
        self.assertIn('/swap?t=', result['result']['approval_url'])
        self.assertIn('nothing moves', result['result']['instruction'].lower())

    def test_transfer_needs_a_destination(self):
        class FakeApi:
            def transfer_prepare(self, to, amount, network='devnet'):
                raise AssertionError('should not be called')
        result = json.loads(commerce.handle({'action': 'transfer', 'amount': '0.01'}, client=FakeApi()))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_input')

    def test_quote_never_returns_a_transaction(self):
        class FakeApi:
            def swap_quote(self, input_symbol, output_symbol, amount, slippage_bps=50):
                return {'input': {'amount': '0.05'}, 'output': {'amount': '3.01'}, 'routes': ['Hadron']}
        result = json.loads(commerce.handle({'action': 'swap_quote', 'input_token': 'SOL',
                                             'output_token': 'USDC', 'amount': '0.05'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertNotIn('swapTransaction', json.dumps(result))


class KongaLoginToolTests(unittest.TestCase):
    def test_konga_login_returns_the_sign_in_link_and_never_asks_for_the_password(self):
        seen = []

        class FakeApi:
            def store_signin(self, merchant, user_ref, city=None, device=None):
                seen.append((merchant, user_ref, city, device))
                return {'merchant': merchant, 'signin_url': f'https://review.bailey.test/signin/{merchant}/' + 'a' * 32,
                        'expires_at': '2026-12-25T12:10:00.000Z'}

        with patch.object(commerce, 'tester_identity', return_value='photon:+2348000000000'):
            result = json.loads(commerce.handle({'action': 'login', 'merchant': 'konga', 'city': 'Abuja'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertEqual(seen, [('konga', 'photon:+2348000000000', 'Abuja', None)])
        self.assertIn('/signin/konga/', result['result']['signin_url'])
        instruction = result['result']['instruction'].lower()
        self.assertIn('never ask for a password', instruction)
        self.assertIn('signin_url', instruction)

    def test_jumia_login_returns_the_same_sign_in_link_as_konga(self):
        seen = []

        class FakeApi:
            def store_signin(self, merchant, user_ref, city=None, device=None):
                seen.append((merchant, user_ref, city, device))
                return {'merchant': merchant, 'signin_url': f'https://review.bailey.test/signin/{merchant}/' + 'a' * 32,
                        'expires_at': '2026-12-25T12:10:00.000Z'}

        with patch.object(commerce, 'tester_identity', return_value='photon:+2348000000000'):
            result = json.loads(commerce.handle({'action': 'login'}, client=FakeApi()))
        self.assertTrue(result['success'])
        self.assertEqual(seen, [('jumia', 'photon:+2348000000000', None, None)])
        self.assertIn('/signin/jumia/', result['result']['signin_url'])
        self.assertIn('jumia', result['result']['instruction'].lower())


class KongaSigninClientTests(unittest.TestCase):
    def test_konga_signin_posts_the_person_and_city(self):
        seen = []

        class Opener:
            def open(self, request, timeout=None):
                seen.append((request.get_method(), request.full_url, request.data))
                return io.BytesIO(json.dumps({'merchant': 'konga',
                                              'signin_url': 'https://review.bailey.test/signin/konga/' + 'a' * 32}).encode())

        client = CommerceClient('https://commerce.bailey.test', KEY, opener=Opener())
        result = client.konga_signin('photon:+2348000000000', city='Abuja', device='mobile')
        self.assertEqual(result['merchant'], 'konga')
        method, url, data = seen[0]
        self.assertEqual(method, 'POST')
        self.assertEqual(url, 'https://commerce.bailey.test/v1/sessions/konga/signin')
        self.assertEqual(json.loads(data), {'user_ref': 'photon:+2348000000000', 'city': 'Abuja', 'device': 'mobile'})

    def test_store_signin_posts_to_the_named_store(self):
        seen = []

        class Opener:
            def open(self, request, timeout=None):
                seen.append((request.get_method(), request.full_url, request.data))
                return io.BytesIO(json.dumps({'merchant': 'jumia',
                                              'signin_url': 'https://review.bailey.test/signin/jumia/' + 'a' * 32}).encode())

        client = CommerceClient('https://commerce.bailey.test', KEY, opener=Opener())
        result = client.store_signin('jumia', 'photon:+2348000000000')
        self.assertEqual(result['merchant'], 'jumia')
        method, url, data = seen[0]
        self.assertEqual(method, 'POST')
        self.assertEqual(url, 'https://commerce.bailey.test/v1/sessions/jumia/signin')
        self.assertEqual(json.loads(data), {'user_ref': 'photon:+2348000000000'})


class ClientTransportTests(unittest.TestCase):
    """A dead API must say how it is dead: DNS, refusal and slowness are different faults."""

    def failed(self, error):
        class Opener:
            def open(self, request, timeout=None):
                raise error
        client = CommerceClient('https://commerce.bailey.test', KEY, opener=Opener())
        with self.assertRaises(CommerceError) as caught:
            client.summary()
        return caught.exception

    def test_a_name_that_does_not_resolve_is_named(self):
        error = self.failed(URLError(socket.gaierror(-2, 'Name or service not known')))
        self.assertEqual(error.code, 'store_unavailable')
        self.assertIn('commerce.bailey.test', str(error))
        self.assertIn('does not resolve', str(error))
        self.assertIn('nothing was started', str(error))

    def test_a_refused_connection_is_named(self):
        error = self.failed(URLError(ConnectionRefusedError(61, 'Connection refused')))
        self.assertIn('refused the connection', str(error))

    def test_a_timeout_says_how_long_it_waited(self):
        error = self.failed(TimeoutError('timed out'))
        self.assertIn('did not answer within 45s', str(error))

    def test_the_api_key_never_reaches_the_error(self):
        error = self.failed(URLError(socket.gaierror(-2, 'Name or service not known')))
        self.assertNotIn(KEY, str(error))


if __name__ == '__main__':
    unittest.main()
