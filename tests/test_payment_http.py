import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import Request, build_opener, ProxyHandler
urlopen = build_opener(ProxyHandler({})).open
from urllib.error import HTTPError, URLError
from bailey.payment_service.engine import Engine


@unittest.skipUnless(importlib.util.find_spec('webauthn'),'Requires payment-service dependencies')
class ReviewHTTPTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        path=Path(self.tmp.name)/'service.db'; self.engine=Engine(path)
        self.invite=self.engine.invite('photon:test-owner')
        self.process=subprocess.Popen([sys.executable,'-m','bailey.payment_service.server','--db',str(path),'--origin','http://localhost:8766','serve','--port','8766'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        self.addCleanup(self.stop)
        for _ in range(60):
            try:
                with urlopen(Request('http://127.0.0.1:8766/health',headers={'Host':'localhost:8766'}),timeout=.2) as r:
                    self.assertFalse(json.load(r)['live_payments'])
                break
            except (URLError,TimeoutError):time.sleep(.05)
        else:
            if self.process.poll() is not None:
                self.fail('Review service failed: '+self.process.stderr.read().decode())
            self.fail('Review service did not respond to loopback requests')

    def stop(self):
        self.process.terminate()
        self.process.wait(timeout=5)
        self.process.stderr.close()

    def request(self,path,body=None,cookie=None,origin='http://localhost:8766'):
        headers={'Origin':origin,'Host':'localhost:8766'}
        if body is not None:headers['Content-Type']='application/json'
        if cookie:headers['Cookie']=cookie
        req=Request('http://127.0.0.1:8766'+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
        return urlopen(req,timeout=3)

    def login_cookie(self,token):
        with self.request('/api/redeem',{'invite':token}) as r:
            cookie=r.headers['Set-Cookie']
            self.assertIn('HttpOnly',cookie);self.assertIn('SameSite=Strict',cookie)
            return cookie.split(';')[0]

    def test_wallet_endpoint_is_scoped_to_cookie_identity(self):
        owner=self.invite['user_id']
        address='0x'+'ab'*20
        self.engine.bind_wallet(owner,{'provider':'privy','chainId':84532,'walletId':'wallet-one',
                                      'ownerId':'key-one','appId':'app','address':address})
        cookie=self.login_cookie(self.invite['invite'])
        with self.request('/api/wallet?user_id=somebody-else',cookie=cookie) as r:
            self.assertEqual(json.load(r)['address'],address)
        with self.assertRaises(HTTPError):self.request('/api/wallet')
        other=self.engine.invite('photon:another')
        other_cookie=self.login_cookie(other['invite'])
        with self.assertRaises(HTTPError):self.request('/api/wallet?user_id='+owner,cookie=other_cookie)

    def test_security_headers_origin_and_forged_approval(self):
        with self.request('/') as r:
            self.assertIn("frame-ancestors 'none'",r.headers['Content-Security-Policy'])
            self.assertEqual(r.headers['Cache-Control'],'no-store')
        cookie=self.login_cookie(self.invite['invite'])
        with self.assertRaises(HTTPError):self.request('/api/stop',{},cookie,origin='https://attacker.invalid')
        self.assertFalse(self.engine.summary(self.invite['user_id'])['paused'])
        with self.request('/api/passkey/options',{'kind':'register'},cookie) as r:options=json.load(r)
        with self.assertRaises(HTTPError):self.request('/api/passkey/verify',{'challenge_id':options['challenge_id'],'credential':{}},cookie)
        with self.engine.db() as db:self.assertEqual(db.execute('SELECT COUNT(*) FROM credentials').fetchone()[0],0)

    def test_foreign_proposal_not_returned_with_other_session(self):
        p=self.engine.prepare(self.invite['user_id'],'fund','1',request_key='one')
        other=self.engine.invite('photon:another-tester')
        cookie=self.login_cookie(other['invite'])
        with self.assertRaises(HTTPError):self.request('/api/proposal?id='+p['id'],cookie=cookie)
        with self.request('/api/me',cookie=cookie) as r:self.assertEqual(json.load(r)['proposals'],[])
