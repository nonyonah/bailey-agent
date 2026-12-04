import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from bailey.commerce.webhooks import OrderUpdates, WebhookError, verify
from bailey.commerce.webhooks import TOLERANCE_SECONDS

import hashlib
import hmac

SECRET = 's' * 32
NOW = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)


def signed(body, secret=SECRET, at=None):
    stamp = int((at or NOW).timestamp())
    digest = hmac.new(secret.encode(), f'{stamp}.{body}'.encode(), hashlib.sha256).hexdigest()
    return f't={stamp},v1={digest}'


def delivery(status='paid', order_id='ord_' + 'a' * 24):
    return json.dumps({'event': 'order.updated', 'order_id': order_id, 'status': status,
                       'merchant': 'jumia', 'total': {'currency': 'NGN', 'units': 670000},
                       'receipt': 'SIM-1', 'updated_at': '2026-12-04T12:00:00.000Z'}, sort_keys=True)


class WebhookReceiverTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.updates = OrderUpdates(Path(self.directory.name) / 'updates.db')

    def tearDown(self):
        self.directory.cleanup()

    def test_accepts_its_own_signature_and_refuses_a_changed_body(self):
        body = delivery()
        self.assertTrue(verify(SECRET, body, signed(body), NOW))
        with self.assertRaisesRegex(WebhookError, 'does not match'):
            verify(SECRET, body + ' ', signed(body), NOW)
        with self.assertRaisesRegex(WebhookError, 'malformed'):
            verify(SECRET, body, 'garbage', NOW)

    def test_refuses_a_stale_delivery(self):
        body = delivery()
        old = datetime(2026, 12, 4, 11, 0, 0, tzinfo=timezone.utc)
        with self.assertRaisesRegex(WebhookError, 'outside the accepted window'):
            verify(SECRET, body, signed(body, at=old), NOW)
        self.assertLess(TOLERANCE_SECONDS, 3_601)

    def test_records_only_a_known_status_for_a_known_event(self):
        body = delivery('shipped')
        recorded = self.updates.record(SECRET, body, signed(body), NOW)
        self.assertEqual(recorded['status'], 'shipped')
        self.assertEqual(self.updates.status(recorded['order_id'])['status'], 'shipped')

        unknown = delivery('refunded')
        with self.assertRaisesRegex(WebhookError, 'unknown status'):
            self.updates.record(SECRET, unknown, signed(unknown), NOW)

        wrong_event = json.dumps({'event': 'order.deleted', 'order_id': 'ord_' + 'a' * 24, 'status': 'paid'})
        with self.assertRaisesRegex(WebhookError, 'only order.updated'):
            self.updates.record(SECRET, wrong_event, signed(wrong_event), NOW)

    def test_refuses_a_delivery_without_an_order_id(self):
        body = json.dumps({'event': 'order.updated', 'status': 'paid'})
        with self.assertRaisesRegex(WebhookError, 'no order id'):
            self.updates.record(SECRET, body, signed(body), NOW)


if __name__ == '__main__':
    unittest.main()
