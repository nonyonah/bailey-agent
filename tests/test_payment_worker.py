import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from bailey.payment_service.engine import Engine
from bailey.payment_service import worker, testnet


class WalletWorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.e=Engine(Path(self.tmp.name)/'db')
        self.user=self.e.invite('photon:one')['user_id']
        self.other=self.e.invite('photon:two')['user_id']
        self.record={'provider':'privy','chainId':84532,'walletId':'w1','ownerId':'key1','appId':'app1','address':'0x'+'ab'*20}
        self.e.bind_wallet(self.user,self.record)
        self.env=patch.dict(os.environ,{'PRIVY_APP_ID':'app1','PRIVY_WALLET_OWNER_ID':'key1'});self.env.start();self.addCleanup(self.env.stop)

    def approve(self,p,now=None):
        with self.e.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT hash FROM proposals WHERE id=?',(p['id'],)).fetchone()
            self.e.settle_verified(db,self.user,p['id'],row['hash'],now or int(time.time()))

    def proposal(self,key='one'):
        return self.e.prepare(self.user,'testnet_self_transfer',request_key=key)

    def test_distinct_wallets_aliases_and_no_reassignment(self):
        self.e.link_alias(self.user,'photon:alias')
        self.assertEqual(self.e.wallet(self.e.user_channel('photon:alias')),self.e.wallet(self.user))
        with self.assertRaises(ValueError):self.e.wallet(self.other)
        with self.assertRaises(ValueError):self.e.bind_wallet(self.other,self.record)
        different={**self.record,'walletId':'w2','address':'0x'+'cd'*20}
        self.e.bind_wallet(self.other,different)
        self.assertNotEqual(self.e.wallet(self.user)['address'],self.e.wallet(self.other)['address'])
        with self.assertRaises(ValueError):self.e.bind_wallet(self.user,different)

    def test_only_passkey_approved_jobs_claimed_once_no_sim_postings(self):
        p=self.proposal()
        self.assertIsNone(worker.claim(self.e))
        before=self.e.summary(self.user)['balances']
        self.approve(p)
        self.assertEqual(self.e.get(self.user,p['id'])['status'],'authorized')
        job=worker.claim(self.e)
        self.assertEqual(job['destination'],self.record['address'])
        self.assertEqual(job['debit_units'],10000)
        self.assertTrue(job['sponsor'])
        self.assertIsNone(worker.claim(self.e))
        self.assertEqual(before,self.e.summary(self.user)['balances'])
        with self.assertRaises(ValueError):self.approve(p)

    def test_pause_expiry_and_tampering_block_execution(self):
        p=self.proposal();self.approve(p);self.e.stop(self.user)
        self.assertIsNone(worker.claim(self.e))
        with self.e.db() as db:db.execute('UPDATE users SET paused=0 WHERE id=?',(self.user,))
        p=self.proposal('expire');self.approve(p)
        self.assertIsNone(worker.claim(self.e,now=int(time.time())+91))
        p=self.proposal('tamper');self.approve(p)
        with self.e.db() as db:db.execute('UPDATE proposals SET body=? WHERE id=?',('{}',p['id']))
        with self.assertRaises(ValueError):worker.claim(self.e)

    def test_unknown_submission_not_retried_or_reported_as_success(self):
        p=self.proposal();self.approve(p)
        calls=[]
        def fail(payload):calls.append(payload);raise TimeoutError()
        worker.tick(self.e,sender=fail);worker.tick(self.e,sender=fail)
        self.assertEqual(len(calls),1)
        self.assertEqual(self.e.get(self.user,p['id'])['status'],'submission_unknown')
        with self.assertRaises(ValueError):self.proposal('unsafe-retry')

    def test_manual_reconciliation_requires_evidence_matching_receipt_and_owner(self):
        p=self.proposal();self.approve(p)
        worker.tick(self.e,sender=lambda payload:(_ for _ in ()).throw(TimeoutError()))
        tx='0x'+'12'*32
        with patch.object(worker,'confirmed',return_value='confirmed'):
            with self.assertRaises(ValueError):worker.reconcile(self.e,self.other,p['id'],tx,'Reviewed Privy record')
            with self.assertRaises(ValueError):worker.reconcile(self.e,self.user,p['id'],tx,'')
            result=worker.reconcile(self.e,self.user,p['id'],tx,'Privy dashboard matches this proposal request ID')
        self.assertEqual(result['status'],'confirmed')
        self.assertFalse(result['fiat_paid'])
        self.assertEqual(self.e.get(self.user,p['id'])['receipt'],tx)

    def test_receipt_requires_matching_token_event(self):
        body=self.proposal()['terms'];tx='0x'+'12'*32
        receipt={'transactionHash':tx,'status':'0x1','blockNumber':'0x10','logs':[]}
        with patch.object(testnet,'rpc',side_effect=['0x14a34',receipt]):
            with self.assertRaises(ValueError):worker.confirmed(body,tx)
        receipt['logs']=[{'address':testnet.USDC,'topics':['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef']+['0x'+self.record['address'][2:].rjust(64,'0')]*2,'data':hex(10000)}]
        with patch.object(testnet,'rpc',side_effect=['0x14a34',receipt]):self.assertEqual(worker.confirmed(body,tx),'confirmed')
        with patch.object(testnet,'rpc',side_effect=['0x2105']):
            with self.assertRaises(ValueError):worker.confirmed(body,tx)

    def test_daily_limit(self):
        for i in range(10):self.approve(self.proposal(str(i)))
        with self.assertRaises(ValueError):self.approve(self.proposal('over'))

    def test_successful_submission_is_not_sent_twice(self):
        p=self.proposal();self.approve(p)
        tx='0x'+'12'*32;calls=[]
        def send(payload):calls.append(payload);return tx
        with patch.object(worker,'confirmed',return_value='confirmed'):
            worker.tick(self.e,sender=send);worker.tick(self.e,sender=send)
        self.assertEqual(len(calls),1)
        result=self.e.get(self.user,p['id'])
        self.assertEqual(result['status'],'confirmed')
        self.assertEqual(result['receipt'],tx)

    def test_concurrent_workers_cannot_claim_same_approval(self):
        from concurrent.futures import ThreadPoolExecutor
        self.approve(self.proposal())
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(lambda _:worker.claim(self.e),range(2)))
        self.assertEqual(sum(r is not None for r in results),1)

    def test_replacement_archives_binding_cancels_approvals_and_cannot_steal_wallet(self):
        p=self.proposal();self.approve(p)
        replacement={**self.record,'walletId':'new','address':'0x'+'cd'*20,'ownerId':'new-key'}
        self.e.replace_wallet(self.user,replacement,'Owner approved lost key replacement')
        self.assertEqual(self.e.wallet(self.user)['address'],replacement['address'])
        self.assertEqual(self.e.get(self.user,p['id'])['status'],'cancelled')
        self.assertIsNone(worker.claim(self.e))
        with self.e.db() as db:self.assertEqual(db.execute('SELECT COUNT(*) FROM wallet_history').fetchone()[0],1)
        self.e.replace_wallet(self.user,replacement,'Same request retried')
        p=self.proposal('new');self.approve(p)
        with self.e.db() as db:db.execute("UPDATE proposals SET status='submission_unknown' WHERE id=?",(p['id'],))
        with self.assertRaises(ValueError):self.e.replace_wallet(self.user,self.record,'Cannot replace uncertain submission')
