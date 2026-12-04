"""
order.updated receiver for Bailey.

The commerce API signs every delivery with a timestamped HMAC. Bailey verifies
the signature before recording anything, and records only the status it was
told: chat reports what the store said, never what the model guessed.
"""
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3


class WebhookError(ValueError):
    pass


STATUSES = {'quoted', 'awaiting_user', 'paid', 'placed', 'shipped', 'failed', 'cancelled'}
TOLERANCE_SECONDS = 300


def verify(secret, body, header, now=None):
    """`t=<seconds>,v1=<hex>` over `<t>.<body>`. Same shape the API signs."""
    if not isinstance(secret, str) or len(secret) < 16:
        raise WebhookError('the webhook secret is not configured')
    parts = {}
    for piece in str(header or '').split(','):
        key, _, value = piece.partition('=')
        parts[key.strip()] = value.strip()
    timestamp = parts.get('t', '')
    signature = parts.get('v1', '')
    if not timestamp.isdigit() or len(signature) != 64:
        raise WebhookError('the signature header is malformed')
    current = int((now or datetime.now(timezone.utc)).timestamp())
    if abs(current - int(timestamp)) > TOLERANCE_SECONDS:
        raise WebhookError('the delivery is outside the accepted window')
    expected = hmac.new(secret.encode(), f'{timestamp}.{body}'.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature):
        raise WebhookError('the signature does not match the body')
    return True


class OrderUpdates:
    """A small, private record of what the store last said about each order."""

    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        self.path.chmod(0o600)
        with self._connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS updates (
                order_id TEXT PRIMARY KEY, status TEXT NOT NULL, merchant TEXT NOT NULL,
                receipt TEXT, updated_at TEXT NOT NULL, received_at INTEGER NOT NULL)''')

    def _connect(self):
        from contextlib import contextmanager

        @contextmanager
        def connection():
            db = sqlite3.connect(self.path, timeout=10)
            db.row_factory = sqlite3.Row
            try:
                with db:
                    yield db
            finally:
                db.close()
        return connection()

    def record(self, secret, body, header, now=None):
        verify(secret, body, header, now)
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeError) as exc:
            raise WebhookError('the delivery is not valid JSON') from exc
        if not isinstance(payload, dict) or payload.get('event') != 'order.updated':
            raise WebhookError('only order.updated deliveries are accepted')
        status = payload.get('status')
        if status not in STATUSES:
            raise WebhookError('the delivery carries an unknown status')
        order_id = payload.get('order_id')
        if not isinstance(order_id, str) or not order_id.startswith('ord_'):
            raise WebhookError('the delivery carries no order id')
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT INTO updates(order_id,status,merchant,receipt,updated_at,received_at) '
                       'VALUES(?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET '
                       'status=excluded.status, merchant=excluded.merchant, receipt=excluded.receipt, '
                       'updated_at=excluded.updated_at, received_at=excluded.received_at',
                       (order_id, status, str(payload.get('merchant', '')), payload.get('receipt'),
                        str(payload.get('updated_at', '')), int((now or datetime.now(timezone.utc)).timestamp())))
        return {'order_id': order_id, 'status': status}

    def status(self, order_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM updates WHERE order_id=?', (order_id,)).fetchone()
            return dict(row) if row else None
