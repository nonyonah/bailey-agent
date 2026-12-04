import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from bailey.commerce.wallets import AgentWallets, Authority, Limits, WalletError, kobo


class FakeAuthority(Authority):
    def __init__(self, owner_kind='user'):
        self.owner_kind = owner_kind
        self.calls = []

    def create_user_wallet(self, user_id):
        self.calls.append(('create', user_id))
        return {'wallet_id': 'wal_' + user_id[-6:], 'address': '0x' + 'ab' * 20, 'owner_kind': self.owner_kind}

    def add_agent_signer(self, wallet_id, limits):
        self.calls.append(('signer', wallet_id, limits.per_payment, limits.daily))

    def pause(self, wallet_id):
        self.calls.append(('pause', wallet_id))

    def revoke(self, wallet_id):
        self.calls.append(('revoke', wallet_id))


class WalletTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / 'wallets.db'
        self.salt = 'w' * 40
        self.authority = FakeAuthority()
        self.wallets = AgentWallets(self.path, self.authority, self.salt)
        self.limits = Limits(per_payment=kobo('5000'), daily=kobo('10000'), recipients=('0123456789',))

    def tearDown(self):
        self.directory.cleanup()

    def test_only_a_user_owned_wallet_is_accepted(self):
        with self.assertRaisesRegex(WalletError, 'user-owned'):
            AgentWallets(self.path, FakeAuthority(owner_kind='app'), self.salt).provision('photon:owner', self.limits)

    def test_provisions_user_wallet_and_registers_a_bounded_signer(self):
        result = self.wallets.provision('photon:owner', self.limits)
        self.assertEqual(result['owner'], 'user')
        self.assertIn(('signer', result['wallet_id'], kobo('5000'), kobo('10000')), self.authority.calls)
        self.assertEqual(self.wallets.status('photon:owner')['allowed_recipients'], 1)

    def test_stores_no_key_material(self):
        self.wallets.provision('photon:owner', self.limits)
        raw = self.path.read_bytes()
        for forbidden in (b'private', b'secret', b'Authorization'):
            self.assertNotIn(forbidden, raw)

    def test_enforces_per_payment_daily_and_recipient_limits(self):
        self.wallets.provision('photon:owner', self.limits)
        self.wallets.check('photon:owner', kobo('4000'), '0123456789')
        with self.assertRaisesRegex(WalletError, 'per-payment'):
            self.wallets.check('photon:owner', kobo('5001'), '0123456789')
        self.wallets.spend('photon:owner', kobo('4000'), '0123456789', 'ord_1')
        self.wallets.spend('photon:owner', kobo('4000'), '0123456789', 'ord_2')
        with self.assertRaisesRegex(WalletError, 'daily'):
            self.wallets.check('photon:owner', kobo('3000'), '0123456789')
        with self.assertRaisesRegex(WalletError, 'allowed list'):
            self.wallets.check('photon:owner', kobo('1000'), '0987654321')

    def test_pause_and_revoke_stop_new_payments(self):
        self.wallets.provision('photon:owner', self.limits)
        self.wallets.pause('photon:owner')
        with self.assertRaisesRegex(WalletError, 'paused'):
            self.wallets.check('photon:owner', kobo('100'), '0123456789')
        self.wallets.resume('photon:owner')
        self.wallets.check('photon:owner', kobo('100'), '0123456789')
        self.wallets.revoke('photon:owner')
        with self.assertRaisesRegex(WalletError, 'revoked'):
            self.wallets.check('photon:owner', kobo('100'), '0123456789')
        self.assertTrue(any(call[0] == 'revoke' for call in self.authority.calls))
        with self.assertRaisesRegex(WalletError, 'already has a wallet'):
            self.wallets.provision('photon:owner', self.limits)

    def test_limits_must_be_ordered_and_positive(self):
        with self.assertRaisesRegex(WalletError, 'per-payment'):
            Limits(per_payment=kobo('20000'), daily=kobo('10000')).validated()
        with self.assertRaisesRegex(WalletError, 'positive'):
            Limits(per_payment=0, daily=kobo('10')).validated()

    def test_recipients_are_hashed_at_rest(self):
        self.wallets.provision('photon:owner', self.limits)
        with sqlite3.connect(self.path) as db:
            stored = db.execute('SELECT recipients FROM limits').fetchone()[0]
        self.assertNotIn('0123456789', stored)
        self.assertEqual(json.loads(stored)[0], self.wallets.recipient_hash('0123456789'))

    def test_unknown_user_is_refused(self):
        with self.assertRaisesRegex(WalletError, 'no agent wallet'):
            self.wallets.check('photon:stranger', kobo('100'), '0123456789')


if __name__ == '__main__':
    unittest.main()
