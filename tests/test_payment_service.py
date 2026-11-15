import tempfile
import time
from pathlib import Path
import unittest
from bailey.payment_service.engine import Engine


class PaymentServiceTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.engine=Engine(Path(self.tmp.name)/'service.db')
        self.user=self.engine.invite('photon:+2348000000000')['user_id']

    def settle(self,user,p):
        with self.engine.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT hash FROM proposals WHERE id=?',(p['id'],)).fetchone()
            self.engine.settle_verified(db,user,p['id'],row['hash'],int(time.time()))

    def test_invite_single_use_and_sessions(self):
        invite=self.engine.invite('photon:+2348000000001')
        token=self.engine.redeem(invite['invite'])
        self.assertEqual(self.engine.user_session(token),invite['user_id'])
        with self.assertRaises(ValueError):self.engine.redeem(invite['invite'])

    def test_funding_purchase_accounting_and_no_card_balance(self):
        p=self.engine.prepare(self.user,'fund','10',request_key='fund-1')
        self.settle(self.user,p)
        buy=self.engine.prepare(self.user,'purchase',item='demo-notebook',request_key='buy-1')
        self.settle(self.user,buy)
        balances={(r['asset'],r['account']):r['units'] for r in self.engine.summary(self.user)['balances']}
        self.assertEqual(balances[('SIM_USDC','wallet')],89900000)
        self.assertEqual(balances[('SIM_NGN','bank')],1200000)
        formatted={r['asset']:r['display_balance'] for r in self.engine.summary(self.user)['balances']}
        self.assertEqual(formatted['SIM_NGN'],'12000.00 SIM_NGN')
        self.assertEqual(formatted['SIM_USDC'],'89.900000 SIM_USDC')
        with self.engine.db() as db:
            self.assertEqual(db.execute('SELECT SUM(units) FROM postings').fetchone()[0],0)
            for row in db.execute('SELECT event,asset,SUM(units) AS total FROM postings GROUP BY event,asset'):
                self.assertEqual(row['total'],0)

    def test_cross_user_access_replay_and_request_key_binding(self):
        other=self.engine.invite('photon:+2348000000001')['user_id']
        p=self.engine.prepare(self.user,'fund','10',request_key='one')
        again=self.engine.prepare(self.user,'fund','10',request_key='one')
        self.assertEqual(p['id'],again['id'])
        with self.assertRaises(ValueError): self.engine.prepare(self.user,'fund','11',request_key='one')
        with self.assertRaises(ValueError): self.engine.get(other,p['id'])
        with self.assertRaises(ValueError): self.settle(other,p)
        self.settle(self.user,p)
        with self.assertRaises(ValueError): self.settle(self.user,p)

    def test_concurrent_settlement_cannot_overspend(self):
        from concurrent.futures import ThreadPoolExecutor
        proposals=[self.engine.prepare(self.user,'fund','40',request_key='concurrent-'+str(i)) for i in range(3)]
        def attempt(p):
            try:
                self.settle(self.user,p)
                return True
            except ValueError:
                return False
        with ThreadPoolExecutor(max_workers=3) as pool:
            results=list(pool.map(attempt,proposals))
        self.assertEqual(sum(results),2)
        balances={(r['asset'],r['account']):r['units'] for r in self.engine.summary(self.user)['balances']}
        self.assertEqual(balances[('SIM_USDC','wallet')],19800000)

    def test_insufficient_budget_tampering_expiry_and_kill_switch(self):
        buy=self.engine.prepare(self.user,'purchase',item='demo-notebook',request_key='buy')
        with self.assertRaises(ValueError): self.settle(self.user,buy)
        p=self.engine.prepare(self.user,'fund','100',request_key='over')
        with self.assertRaises(ValueError): self.settle(self.user,p)
        p=self.engine.prepare(self.user,'fund','1',request_key='expired',now=1)
        with self.assertRaises(ValueError): self.settle(self.user,p)
        p=self.engine.prepare(self.user,'fund','1',request_key='tamper')
        with self.engine.db() as db: db.execute('UPDATE proposals SET body=? WHERE id=?',('{}',p['id']))
        with self.assertRaises(ValueError): self.settle(self.user,p)
        self.engine.stop(self.user)
        with self.assertRaises(ValueError): self.engine.prepare(self.user,'fund','1',request_key='stopped')


try:
    import cbor2
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives import hashes
    from webauthn.helpers import bytes_to_base64url as b64
    from bailey.payment_service.passkeys import Passkeys
    CRYPTO=True
except ImportError:
    CRYPTO=False


