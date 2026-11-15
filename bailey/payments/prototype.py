"""Interactive local payment rehearsal. All orders and approvals are simulated."""
import argparse
from decimal import Decimal
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid
from .paycrest import FundingIntent, PaycrestError, PaycrestPublicClient, amount_string


from .payment_store import Prototype


def chat(app):
    print('Bailey / Nigeria / Base / Paycrest — LOCAL SIMULATION')
    print('Try: fund 10 USDC | orders | approve <id> [settled|pending|unknown|refunded] | exit')
    print('Approvals here rehearse consent; they do not authorize any real transaction.')
    while True:
        try:
            parts = input('You: ').strip().split()
            if not parts:
                continue
            if parts == ['exit']:
                return
            if parts == ['orders']:
                result = app.orders()
            elif len(parts) == 3 and parts[0] == 'fund':
                result = app.prepare(parts[1], parts[2].upper())
            elif len(parts) in (2, 3) and parts[0] == 'approve':
                result = app.approve(parts[1], parts[2] if len(parts) == 3 else 'settled')
            else:
                print('Bailey: Use fund <amount> USDC|USDT, approve <id>, orders, or exit.')
                continue
            print('Bailey: ' + json.dumps(result, indent=2))
        except EOFError:
            return
        except ValueError as exc:
            print('Bailey: ' + str(exc))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', default='local/payments/prototype.db')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('chat')
    commands.add_parser('demo')
    quote = commands.add_parser('rate', help='Public read-only Paycrest preview; no API key')
    quote.add_argument('amount')
    quote.add_argument('--token', choices=('USDC', 'USDT'), default='USDC')
    commands.add_parser('institutions')
    commands.add_parser('tokens')
    args = parser.parse_args()
    try:
        if args.command in ('rate', 'institutions', 'tokens'):
            client = PaycrestPublicClient()
            result = client.rate(args.amount, args.token) if args.command == 'rate' else getattr(client, args.command)()
            print(json.dumps(result, indent=2, default=str))
        else:
            app = Prototype(args.db)
            if args.command == 'chat':
                chat(app)
            else:
                preview = app.prepare('10')
                print(json.dumps({'preview': preview, 'result': app.approve(preview['id'])}, indent=2))
    except (ValueError, PaycrestError) as exc:
        parser.exit(1, f'Bailey: {exc}\n')


if __name__ == '__main__':
    main()
