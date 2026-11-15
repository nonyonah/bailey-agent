"""Private Base Sepolia approval worker. No model-callable signing endpoint."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import time
from .engine import Engine, canonical, digest
from . import testnet


def validated(row, wallet):
    body=json.loads(row['body'])
    if (row['hash']!=digest(row['body']) or body.get('mode')!='TESTNET'
        or body.get('kind')!='testnet_self_transfer' or body.get('chain_id')!=84532
        or body.get('token_address')!=testnet.USDC or body.get('debit_units')!=10000
        or body.get('sponsor') is not True or body.get('wallet_id')!=wallet['wallet_id']
        or body.get('source')!=wallet['address'] or body.get('destination')!=wallet['address']):
        raise ValueError('Approved transaction binding mismatch')
    return body


def claim(engine, now=None):
    now=int(time.time()) if now is None else now
    with engine.db() as db:
        db.execute('BEGIN IMMEDIATE')
        # Approval is short-lived, not a standing mandate.
        db.execute("UPDATE proposals SET status='expired' WHERE status='authorized' AND id IN (SELECT proposal_id FROM events WHERE action='passkey_approved_testnet' AND at<=?)",(now-90,))
        row=db.execute("SELECT p.* FROM proposals p JOIN users u ON u.id=p.user_id WHERE p.status='authorized' AND u.paused=0 ORDER BY p.created LIMIT 1").fetchone()
        if not row:return None
        wallet=db.execute('SELECT * FROM wallets WHERE user_id=?',(row['user_id'],)).fetchone()
        body=validated(row,wallet)
        if wallet['app_id']!=os.environ.get('PRIVY_APP_ID') or wallet['owner_id']!=os.environ.get('PRIVY_WALLET_OWNER_ID'):
            raise ValueError('Worker credentials do not match wallet owner')
        if not db.execute("SELECT 1 FROM events WHERE proposal_id=? AND user_id=? AND action='passkey_approved_testnet' AND at>?",(row['id'],row['user_id'],now-90)).fetchone():
            raise ValueError('Fresh passkey approval required')
        db.execute("UPDATE proposals SET status='submitting' WHERE id=?",(row['id'],))
        return {**body,'proposal_id':row['id'],'app_id':wallet['app_id'],'owner_id':wallet['owner_id']}


def submit(payload):
    balance=testnet.balances(payload['source'])
    if int(balance['test_usdc_units'])<10000:
        raise ValueError('Insufficient test USDC')
    script=Path(__file__).resolve().parents[2]/'integrations/privy/send-test.mjs'
    result=subprocess.run(['node',str(script)],input=canonical(payload),text=True,
                          capture_output=True,timeout=60,check=True)
    response=json.loads(result.stdout)
    if response.get('chain_id')!=84532 or not re.fullmatch('0x[0-9a-fA-F]{64}',response.get('hash','')):
        raise ValueError('Invalid testnet submission response')
    return response['hash']


def confirmed(body, tx_hash):
    if int(testnet.rpc('eth_chainId',[]),16)!=84532:raise ValueError('Wrong network')
    receipt=testnet.rpc('eth_getTransactionReceipt',[tx_hash])
    if receipt is None:return 'broadcast'
    if receipt.get('transactionHash','').lower()!=tx_hash.lower():raise ValueError('Receipt mismatch')
    if receipt.get('status')=='0x0':return 'reverted'
    if receipt.get('status')!='0x1':raise ValueError('Invalid receipt status')
    topic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
    source='0x'+body['source'][2:].rjust(64,'0')
    destination='0x'+body['destination'][2:].rjust(64,'0')
    if not receipt.get('blockNumber'):raise ValueError('Receipt not mined')
    for log in receipt.get('logs',[]):
        if (log.get('address','').lower()==testnet.USDC.lower()
            and [t.lower() for t in log.get('topics',[])]==[topic,source,destination]
            and int(log.get('data','0x0'),16)==10000):return 'confirmed'
    raise ValueError('Expected USDC transfer event missing')


def tick(engine, sender=submit):
    payload=claim(engine)
    if payload:
        try:
            tx_hash=sender(payload)
        except Exception:
            # An HTTP timeout can follow a broadcast. Never retry automatically.
            with engine.db() as db:
                db.execute("UPDATE proposals SET status='submission_unknown' WHERE id=?",(payload['proposal_id'],))
        else:
            with engine.db() as db:
                db.execute("UPDATE proposals SET status='broadcast',receipt=? WHERE id=?",(tx_hash,payload['proposal_id']))
    with engine.db() as db:
        rows=db.execute("SELECT * FROM proposals WHERE status='broadcast'").fetchall()
    for row in rows:
        try:
            status=confirmed(json.loads(row['body']),row['receipt'])
        except Exception:
            continue  # Keep unverified transactions pending; never fabricate success.
        if status!='broadcast':
            with engine.db() as db:
                db.execute('UPDATE proposals SET status=? WHERE id=? AND status=\'broadcast\'',(status,row['id']))


def reconcile(engine,user,proposal_id,tx_hash,reason):
    """Operator asserts the hash association after inspecting Privy; verify its outcome."""
    if not isinstance(reason,str) or not 5<=len(reason)<=300:
        raise ValueError('Operator reconciliation evidence/reason required')
    if not isinstance(tx_hash,str) or not re.fullmatch('0x[0-9a-fA-F]{64}',tx_hash):
        raise ValueError('Valid Base Sepolia transaction hash required')
    with engine.db() as db:
        row=db.execute('SELECT * FROM proposals WHERE id=? AND user_id=?',(proposal_id,user)).fetchone()
        wallet=db.execute('SELECT * FROM wallets WHERE user_id=?',(user,)).fetchone()
        if not row or row['status'] not in ('submitting','submission_unknown','broadcast'):
            raise ValueError('Only an unresolved testnet submission can be reconciled')
        body=validated(row,wallet)
    outcome=confirmed(body,tx_hash)
    if outcome=='broadcast':raise ValueError('Mined receipt required for manual reconciliation')
    with engine.db() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT 1 FROM proposals WHERE lower(receipt)=? AND id!=?',(tx_hash.lower(),proposal_id)).fetchone():
            raise ValueError('Transaction hash already belongs to another proposal')
        current=db.execute('SELECT * FROM proposals WHERE id=? AND user_id=?',(proposal_id,user)).fetchone()
        if current['hash']!=row['hash'] or current['status'] not in ('submitting','submission_unknown','broadcast'):
            raise ValueError('Proposal changed during reconciliation')
        db.execute('UPDATE proposals SET status=?,receipt=? WHERE id=?',(outcome,tx_hash.lower(),proposal_id))
        db.execute('INSERT INTO events(user_id,proposal_id,action,at) VALUES(?,?,?,?)',
                   (user,proposal_id,'operator_receipt_association: '+reason,int(time.time())))
    return {'status':outcome,'transaction_hash':tx_hash.lower(),'fiat_paid':False}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--once',action='store_true')
    args=parser.parse_args()
    if not all(os.environ.get(k) for k in ('PRIVY_APP_ID','PRIVY_APP_SECRET','PRIVY_WALLET_OWNER_ID','PRIVY_AUTHORIZATION_PRIVATE_KEY','BAILEY_PAYMENT_DB')):
        raise SystemExit('Private worker credentials and database path required')
    engine=Engine(os.environ['BAILEY_PAYMENT_DB'])
    with engine.db() as db:
        # A process crash can happen after broadcast and before hash persistence.
        # Recovery never turns that ambiguity into a second submission.
        db.execute("UPDATE proposals SET status='submission_unknown' WHERE status='submitting'")
    while True:
        try:tick(engine)
        except Exception:print('Testnet worker check failed; no success asserted',flush=True)
        if args.once:break
        time.sleep(3)


if __name__=='__main__':main()
