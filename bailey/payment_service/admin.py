"""Private operator audit/recovery commands; never registered as AI tools."""
import argparse
import json
import os
import time
from .engine import Engine


def audit(engine,user):
    with engine.db() as db:
        imbalance=[dict(r) for r in db.execute('SELECT event,asset,SUM(units) AS total FROM postings WHERE user_id=? GROUP BY event,asset HAVING total!=0',(user,))]
        negative=[dict(r) for r in db.execute("SELECT asset,account,SUM(units) AS total FROM postings WHERE user_id=? AND account!='clearing' GROUP BY asset,account HAVING total<0",(user,))]
        bad_receipts=db.execute("SELECT COUNT(*) FROM proposals WHERE user_id=? AND status='settled' AND receipt IS NULL",(user,)).fetchone()[0]
    return {'mode':'SIMULATION','ledger_balanced':not imbalance,'negative_balances':negative,
            'missing_receipts':bad_receipts,'ok':not imbalance and not negative and not bad_receipts}


def resume(engine,user,reason):
    if not isinstance(reason,str) or not 5<=len(reason)<=300:
        raise ValueError('A recovery reason of 5–300 characters is required')
    result=audit(engine,user)
    if not result['ok']:
        raise ValueError('Ledger audit must pass before resuming')
    with engine.db() as db:
        db.execute('BEGIN IMMEDIATE')
        if not db.execute('SELECT 1 FROM credentials WHERE user_id=?',(user,)).fetchone():
            raise ValueError('Passkey enrollment required')
        db.execute('UPDATE users SET paused=0 WHERE id=?',(user,))
        # Reason is an operator-provided audit note, not model authorization.
        db.execute('INSERT INTO events(user_id,action,at) VALUES(?,?,?)',(user,'operator_resume: '+reason,int(time.time())))
    return {'resumed':True,'live_payments':False}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--db',default=os.environ.get('BAILEY_PAYMENT_DB','local/payments/testers.db'))
    p.add_argument('action',choices=('audit','resume','bind-wallet','replace-wallet','reconcile-receipt'))
    p.add_argument('identity',help='Exact registered photon:<sender> identity')
    p.add_argument('--reason')
    p.add_argument('--wallet-record',help='Operator-only JSON metadata path; never an AI tool argument')
    p.add_argument('--proposal-id')
    p.add_argument('--transaction-hash')
    args=p.parse_args()
    engine=Engine(args.db); user=engine.user_channel(args.identity)
    if args.action=='reconcile-receipt':
        from .worker import reconcile
        result=reconcile(engine,user,args.proposal_id,args.transaction_hash,args.reason)
    elif args.action in ('bind-wallet','replace-wallet'):
        if not args.wallet_record:p.error('--wallet-record required')
        from pathlib import Path
        record=json.loads(Path(args.wallet_record).read_text())
        if args.action=='bind-wallet':engine.bind_wallet(user,record)
        else:engine.replace_wallet(user,record,args.reason)
        result=engine.wallet(user)
    else:
        result=audit(engine,user) if args.action=='audit' else resume(engine,user,args.reason)
    print(json.dumps(result))


if __name__=='__main__':main()
