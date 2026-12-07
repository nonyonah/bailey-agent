import importlib.util
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from bailey.crypto.client import CryptoError, money, change

spec = importlib.util.spec_from_file_location(
    'bailey_crypto_test_plugin',
    Path(__file__).parents[1] / 'plugins/bailey_productivity/__init__.py',
    submodule_search_locations=[str(Path(__file__).parents[1] / 'plugins/bailey_productivity')])
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
crypto = __import__('bailey_crypto_test_plugin.crypto', fromlist=['crypto'])


class FakeClient:
    def price(self, ids, currencies='ngn,usd'):
        return {'solana': {'ngn': 83343.38, 'usd': 61.46, 'ngn_24h_change': -0.29,
                           'ngn_market_cap': 49444931369272.4}}

    def search(self, query):
        return {'coins': [{'id': 'solana', 'symbol': 'sol', 'name': 'Solana', 'market_cap_rank': 6}]}

    def markets(self, currency='ngn', per_page=10, page=1, category=None):
        return [{'id': 'bitcoin', 'symbol': 'btc', 'name': 'Bitcoin', 'current_price': 64676848,
                 'price_change_percentage_24h': 2.97, 'market_cap': 1284000000000000}]

    def coin(self, coin_id):
        return {'id': coin_id, 'name': 'Solana', 'symbol': 'sol',
                'description': {'en': 'A fast layer one.'},
                'market_data': {'current_price': {'ngn': 83343.38, 'usd': 61.46},
                                'price_change_percentage_24h': -0.29,
                                'price_change_percentage_7d': 4.2,
                                'ath': {'usd': 294.33},
                                'circulating_supply': 553000000},
                'categories': ['Smart Contract Platform', 'Solana Ecosystem']}

    def chart(self, coin_id, days=7, currency='usd'):
        return {'prices': [[1, 60.0], [2, 63.0], [3, 58.5], [4, 66.0]]}

    def trending(self):
        return {'coins': [{'item': {'id': 'solana', 'symbol': 'sol', 'name': 'Solana', 'market_cap_rank': 6,
                                    'data': {'price_change_percentage_24h': {'usd': -0.33}}}}]}


class MoneyFormattingTests(unittest.TestCase):
    def test_naira_is_grouped_and_symboled(self):
        self.assertEqual(money(83343.38589372011, 'ngn'), '₦83,343')
        self.assertEqual(money(1.5, 'usd'), '$1.50')

    def test_small_amounts_keep_precision(self):
        self.assertEqual(money(0.00012345, 'usd'), '$0.000123')

    def test_change_is_signed(self):
        self.assertEqual(change(2.5), '+2.50%')
        self.assertEqual(change(-0.29), '-0.29%')


