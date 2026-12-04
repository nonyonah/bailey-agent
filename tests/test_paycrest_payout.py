import tempfile
import unittest
from pathlib import Path

from bailey.commerce.paycrest import PaycrestPayoutRail, PayoutError
from bailey.commerce.wallets import AgentWallets, Authority, Limits, kobo


class FakeAuthority(Authority):
    def create_user_wallet(self, user_id):
        return {'wallet_id': 'wal_1', 'address': '0x' + 'cd' * 20, 'owner_kind': 'user'}

    def add_agent_signer(self, wallet_id, limits):
        return None

    def pause(self, wallet_id):
        return None

    def revoke(self, wallet_id):
        return None


class FakePaycrest:
    def __init__(self, name='ADA OKAFOR', rate='1500.50'):
        self.name = name
        self.rate = rate
        self.posts = []
        self.gets = []

    def get(self, path):
        self.gets.append(path)
        if path.startswith('/verify-account'):
            return {'accountName': self.name}
        if path.startswith('/rates/base/USDC'):
            return {'sell': {'rate': self.rate}}
        if path.startswith('/institutions'):
            return [{'code': 'GTBINGLA', 'name': 'GTBank', 'type': 'bank'}]
        raise AssertionError(path)

    def post(self, path, body):
        self.posts.append((path, body))
        return {'id': 'po_1', 'status': 'initiated'}


class PayoutTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.salt = 'p' * 40
        self.wallets = AgentWallets(root / 'wallets.db', FakeAuthority(), self.salt)
        self.wallets.provision('photon:owner', Limits(per_payment=kobo('50000'), daily=kobo('100000')))
        self.http = FakePaycrest()
        self.rail = PaycrestPayoutRail(self.http, self.wallets, self.salt)

    def tearDown(self):
        self.directory.cleanup()

    def quote(self, amount='10', direction='user_bank'):
        return self.rail.quote('photon:owner', direction, amount, 'GTBINGLA', '0123456789')

    def test_quote_reads_the_verified_name_and_rate_from_the_provider(self):
        quote = self.quote()
        self.assertEqual(quote.verified_name, 'ADA OKAFOR')
        self.assertEqual(quote.rate, '1500.50')
        self.assertEqual(quote.payout_ngn, '15005.00')
        self.assertEqual(quote.account_masked, '••••••6789')
        self.assertTrue(any(path.startswith('/verify-account') for path in self.http.gets))

    def test_refuses_a_payout_the_provider_cannot_name(self):
        self.http.name = ''
        with self.assertRaisesRegex(PayoutError, 'did not resolve an account name'):
            self.quote()

    def test_prepare_shows_the_verified_name_and_amount_and_needs_approval(self):
        prepared = self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        self.assertTrue(prepared['approval_required'])
        self.assertEqual(prepared['display']['account_name'], 'ADA OKAFOR')
        self.assertEqual(prepared['display']['payout'], '₦15005.00')
        self.assertNotIn('0123456789', str(prepared))
        with self.assertRaisesRegex(PayoutError, 'after approval'):
            self.rail.settle(prepared['payout_id'], '0123456789', '0x' + 'ef' * 20)
        self.assertEqual(self.http.posts, [])

    def test_approval_is_bound_to_the_exact_terms(self):
        prepared = self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        with self.assertRaisesRegex(PayoutError, 'does not match'):
            self.rail.approve(prepared['payout_id'], 'wrong-code')
        with self.assertRaisesRegex(PayoutError, 'operator CLI'):
            self.rail.approve(prepared['payout_id'], prepared['terms_hash'][:12], actor='model')
        approved = self.rail.approve(prepared['payout_id'], prepared['terms_hash'][:12])
        self.assertEqual(approved['status'], 'approved')

    def test_settle_refuses_a_different_recipient(self):
        prepared = self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        self.rail.approve(prepared['payout_id'], prepared['terms_hash'][:12])
        with self.assertRaisesRegex(PayoutError, 'differs from the approved quote'):
            self.rail.settle(prepared['payout_id'], '0987654321', '0x' + 'ef' * 20)
        self.assertEqual(self.http.posts, [])

    def test_settle_creates_the_provider_order_within_wallet_limits(self):
        prepared = self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        self.rail.approve(prepared['payout_id'], prepared['terms_hash'][:12])
        result = self.rail.settle(prepared['payout_id'], '0123456789', '0x' + 'ef' * 20)
        self.assertEqual(result['status'], 'submitted')
        self.assertEqual(result['account_name'], 'ADA OKAFOR')
        path, body = self.http.posts[0]
        self.assertEqual(path, '/sender/orders')
        self.assertEqual(body['amount'], '10')
        self.assertEqual(body['destination']['recipient']['accountName'], 'ADA OKAFOR')
        self.assertEqual(body['source']['network'], 'base')

    def test_wallet_limits_are_checked_in_naira_at_the_provider_rate(self):
        # 10 USDC at 1500.50 is ₦15,005.00, inside a ₦50,000 ceiling.
        self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        # 100 USDC is ₦150,050.00, above it, and must be refused before approval.
        with self.assertRaisesRegex(Exception, 'per-payment'):
            self.rail.prepare('photon:owner', self.quote(amount='100'), 'photon:owner')

    def test_a_tighter_naira_ceiling_refuses_a_stablecoin_amount_that_looked_small(self):
        from bailey.commerce.wallets import Limits
        self.wallets.set_limits('photon:owner', Limits(per_payment=kobo('15000'), daily=kobo('50000')))
        # ₦15,005.00 of payout is above a ₦15,000.00 per-payment ceiling.
        with self.assertRaisesRegex(Exception, 'per-payment'):
            self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        # A lower rate puts the same 10 USDC under the ceiling.
        self.http.rate = '1499.00'
        prepared = self.rail.prepare('photon:owner', self.quote(), 'photon:owner')
        self.assertEqual(prepared['display']['payout'], '₦14990.00')

    def test_merchant_checkout_account_is_a_direction_not_a_second_code_path(self):
        quote = self.quote(direction='merchant')
        self.assertEqual(quote.direction, 'merchant')
        prepared = self.rail.prepare('photon:owner', quote, 'photon:owner')
        self.assertEqual(prepared['display']['direction'], 'merchant')


if __name__ == '__main__':
    unittest.main()