@unittest.skipUnless(CRYPTO,'Passkey suite requires payment-service requirements')
class PasskeyTests(unittest.TestCase):
    def setUp(self):
        PaymentServiceTests.setUp(self)
        self.auth=Passkeys(self.engine,'http://localhost:8765')
        self.key=ec.generate_private_key(ec.SECP256R1())
        public=self.key.public_key().public_numbers()
        self.cose=cbor2.dumps({1:2,3:-7,-1:1,-2:public.x.to_bytes(32,'big'),-3:public.y.to_bytes(32,'big')})
        self.cid=b64(b'test-credential')
        with self.engine.db() as db:db.execute('INSERT INTO credentials VALUES(?,?,?,?)',(self.cid,self.user,self.cose,0))

    def credential(self,options,origin='http://localhost:8765',uv=True):
        import hashlib,json
        client=json.dumps({'type':'webauthn.get','challenge':options['options']['challenge'],'origin':origin}).encode()
        auth=hashlib.sha256(b'localhost').digest()+bytes([5 if uv else 1])+(1).to_bytes(4,'big')
        signature=self.key.sign(auth+hashlib.sha256(client).digest(),ec.ECDSA(hashes.SHA256()))
        return {'id':self.cid,'rawId':self.cid,'type':'public-key','response':{'clientDataJSON':b64(client),'authenticatorData':b64(auth),'signature':b64(signature)}}

    def test_real_signature_approves_once_and_returns_receipt(self):
        p=self.engine.prepare(self.user,'fund','1',request_key='signed')
        options=self.auth.options(self.user,'approve',p['id'])
        result=self.auth.verify(self.user,options['challenge_id'],self.credential(options))
        self.assertTrue(result['verified'])
        self.assertEqual(self.engine.get(self.user,p['id'])['status'],'settled')
        with self.assertRaises(ValueError):self.auth.verify(self.user,options['challenge_id'],self.credential(options))

    def test_real_passkey_authorizes_testnet_without_simulated_settlement(self):
        self.engine.bind_wallet(self.user,{'provider':'privy','chainId':84532,'walletId':'wallet1',
                                          'ownerId':'key1','appId':'app1','address':'0x'+'ab'*20})
        before=self.engine.summary(self.user)['balances']
        p=self.engine.prepare(self.user,'testnet_self_transfer',request_key='signed-chain')
        options=self.auth.options(self.user,'approve',p['id'])
        result=self.auth.verify(self.user,options['challenge_id'],self.credential(options),expected_kind=('approve',))
        self.assertTrue(result['verified'])
        p=self.engine.get(self.user,p['id'])
        self.assertEqual(p['status'],'authorized')
        self.assertIsNone(p['receipt'])
        self.assertEqual(before,self.engine.summary(self.user)['balances'])

    def test_wrong_origin_user_verification_and_signature_fail_without_debit(self):
        p=self.engine.prepare(self.user,'fund','1',request_key='signed')
        for origin,uv in [('https://attacker.invalid',True),('http://localhost:8765',False)]:
            options=self.auth.options(self.user,'approve',p['id'])
            with self.assertRaises(Exception):self.auth.verify(self.user,options['challenge_id'],self.credential(options,origin,uv))
        options=self.auth.options(self.user,'approve',p['id'])
        credential=self.credential(options);credential['response']['signature']=b64(b'fake')
        with self.assertRaises(Exception):self.auth.verify(self.user,options['challenge_id'],credential)
        self.assertEqual(self.engine.get(self.user,p['id'])['status'],'proposed')


    def test_actual_registration_ceremony_and_bad_attestation(self):
        import hashlib,json
        user=self.engine.invite('photon:+2348000000002')['user_id']
        options=self.auth.options(user,'register')
        cid=b'new-credential'
        authdata=hashlib.sha256(b'localhost').digest()+bytes([0x45])+bytes(4)+bytes(16)+len(cid).to_bytes(2,'big')+cid+self.cose
        client=json.dumps({'type':'webauthn.create','challenge':options['options']['challenge'],'origin':'http://localhost:8765'}).encode()
        credential={'id':b64(cid),'rawId':b64(cid),'type':'public-key','response':{'clientDataJSON':b64(client),'attestationObject':b64(cbor2.dumps({'fmt':'none','attStmt':{},'authData':authdata}))}}
        result=self.auth.verify(user,options['challenge_id'],credential)
        self.assertTrue(result['verified'])
        with self.assertRaises(ValueError):self.auth.options(user,'register')

    def test_alias_uses_same_tester_and_rejects_cross_account_reassignment(self):
        other=self.engine.invite('photon:+2348000000003')['user_id']
        self.engine.link_alias(self.user,'photon:owner@example.com')
        self.assertEqual(self.engine.user_channel('photon:owner@example.com'),self.user)
        with self.assertRaises(ValueError):self.engine.link_alias(other,'photon:owner@example.com')


class OperatorRecoveryTests(unittest.TestCase):
    setUp=PaymentServiceTests.setUp

    def test_resume_requires_enrollment_and_clean_accounting(self):
        from bailey.payment_service.admin import audit,resume
        self.engine.stop(self.user)
        with self.assertRaises(ValueError):resume(self.engine,self.user,'Reviewed pause')
        with self.engine.db() as db:db.execute('INSERT INTO credentials VALUES(?,?,?,?)',('fixture',self.user,b'fixture',0))
        self.assertTrue(audit(self.engine,self.user)['ok'])
        self.assertTrue(resume(self.engine,self.user,'Reviewed pause')['resumed'])
        with self.engine.db() as db:db.execute("UPDATE postings SET units=units+1 WHERE user_id=? AND account='wallet'",(self.user,))
        self.assertFalse(audit(self.engine,self.user)['ok'])
        with self.assertRaises(ValueError):resume(self.engine,self.user,'Reviewed accounting error')