class CryptoActionTests(unittest.TestCase):
    def run_action(self, **args):
        return json.loads(crypto.handle(args, client=FakeClient()))

    def test_price_answers_in_naira_first(self):
        result = self.run_action(action='price', coins=['solana'])
        self.assertTrue(result['success'])
        self.assertIn('₦83,343', result['result']['summary'])
        self.assertIn('-0.29%', result['result']['summary'])
        self.assertEqual(result['result']['attribution'], 'Data by CoinGecko API')

    def test_price_without_coins_asks_instead_of_guessing(self):
        result = self.run_action(action='price')
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_input')

    def test_chart_reports_direction_from_real_points(self):
        result = self.run_action(action='chart', coin_id='solana', days=7)
        self.assertTrue(result['success'])
        self.assertEqual(result['result']['direction'], 'up')
        self.assertEqual(result['result']['high'], '$66.00')
        self.assertEqual(result['result']['low'], '$58.50')

    def test_markets_keep_currency(self):
        result = self.run_action(action='markets', limit=3)
        self.assertEqual(result['result']['currency'], 'ngn')
        self.assertIn('₦64,676,848', result['result']['summary'])

    def test_unknown_action_is_refused(self):
        result = self.run_action(action='moon')
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_input')

    def test_coin_never_invents_a_missing_price(self):
        class Empty(FakeClient):
            def coin(self, coin_id):
                return {'id': coin_id, 'name': 'Ghost', 'symbol': 'gh', 'market_data': {}, 'categories': []}
        result = json.loads(crypto.handle({'action': 'coin', 'coin_id': 'ghost'}, client=Empty()))
        self.assertIsNone(result['result']['price_naira'])

    def test_missing_key_is_reported_not_faked(self):
        with patch.object(crypto, 'from_env', side_effect=CryptoError('not_configured', 'no key')):
            result = json.loads(crypto.handle({'action': 'trending'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'not_configured')


if __name__ == '__main__':
    unittest.main()


class PortfolioTests(unittest.TestCase):
    holdings = [
        {'mint': 'So11111111111111111111111111111111111111112', 'native': True, 'amount': 2.5},
        {'mint': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'native': False, 'amount': 100.0},
        {'mint': 'UnknownMint1111111111111111111111111111111', 'native': False, 'amount': 5.0},
    ]
    prices = {
        'So11111111111111111111111111111111111111112': {'ngn': 83000.0, 'usd': 61.0, 'ngn_24h_change': -0.5},
        'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': {'ngn': 1355.0, 'usd': 1.0, 'ngn_24h_change': 0.1},
    }

    def test_wallet_is_priced_in_one_call_and_totalled(self):
        with patch('bailey.crypto.solana.balances', return_value=self.holdings):
            result = json.loads(crypto.handle({'action': 'portfolio', 'address': 'x' * 32},
                                              client=FakeClient()))
        self.assertFalse(result['success'])  # FakeClient has no token_price
        class Priced(FakeClient):
            def token_price(self, contracts, currencies='ngn,usd'):
                self.seen = list(contracts)
                return PortfolioTests.prices
        client = Priced()
        with patch('bailey.crypto.solana.balances', return_value=self.holdings):
            result = json.loads(crypto.handle({'action': 'portfolio', 'address': 'x' * 32}, client=client))
        self.assertTrue(result['success'])
        self.assertEqual(len(client.seen), 3, 'one batched call for every mint')
        self.assertEqual(result['result']['total_naira'], '₦343,000')
        self.assertEqual(result['result']['unpriced_tokens'], 1)
        self.assertIn('Data by CoinGecko API', result['result']['attribution'])

    def test_empty_wallet_says_so_rather_than_showing_zero_value_tokens(self):
        class PricedClient(FakeClient):
            def token_price(self, contracts, currencies='ngn,usd'):
                raise AssertionError('no price call should happen for an empty wallet')
        with patch('bailey.crypto.solana.balances', return_value=[]):
            result = json.loads(crypto.handle({'action': 'portfolio', 'address': 'y' * 32}, client=PricedClient()))
        self.assertTrue(result['success'])
        self.assertEqual(result['result']['holdings'], [])
        self.assertIn('no SOL or tokens', result['result']['summary'])

    def test_bad_address_is_refused(self):
        with self.assertRaises(Exception):
            from bailey.crypto.solana import check_address
            check_address('not-a-wallet')


class AlertTests(unittest.TestCase):
    def setUp(self):
        import tempfile, os
        self.home = tempfile.mkdtemp()
        os.environ['HERMES_HOME'] = self.home

    def tearDown(self):
        import os
        os.environ.pop('HERMES_HOME', None)

    def test_alert_fires_only_when_the_price_crosses(self):
        from bailey.crypto import alerts as store
        alert = store.add('solana', 'above', 80000, 'ngn')
        self.assertEqual(store.fired([alert], {'solana': {'ngn': 79000}}), [])
        fired = store.fired([alert], {'solana': {'ngn': 81000}})
        self.assertEqual(len(fired), 1)
        self.assertEqual(fired[0]['price'], 81000)

    def test_below_alerts_fire_on_the_way_down(self):
        from bailey.crypto import alerts as store
        alert = store.add('solana', 'below', 50000, 'ngn')
        self.assertEqual(len(store.fired([alert], {'solana': {'ngn': 49000}})), 1)
        self.assertEqual(store.fired([alert], {'solana': {'ngn': 51000}}), [])

    def test_alert_survives_a_reload_and_can_be_cancelled(self):
        from bailey.crypto import alerts as store
        alert = store.add('bitcoin', 'above', 70000000, 'ngn')
        self.assertEqual(len(store.load()), 1)
        self.assertTrue(store.remove(alert['id']))
        self.assertEqual(store.load(), [])

    def test_threshold_must_be_positive(self):
        from bailey.crypto import alerts as store
        with self.assertRaises(ValueError):
            store.add('solana', 'above', 0)

    def test_tool_creates_lists_and_cancels(self):
        created = json.loads(crypto.handle({'action': 'alert', 'coin_id': 'solana', 'direction': 'above',
                                            'threshold': 90000}, client=FakeClient()))
        self.assertTrue(created['success'])
        listed = json.loads(crypto.handle({'action': 'alerts'}, client=FakeClient()))
        self.assertIn('SOLANA above ₦90,000', listed['result']['summary'])
        alert_id = created['result']['alert']['id']
        cancelled = json.loads(crypto.handle({'action': 'alert_cancel', 'alert_id': alert_id}, client=FakeClient()))
        self.assertTrue(cancelled['result']['removed'])
