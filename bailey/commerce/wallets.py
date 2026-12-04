"""
Phase A: user-owned agent wallets with limits the user sets.

The wallet belongs to the user. Our backend holds a delegated signer key whose
authority is bounded by policy on the provider side and re-checked here, so a
bug in a model prompt or in this code cannot move more than the user allowed.
We never hold a key that can move funds alone, and no key material is stored in
this database.
"""
from dataclasses import dataclass
from decimal import Decimal
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid


class WalletError(ValueError):
    pass


@dataclass(frozen=True)
class Limits:
    """Kobo amounts, and destinations the user allowed. Raises before any signing."""

    per_payment: int
    daily: int
    recipients: tuple = ()

    def validated(self):
        if not all(isinstance(value, int) and value > 0 for value in (self.per_payment, self.daily)):
            raise WalletError('limits must be positive kobo amounts')
        if self.per_payment > self.daily:
            raise WalletError('the per-payment limit cannot exceed the daily limit')
        return self


def kobo(amount):
    try:
        value = Decimal(str(amount))
    except (ValueError, ArithmeticError) as exc:
        raise WalletError('amount must be decimal text') from exc
    units = value * 100
    if units != units.to_integral_value() or value <= 0:
        raise WalletError('amount must be a positive naira value')
    return int(units)


class Authority:
    """What a wallet provider must do. Privy implements this; tests use a fake."""

    def create_user_wallet(self, user_id):
        raise NotImplementedError

    def add_agent_signer(self, wallet_id, limits):
        raise NotImplementedError

    def pause(self, wallet_id):
        raise NotImplementedError

    def revoke(self, wallet_id):
        raise NotImplementedError


