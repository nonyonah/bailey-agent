"""Private persistent simulation store shared by Hermes and the local CLI."""
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid
from decimal import Decimal
from .payment_provider import FundingIntent, amount_string


class Prototype:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Private file before opening SQLite; no actual beneficiary data is collected.
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        self.path.chmod(0o600)
        with self.connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS orders (
                id TEXT PRIMARY KEY, payload TEXT NOT NULL, preview TEXT NOT NULL,
                expires INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT)''')

    def connect(self):
        # Context manager supplied below closes connections, including on errors.
        from contextlib import contextmanager
        @contextmanager
        def connection():
            db = sqlite3.connect(self.path)
            db.row_factory = sqlite3.Row
            try:
                with db:
                    yield db
            finally:
                db.close()
        return connection()

    def prepare(self, amount, token='USDC', now=None):
        now = int(time.time()) if now is None else now
        amount = amount_string(amount)
        identifier = str(uuid.uuid4())
        # Never used for a network request. Not an actual bank beneficiary or wallet.
        payload = FundingIntent(amount, token, 'DEMO', '0000000000', 'SIMULATED USER',
                                '0x' + '1' * 40, identifier).payload()
        # Arbitrary fixture economics; no real exchange rate or provider fees.
        preview = {'mode': 'SIMULATION', 'provider': 'paycrest', 'network': 'base',
                   'token': token, 'cryptoAmount': amount, 'currency': 'NGN',
                   'fixtureRate': '1500', 'fixtureFee': '0.10',
                   'fixtureTotalCrypto': str(Decimal(amount) + Decimal('0.10')),
                   'fixturePayoutNGN': str(Decimal(amount) * Decimal('1500')),
                   'destination': 'Synthetic NGN bank account; NOT a card top-up',
                   'id': identifier, 'expiresAt': now + 90}
        with self.connect() as db:
            db.execute('INSERT INTO orders VALUES (?, ?, ?, ?, ?, NULL)',
                       (identifier, json.dumps(payload, sort_keys=True), json.dumps(preview), now + 90, 'proposed'))
        return preview

    def approve(self, identifier, outcome='settled', now=None):
        if outcome not in ('settled', 'pending', 'unknown', 'refunded'):
            raise ValueError('Unsupported simulated outcome')
        now = int(time.time()) if now is None else now
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM orders WHERE id=?', (identifier,)).fetchone()
            if row is None:
                raise ValueError('Unknown local proposal')
            if row['status'] == 'cancelled':
                raise ValueError('Simulation proposal was cancelled')
            if row['status'] != 'proposed':
                return dict(row)
            if now >= row['expires']:
                raise ValueError('Preview expired; prepare a fresh proposal')
            unresolved = db.execute("SELECT 1 FROM orders WHERE status IN ('pending', 'unknown')").fetchone()
            if unresolved:
                raise ValueError('An unresolved simulated order blocks new execution')
            receipt = 'SIM-PAYOUT-' + identifier if outcome == 'settled' else None
            db.execute('UPDATE orders SET status=?, receipt=? WHERE id=?', (outcome, receipt, identifier))
        return {'id': identifier, 'status': outcome, 'receipt': receipt,
                'mode': 'SIMULATION', 'approval': 'Local rehearsal only; no passkey or money movement'}

    def orders(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute('SELECT id,status,receipt,expires FROM orders ORDER BY rowid DESC')]
