"""
Paycrest payouts from the user's own wallet.

Phase B pays the user's own bank account. Phase C pays a merchant's checkout
bank account (a Jumia virtual account, for example) so a bank-transfer checkout
can be settled from the wallet.

Every payout is preceded by a verified account name and an amount read from the
provider, and by the person's approval. If the recipient or the amount differs
from the quote, we stop and ask again instead of paying.
"""
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

from .wallets import kobo


class PayoutError(ValueError):
    pass


@dataclass(frozen=True)
class PayoutQuote:
    """What the provider actually said. No field here is computed by a model."""

    direction: str
    amount_usdc: str
    institution: str
    account_hash: str
    account_masked: str
    verified_name: str
    rate: str
    payout_ngn: str
    fees_usdc: str
    expires_at: int

    def display(self):
        return {'direction': self.direction, 'account_name': self.verified_name,
                'account': self.account_masked, 'amount': f'{self.amount_usdc} USDC',
                'payout': f'₦{self.payout_ngn}', 'rate': self.rate, 'fees': f'{self.fees_usdc} USDC'}


def mask(account):
    account = str(account)
    return '•' * max(0, len(account) - 4) + account[-4:]


class PaycrestPayoutRail:
    """The rail behind one interface, so Paycrest can be swapped later."""

    id = 'paycrest'
    direction = 'stablecoin_to_fiat'

    def __init__(self, http, wallets, salt, approval_ttl=90, now=time.time):
        if not isinstance(salt, str) or len(salt) < 32:
            raise PayoutError('a payout salt of at least 32 characters is required')
        self.http = http
        self.wallets = wallets
        self._salt = salt
        self._ttl = approval_ttl
        self._now = now
        self.path = Path(wallets.path).with_name('payouts.db')
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        with self._connect() as db:
            db.executescript('''
            CREATE TABLE IF NOT EXISTS payouts (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL, direction TEXT NOT NULL,
              quote TEXT NOT NULL, terms_hash TEXT NOT NULL, status TEXT NOT NULL,
              approval_challenge TEXT, approved_at INTEGER, provider_order TEXT,
              created_at INTEGER NOT NULL, expires INTEGER NOT NULL);
            ''')

    def _connect(self):
        from contextlib import contextmanager

        @contextmanager
        def connection():
            db = sqlite3.connect(self.path, timeout=10)
            db.row_factory = sqlite3.Row
            try:
                db.execute('PRAGMA busy_timeout=10000')
                with db:
                    yield db
            finally:
                db.close()
        return connection()

    def account_hash(self, account):
        return hmac.new(self._salt.encode(), str(account).encode(), hashlib.sha256).hexdigest()

    def institutions(self, currency='NGN'):
        return self.http.get(f'/institutions/{currency}')

    def verify(self, institution, account_identifier):
        """The provider resolves the account holder name; we never type it ourselves."""
        if not re.fullmatch(r'\d{10}', str(account_identifier)):
            raise PayoutError('a NGN bank account is ten digits')
        if not re.fullmatch(r'[A-Z0-9]{4,20}', str(institution)):
            raise PayoutError('a valid institution code is required')
        data = self.http.get(f'/verify-account?institution={institution}&accountIdentifier={account_identifier}')
        name = data.get('accountName') if isinstance(data, dict) else None
        if not isinstance(name, str) or not name.strip():
            raise PayoutError('the provider did not resolve an account name; do not pay it')
        return name.strip()

    def quote(self, user_id, direction, amount_usdc, institution, account_identifier):
        if direction not in ('user_bank', 'merchant'):
            raise PayoutError('direction must be user_bank or merchant')
        self.wallets.status(user_id)
        verified = self.verify(institution, account_identifier)
        rates = self.http.get(f'/rates/base/USDC/{amount_usdc}/NGN')
        try:
            rate = Decimal(str(rates['sell']['rate']))
            amount = Decimal(str(amount_usdc))
        except (KeyError, TypeError, InvalidOperation) as exc:
            raise PayoutError('the provider did not return an acceptable rate') from exc
        if rate <= 0 or amount <= 0:
            raise PayoutError('the provider rate was not usable')
        return PayoutQuote(direction=direction, amount_usdc=format(amount, 'f'), institution=institution,
                           account_hash=self.account_hash(account_identifier),
                           account_masked=mask(account_identifier), verified_name=verified,
                           rate=str(rate), payout_ngn=format(amount * rate, '.2f'), fees_usdc='0.10',
                           expires_at=int(self._now()) + self._ttl)

    def prepare(self, user_id, quote, user_ref):
        """Freeze the terms and ask the person. Shows the verified name and amount."""
        if quote.expires_at <= int(self._now()):
            raise PayoutError('this quote expired; prepare a fresh one')
        # The wallet's ceilings are naira, so the amount checked against them is the
        # payout at the provider's own rate, not the stablecoin quantity.
        units = kobo(Decimal(quote.payout_ngn))
        self.wallets.check_digest(user_id, units, quote.account_hash)
        terms = {'user_id': user_id, 'direction': quote.direction, 'amount_usdc': quote.amount_usdc,
                 'institution': quote.institution, 'account_hash': quote.account_hash,
                 'verified_name': quote.verified_name, 'rate': quote.rate,
                 'payout_ngn': quote.payout_ngn, 'fees_usdc': quote.fees_usdc, 'user_ref': user_ref}
        encoded = json.dumps(terms, sort_keys=True, separators=(',', ':'))
        terms_hash = hashlib.sha256(encoded.encode()).hexdigest()
        identifier = 'pot_' + uuid.uuid4().hex[:24]
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT INTO payouts(id,user_id,direction,quote,terms_hash,status,created_at,expires) '
                       'VALUES(?,?,?,?,?,?,?,?)',
                       (identifier, user_id, quote.direction, encoded, terms_hash, 'awaiting_user',
                        int(self._now()), quote.expires_at))
        return {'payout_id': identifier, 'status': 'awaiting_user', 'approval_required': True,
                'terms_hash': terms_hash, 'display': quote.display(),
                'instruction': 'Show the verified account name and amount to the person and get their approval on the review site.'}

    def approve(self, payout_id, code, actor='operator'):
        if actor != 'operator':
            raise PayoutError('only the separate operator CLI may approve a payout')
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM payouts WHERE id=?', (payout_id,)).fetchone()
            if row is None:
                raise PayoutError('unknown payout')
            if row['status'] != 'awaiting_user':
                raise PayoutError(f'a {row["status"]} payout cannot be approved')
            if row['expires'] <= int(self._now()):
                db.execute("UPDATE payouts SET status='expired' WHERE id=?", (payout_id,))
                raise PayoutError('the payout request expired; prepare a fresh one')
            if not isinstance(code, str) or not hmac.compare_digest(code, row['terms_hash'][:12]):
                raise PayoutError('the approval code does not match these exact terms')
            db.execute("UPDATE payouts SET status='approved', approval_challenge=?, approved_at=? WHERE id=?",
                       (row['terms_hash'][:12], int(self._now()), payout_id))
        return {'payout_id': payout_id, 'status': 'approved'}

    def settle(self, payout_id, account_identifier, refund_address):
        """Create the provider order. The account and amount must match what was approved."""
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM payouts WHERE id=?', (payout_id,)).fetchone()
            if row is None:
                raise PayoutError('unknown payout')
            if row['status'] != 'approved':
                raise PayoutError('a payout is only settled after approval')
            if self.account_hash(account_identifier) != json.loads(row['quote'])['account_hash']:
                raise PayoutError('the recipient differs from the approved quote; ask the person again')
            terms = json.loads(row['quote'])
            self.wallets.spend_digest(row['user_id'], kobo(Decimal(terms['payout_ngn'])), terms['account_hash'], payout_id)
            order = self.http.post('/sender/orders', {
                'amount': terms['amount_usdc'],
                'source': {'type': 'crypto', 'currency': 'USDC', 'network': 'base', 'refundAddress': refund_address},
                'destination': {'type': 'fiat', 'currency': 'NGN', 'recipient': {
                    'institution': terms['institution'], 'accountIdentifier': account_identifier,
                    'accountName': terms['verified_name'], 'memo': 'Bailey payout'}},
                'reference': payout_id})
            provider_order = order.get('id') if isinstance(order, dict) else None
            db.execute("UPDATE payouts SET status='submitted', provider_order=? WHERE id=?",
                       (provider_order, payout_id))
        return {'payout_id': payout_id, 'status': 'submitted', 'provider_order': provider_order,
                'amount': f"{terms['amount_usdc']} USDC", 'payout': f"₦{terms['payout_ngn']}",
                'account_name': terms['verified_name']}