class AgentWallets:
    def __init__(self, path, authority, salt, now=time.time):
        if not isinstance(salt, str) or len(salt) < 32:
            raise WalletError('a recipient salt of at least 32 characters is required')
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        self.path.chmod(0o600)
        self.authority = authority
        self._salt = salt
        self._now = now
        with self._connect() as db:
            db.executescript('''
            CREATE TABLE IF NOT EXISTS wallets (
              user_id TEXT PRIMARY KEY, wallet_id TEXT UNIQUE NOT NULL, address TEXT NOT NULL,
              owner_kind TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
              revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS limits (
              user_id TEXT PRIMARY KEY, per_payment INTEGER NOT NULL, daily INTEGER NOT NULL,
              recipients TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS spends (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL, recipient_hash TEXT NOT NULL,
              units INTEGER NOT NULL, order_id TEXT, at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS actions (
              id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL);
            ''')

    def _connect(self):
        from contextlib import contextmanager

        @contextmanager
        def connection():
            db = sqlite3.connect(self.path, timeout=10)
            db.row_factory = sqlite3.Row
            try:
                db.execute('PRAGMA foreign_keys=ON')
                db.execute('PRAGMA busy_timeout=10000')
                with db:
                    yield db
            finally:
                db.close()
        return connection()

    def recipient_hash(self, recipient):
        if not isinstance(recipient, str) or not recipient.strip():
            raise WalletError('a recipient is required')
        return hmac.new(self._salt.encode(), recipient.strip().encode(), hashlib.sha256).hexdigest()

    def provision(self, user_id, limits):
        limits = limits.validated()
        record = self.authority.create_user_wallet(user_id)
        # Only a user-owned wallet is acceptable: an app-owned wallet would mean
        # we hold authority over the person's money.
        if record.get('owner_kind') != 'user':
            raise WalletError('only a user-owned wallet may be provisioned')
        if not record.get('wallet_id') or not record.get('address'):
            raise WalletError('wallet metadata is incomplete')
        self.authority.add_agent_signer(record['wallet_id'], limits)
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT 1 FROM wallets WHERE user_id=?', (user_id,)).fetchone():
                raise WalletError('this user already has a wallet; revoke it before provisioning another')
            db.execute('INSERT INTO wallets(user_id,wallet_id,address,owner_kind,created_at) VALUES(?,?,?,?,?)',
                       (user_id, record['wallet_id'], record['address'], 'user', int(self._now()))) 
            db.execute('INSERT INTO limits(user_id,per_payment,daily,recipients) VALUES(?,?,?,?)',
                       (user_id, limits.per_payment, limits.daily,
                        json.dumps([self.recipient_hash(item) for item in limits.recipients], sort_keys=True)))
            self._action(db, user_id, 'provisioned')
        return {'wallet_id': record['wallet_id'], 'address': record['address'], 'owner': 'user',
                'per_payment': limits.per_payment, 'daily': limits.daily}

    def set_limits(self, user_id, limits):
        limits = limits.validated()
        self.authority.add_agent_signer(self.wallet(user_id)['wallet_id'], limits)
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE limits SET per_payment=?, daily=?, recipients=? WHERE user_id=?',
                       (limits.per_payment, limits.daily,
                        json.dumps([self.recipient_hash(item) for item in limits.recipients], sort_keys=True), user_id))
            self._action(db, user_id, 'limits_updated')

    def wallet(self, user_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM wallets WHERE user_id=?', (user_id,)).fetchone()
            if row is None:
                raise WalletError('no agent wallet provisioned for this user')
            return dict(row)

    def status(self, user_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM wallets WHERE user_id=?', (user_id,)).fetchone()
            if row is None:
                raise WalletError('no agent wallet provisioned for this user')
            limits = db.execute('SELECT * FROM limits WHERE user_id=?', (user_id,)).fetchone()
            return {'address': row['address'], 'owner': row['owner_kind'], 'paused': bool(row['paused']),
                    'revoked': bool(row['revoked']), 'per_payment': limits['per_payment'],
                    'daily': limits['daily'], 'allowed_recipients': len(json.loads(limits['recipients']))}

    def check(self, user_id, units, recipient):
        """Refuse before any signing. `recipient` is the raw destination."""
        self.check_digest(user_id, units, self.recipient_hash(recipient))

    def check_digest(self, user_id, units, recipient_hash):
        wallet = self.wallet(user_id)
        if wallet['revoked']:
            raise WalletError('the user revoked the agent’s authority; no new payment can be signed')
        if wallet['paused']:
            raise WalletError('the agent wallet is paused; resume it before paying')
        with self._connect() as db:
            limits = db.execute('SELECT * FROM limits WHERE user_id=?', (user_id,)).fetchone()
            allowed = set(json.loads(limits['recipients']))
            if allowed and recipient_hash not in allowed:
                raise WalletError('this recipient is not on the user’s allowed list')
            if not isinstance(units, int) or units <= 0:
                raise WalletError('amount must be a positive kobo value')
            if units > limits['per_payment']:
                raise WalletError('amount is above the per-payment limit the user set')
            spent = db.execute('SELECT COALESCE(SUM(units),0) FROM spends WHERE user_id=? AND at>?',
                               (user_id, int(self._now()) - 86400)).fetchone()[0]
            if spent + units > limits['daily']:
                raise WalletError('amount is above the daily limit the user set')

    def spend(self, user_id, units, recipient, order_id=None):
        return self.spend_digest(user_id, units, self.recipient_hash(recipient), order_id)

    def spend_digest(self, user_id, units, recipient_hash, order_id=None):
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            limits = db.execute('SELECT * FROM limits WHERE user_id=?', (user_id,)).fetchone()
            wallet = db.execute('SELECT * FROM wallets WHERE user_id=?', (user_id,)).fetchone()
            if limits is None or wallet is None:
                raise WalletError('no agent wallet provisioned for this user')
            if wallet['revoked'] or wallet['paused']:
                raise WalletError('this wallet may not pay right now')
            if not isinstance(units, int) or units <= 0 or units > limits['per_payment']:
                raise WalletError('amount is above the per-payment limit the user set')
            allowed = set(json.loads(limits['recipients']))
            if allowed and recipient_hash not in allowed:
                raise WalletError('this recipient is not on the user’s allowed list')
            spent = db.execute('SELECT COALESCE(SUM(units),0) FROM spends WHERE user_id=? AND at>?',
                               (user_id, int(self._now()) - 86400)).fetchone()[0]
            if spent + units > limits['daily']:
                raise WalletError('amount is above the daily limit the user set')
            db.execute('INSERT INTO spends(id,user_id,recipient_hash,units,order_id,at) VALUES(?,?,?,?,?,?)',
                       ('spn_' + uuid.uuid4().hex[:24], user_id, recipient_hash,
                        units, order_id, int(self._now())))
        return {'signed_within_limits': True, 'units': units}

    def pause(self, user_id):
        self.authority.pause(self.wallet(user_id)['wallet_id'])
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE wallets SET paused=1 WHERE user_id=?', (user_id,))
            self._action(db, user_id, 'paused')
        return {'paused': True}

    def resume(self, user_id):
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE wallets SET paused=0 WHERE user_id=?', (user_id,))
            self._action(db, user_id, 'resumed')
        return {'paused': False}

    def revoke(self, user_id):
        self.authority.revoke(self.wallet(user_id)['wallet_id'])
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE wallets SET revoked=1, paused=1 WHERE user_id=?', (user_id,))
            self._action(db, user_id, 'revoked')
        return {'revoked': True}

    def _action(self, db, user_id, action):
        db.execute('INSERT INTO actions(user_id,action,at) VALUES(?,?,?)', (user_id, action, int(self._now())))
