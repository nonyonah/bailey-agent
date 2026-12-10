"""Check price alerts and message the owner when one fires. Runs from a timer, not the chat.

Usage: python scripts/check_alerts.py [--dry-run]
"""
import argparse
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from bailey.crypto import alerts as store  # noqa: E402
from bailey.crypto.client import Client, money  # noqa: E402


def price_alerts(alerts, client):
    coins = sorted({alert['coin_id'] for alert in alerts})
    if not coins:
        return []
    data = client.price(coins, 'ngn,usd')
    return store.fired(alerts, data)


def deliver(message, target='photon'):
    hermes = os.environ.get('HERMES_BIN') or 'hermes'
    subprocess.run([hermes, 'send', '-t', target, message], check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--target', default=os.environ.get('BAILEY_ALERT_TARGET', 'photon'))
    args = parser.parse_args()

    alerts = store.load()
    if not alerts:
        return 0
    try:
        fired = price_alerts(alerts, Client())
    except Exception as exc:
        print(json.dumps({'checked': len(alerts), 'error': str(exc)}))
        return 1
    for alert in fired:
        message = (f"{alert['coin_id'].upper()} is {money(alert['price'], alert['currency'])}, "
                   f"{alert['direction']} your {money(alert['threshold'], alert['currency'])} alert. "
                   f"Data by CoinGecko API")
        print(json.dumps({'fired': alert['id'], 'message': message}))
        if not args.dry_run:
            deliver(message, args.target)
            store.mark_fired(alert['id'])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
