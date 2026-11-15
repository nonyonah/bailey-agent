"""Transactional multi-user rehearsal ledger; model tools cannot approve actions."""
from contextlib import contextmanager
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import time
import uuid

CATALOG = {'demo-notebook': ('Bailey test shop', 'Notebook', 300000),
           'demo-subscription': ('Bailey test shop', 'Monthly demo subscription', 150000)}


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


def units(value, decimals):
    if not isinstance(value, str) or len(value) > 20:
        raise ValueError('Amount must be decimal text')
    import re
    if not re.fullmatch(r'\d+(?:\.\d+)?', value):
        raise ValueError('Invalid amount')
    amount = Decimal(value) * (10 ** decimals)
    if amount != amount.to_integral_value() or amount <= 0 or amount > 100 * 10**decimals:
        raise ValueError('Amount must be positive, within precision, and at most 100')
    return int(amount)


class Engine:
    def __init__(self, path):
        self.path = Path(path)
        if self.path.is_symlink():
            raise ValueError('Symlink database refused')
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        self.path.chmod(0o600)
        with self.db() as db:
            db.executescript('''
            CREATE TABLE IF NOT EXISTS users (
              id TEXT PRIMARY KEY, channel TEXT UNIQUE NOT NULL, paused INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS identities (alias TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id));
            CREATE TABLE IF NOT EXISTS wallets (
              user_id TEXT PRIMARY KEY REFERENCES users(id), wallet_id TEXT UNIQUE NOT NULL,
              address TEXT UNIQUE NOT NULL, owner_id TEXT NOT NULL, app_id TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS wallet_history (
              id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, metadata TEXT NOT NULL,
              reason TEXT NOT NULL, replaced_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS invites (
              hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL, used INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS sessions (
              hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS proposals (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), request_key TEXT NOT NULL,
              body TEXT NOT NULL, hash TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL,
              receipt TEXT, created INTEGER NOT NULL, UNIQUE(user_id,request_key));
            CREATE TABLE IF NOT EXISTS postings (
              id INTEGER PRIMARY KEY, event TEXT NOT NULL, user_id TEXT NOT NULL, asset TEXT NOT NULL,
              account TEXT NOT NULL, units INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS events (
              id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, proposal_id TEXT, action TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS credentials (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), public_key BLOB NOT NULL, counter INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS challenges (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, proposal_id TEXT,
              challenge BLOB NOT NULL, body_hash TEXT, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
            ''')

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('PRAGMA busy_timeout=10000')
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def posting(db, event, user, asset, account, value):
        db.executemany('INSERT INTO postings(event,user_id,asset,account,units) VALUES(?,?,?,?,?)',
                       [(event, user, asset, account, value), (event, user, asset, 'clearing', -value)])

    def invite(self, channel, now=None):
        now = int(time.time()) if now is None else now
        if not isinstance(channel, str) or not channel.startswith('photon:') or len(channel) > 200:
            raise ValueError('Verified Photon identity required')
        token = secrets.token_urlsafe(32)
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT id FROM users WHERE channel=?', (channel,)).fetchone()
            user = row['id'] if row else str(uuid.uuid4())
            if not row:
                db.execute('INSERT INTO users(id,channel) VALUES(?,?)', (user, channel))
                self.posting(db, 'welcome-'+user, user, 'SIM_USDC', 'wallet', 100_000_000)
            if db.execute('SELECT 1 FROM credentials WHERE user_id=?', (user,)).fetchone():
                raise ValueError('Already enrolled; use passkey login, not a new invite')
            db.execute('UPDATE invites SET used=1 WHERE user_id=?', (user,))
            db.execute('INSERT INTO invites(hash,user_id,expires) VALUES(?,?,?)', (digest(token), user, now+900))
        return {'user_id': user, 'invite': token, 'expires': now+900}

    def redeem(self, token, now=None):
        now = int(time.time()) if now is None else now
        session = secrets.token_urlsafe(32)
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM invites WHERE hash=? AND used=0 AND expires>?', (digest(token), now)).fetchone()
            if row is None:
                raise ValueError('Invalid or expired invitation')
            db.execute('UPDATE invites SET used=1 WHERE hash=?', (digest(token),))
            db.execute('INSERT INTO sessions VALUES(?,?,?)', (digest(session), row['user_id'], now+3600))
        return session

    def user_session(self, token):
        with self.db() as db:
            row = db.execute('SELECT user_id FROM sessions WHERE hash=? AND expires>?', (digest(token), int(time.time()))).fetchone()
            if row is None:
                raise ValueError('Session expired; log in with your passkey')
            return row['user_id']

    def user_channel(self, identity):
        with self.db() as db:
            row = db.execute('SELECT id FROM users WHERE channel=? UNION SELECT user_id AS id FROM identities WHERE alias=?', (identity,identity)).fetchone()
            if row is None:
                raise ValueError('Payment tester not enrolled; operator invitation required')
            return row['id']

    def link_alias(self, user, identity):
        if not isinstance(identity, str) or not identity.startswith('photon:'):
            raise ValueError('Photon identity required')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            existing = db.execute('SELECT id FROM users WHERE channel=? UNION SELECT user_id AS id FROM identities WHERE alias=?', (identity,identity)).fetchone()
            if existing and existing['id'] != user:
                raise ValueError('Identity already belongs to another tester')
            db.execute('INSERT OR IGNORE INTO identities VALUES(?,?)', (identity,user))

    def bind_wallet(self, user, record):
        from .payment_testnet import address
        if record.get('provider') != 'privy' or record.get('chainId') != 84532:
            raise ValueError('Privy Base Sepolia wallet required')
        wallet_address = address(record.get('address'))
        if not all(isinstance(record.get(k),str) and record[k] for k in ('walletId','ownerId','appId')):
            raise ValueError('Wallet ownership metadata required')
        values=(user,record['walletId'],wallet_address,record['ownerId'],record['appId'])
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
            if old and tuple(old)!=values:
                raise ValueError('Existing wallet cannot be reassigned')
            db.execute('INSERT OR IGNORE INTO wallets VALUES(?,?,?,?,?)',values)
            stored=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
            if not stored or tuple(stored)!=values:
                raise ValueError('Wallet already assigned to another user')

    def wallet(self, user):
        with self.db() as db:
            row=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
            if not row:
                raise ValueError('No individual wallet provisioned for this user')
            return {'provider':'privy','address':row['address'],'network':'Base Sepolia','chain_id':84532,
                    'note':'Your configured wallet; not a live balance check. Testnet only.'}

    def replace_wallet(self, user, record, reason):
        from .payment_testnet import address
        if not isinstance(reason,str) or not 5<=len(reason)<=300:
            raise ValueError('Explicit operator replacement reason required')
        if record.get('provider')!='privy' or record.get('chainId')!=84532:
            raise ValueError('Base Sepolia wallet required')
        new_address=address(record.get('address'))
        if not all(isinstance(record.get(k),str) and record[k] for k in ('walletId','ownerId','appId')):
            raise ValueError('Complete public wallet binding required')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
            if not old:raise ValueError('Bind the original wallet before replacing it')
            if old['wallet_id']==record['walletId']:
                if old['address']==new_address and old['owner_id']==record['ownerId'] and old['app_id']==record['appId']:return
                raise ValueError('Existing wallet binding mismatch')
            if db.execute("SELECT 1 FROM proposals WHERE user_id=? AND status IN ('submitting','submission_unknown','broadcast')",(user,)).fetchone():
                raise ValueError('Reconcile pending onchain transactions before replacing wallet')
            db.execute('INSERT INTO wallet_history(user_id,metadata,reason,replaced_at) VALUES(?,?,?,?)',
                       (user,canonical(dict(old)),reason,int(time.time())))
            db.execute("UPDATE proposals SET status='cancelled' WHERE user_id=? AND status IN ('proposed','authorized')",(user,))
            db.execute('UPDATE wallets SET wallet_id=?,address=?,owner_id=?,app_id=? WHERE user_id=?',
                       (record['walletId'],new_address,record['ownerId'],record['appId'],user))

    def prepare(self, user, kind, amount=None, item=None, request_key=None, now=None):
        now = int(time.time()) if now is None else now
        if not isinstance(request_key, str) or not 1 <= len(request_key) <= 100:
            raise ValueError('A retry-safe request key is required')
        if kind == 'testnet_self_transfer':
            from .payment_testnet import USDC
            with self.db() as db:
                wallet=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
            if not wallet:
                raise ValueError('No individual wallet provisioned for this user')
            body={'kind':kind,'mode':'TESTNET','chain_id':84532,'token':'USDC','token_address':USDC,
                  'wallet_id':wallet['wallet_id'],'source':wallet['address'],'destination':wallet['address'],
                  'debit_asset':'TEST_USDC','debit_units':10000,'amount':'0.01','sponsor':True,
                  'note':'0.01 test USDC to your own wallet. Sponsored gas requested; no fiat or card credit.'}
        elif kind == 'fund':
            value = units(amount, 6)
            body = {'kind': kind, 'mode': 'SIMULATION', 'chain_id': 84532, 'token': 'SIM_USDC',
                    'debit_asset': 'SIM_USDC', 'debit_units': value + 100000,
                    'credit_asset': 'SIM_NGN', 'credit_units': value*150000//1000000,
                    'rate': '1500', 'fee': '0.10 SIM_USDC',
                    'destination': 'Synthetic bank account; no card credit asserted'}
        elif kind == 'purchase' and item in CATALOG:
            merchant, title, price = CATALOG[item]
            body = {'kind': kind, 'mode': 'SIMULATION', 'merchant': merchant, 'item': item,
                    'title': title, 'debit_asset': 'SIM_NGN', 'debit_units': price,
                    'destination': 'Demo merchant only; no external checkout or recurring debit'}
        else:
            raise ValueError('Select fund or an allowlisted demo purchase')
        encoded = canonical(body)
        identifier = str(uuid.uuid4())
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            self._active(db, user)
            old = db.execute('SELECT * FROM proposals WHERE user_id=? AND request_key=?', (user, request_key)).fetchone()
            if old:
                if old['body'] != encoded:
                    raise ValueError('Request key already used for different terms')
                return self.view(old)
            if kind=='testnet_self_transfer' and db.execute("SELECT 1 FROM proposals WHERE user_id=? AND status IN ('submitting','submission_unknown','broadcast')",(user,)).fetchone():
                raise ValueError('Resolve the pending onchain check before preparing another')
            db.execute('INSERT INTO proposals VALUES(?,?,?,?,?,?,?,NULL,?)',
                       (identifier, user, request_key, encoded, digest(encoded), now+90, 'proposed', now))
            db.execute('INSERT INTO events(user_id,proposal_id,action,at) VALUES(?,?,?,?)', (user, identifier, 'proposed', now))
        return self.get(user, identifier)

    @staticmethod
    def view(row):
        return {'id': row['id'], 'terms': json.loads(row['body']), 'status': row['status'],
                'expires': row['expires'], 'receipt': row['receipt'], 'live_funds_moved': False}

    def get(self, user, identifier):
        with self.db() as db:
            row = db.execute('SELECT * FROM proposals WHERE user_id=? AND id=?', (user, identifier)).fetchone()
            if row is None:
                raise ValueError('Proposal unavailable')
            return self.view(row)

    @staticmethod
    def _active(db, user):
        row = db.execute('SELECT paused FROM users WHERE id=?', (user,)).fetchone()
        if row is None or row['paused']:
            raise ValueError('Tester unavailable or payment kill switch enabled')

    def settle_verified(self, db, user, identifier, body_hash, now):
        """Called inside the same transaction that consumes a verified passkey challenge."""
        self._active(db, user)
        row = db.execute('SELECT * FROM proposals WHERE id=? AND user_id=?', (identifier,user)).fetchone()
        if row is None or row['hash'] != body_hash or row['hash'] != digest(row['body']):
            raise ValueError('Proposal changed or unavailable')
        if row['status'] != 'proposed' or row['expires'] <= now:
            raise ValueError('Proposal expired or already consumed')
        body = json.loads(row['body'])
        if body.get('kind') == 'testnet_self_transfer':
            count=db.execute("SELECT COUNT(*) FROM events WHERE user_id=? AND action='passkey_approved_testnet' AND at>?",(user,now-86400)).fetchone()[0]
            if count>=10:
                raise ValueError('Daily testnet check limit reached')
            db.execute("UPDATE proposals SET status='authorized' WHERE id=?",(identifier,))
            db.execute('INSERT INTO events(user_id,proposal_id,action,at) VALUES(?,?,?,?)',
                       (user,identifier,'passkey_approved_testnet',now))
            return
        asset, value = body['debit_asset'], body['debit_units']
        account = 'wallet' if asset == 'SIM_USDC' else 'bank'
        balance = db.execute('SELECT COALESCE(SUM(units),0) FROM postings WHERE user_id=? AND asset=? AND account=?', (user,asset,account)).fetchone()[0]
        if balance < value:
            raise ValueError('Insufficient simulated balance')
        # Funding and purchases use separate atomic rolling budgets.
        caps = [(86400, 100_000_000), (604800, 300_000_000), (2592000, 1_000_000_000)] if asset == 'SIM_USDC' else [(86400,15_000_000),(604800,45_000_000),(2592000,150_000_000)]
        for window, cap in caps:
            used = 0
            for prior in db.execute("SELECT p.body FROM proposals p JOIN events e ON e.proposal_id=p.id WHERE p.user_id=? AND e.action='passkey_approved_simulation' AND e.at>?", (user,now-window)):
                terms = json.loads(prior['body'])
                if terms['debit_asset'] == asset:
                    used += terms['debit_units']
            if used + value > cap:
                raise ValueError('Rolling demo budget exceeded')
        self.posting(db, identifier, user, asset, account, -value)
        if body['kind'] == 'fund':
            self.posting(db, identifier, user, body['credit_asset'], 'bank', body['credit_units'])
        db.execute("UPDATE proposals SET status='settled',receipt=? WHERE id=?", ('SIM-RECEIPT-'+identifier, identifier))
        db.execute('INSERT INTO events(user_id,proposal_id,action,at) VALUES(?,?,?,?)', (user,identifier,'passkey_approved_simulation',now))

    def summary(self, user):
        with self.db() as db:
            balances = [dict(r) for r in db.execute("SELECT asset,account,SUM(units) AS units FROM postings WHERE user_id=? AND account!='clearing' GROUP BY asset,account",(user,))]
            for balance in balances:
                decimals = 6 if balance['asset'] == 'SIM_USDC' else 2
                balance['decimals'] = decimals
                balance['amount'] = format(Decimal(balance['units']) / Decimal(10**decimals), f'.{decimals}f')
                balance['display_balance'] = balance['amount'] + ' ' + balance['asset']
            orders = [self.view(r) for r in db.execute('SELECT * FROM proposals WHERE user_id=? ORDER BY created DESC LIMIT 25',(user,))]
            row = db.execute('SELECT paused FROM users WHERE id=?',(user,)).fetchone()
            return {'mode':'SIMULATION','balances':balances,'proposals':orders,'paused': bool(row['paused']) if row else True}

    def stop(self, user):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE users SET paused=1 WHERE id=?',(user,))
            db.execute("UPDATE proposals SET status='cancelled' WHERE user_id=? AND status IN ('proposed','authorized')",(user,))
        return {'paused':True, 'live_funds_moved':False}
