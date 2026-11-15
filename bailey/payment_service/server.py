"""Small HTTPS-proxied invite-only test service, never a mainnet executor."""
import argparse
from collections import defaultdict, deque
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import time
from urllib.parse import urlsplit, parse_qs
from .engine import Engine
from .passkeys import Passkeys
from . import testnet

STATIC=Path(__file__).with_name('static')


def serve(engine,origin,host='127.0.0.1',port=8765):
    auth=Passkeys(engine,origin)
    secure=origin.startswith('https:')
    cookie_name='__Host-bailey' if secure else 'bailey-local'
    counters=defaultdict(deque)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass  # Invitation/session/credential material must never appear in access logs.

        def respond(self,data,status=200,cookie=None,content_type='application/json'):
            raw=data if isinstance(data,bytes) else json.dumps(data).encode()
            self.send_response(status)
            self.send_header('Content-Type',content_type)
            self.send_header('Content-Length',str(len(raw)))
            self.send_header('Cache-Control','no-store')
            self.send_header('X-Content-Type-Options','nosniff')
            self.send_header('Referrer-Policy','no-referrer')
            self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            if cookie:
                self.send_header('Set-Cookie',f'{cookie_name}={cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600'+('; Secure' if secure else ''))
            self.end_headers()
            self.wfile.write(raw)

        def session(self):
            cookies=SimpleCookie(self.headers.get('Cookie',''))
            token=cookies.get(cookie_name)
            if not token:
                raise ValueError('Open your invitation or log in with your passkey')
            return engine.user_session(token.value)

        def guard(self):
            if self.headers.get('X-Forwarded-Host', self.headers.get('Host'))!=urlsplit(origin).netloc:
                raise ValueError('Host mismatch')
            now=time.monotonic()
            # Bound memory; one shared proxy may carry several testers.
            if len(counters)>1024:
                counters.clear()
            queue=counters[self.client_address[0]]
            while queue and queue[0]<now-60:
                queue.popleft()
            if len(queue)>=120:
                raise ValueError('Too many requests; wait a minute')
            queue.append(now)

        def do_GET(self):
            try:
                self.guard()
                parsed=urlsplit(self.path)
                if parsed.path in ('/','/app.js','/style.css'):
                    name={'/':'index.html','/app.js':'app.js','/style.css':'style.css'}[parsed.path]
                    content_type={'/':'text/html; charset=utf-8','/app.js':'text/javascript','/style.css':'text/css'}[parsed.path]
                    return self.respond((STATIC/name).read_bytes(),content_type=content_type)
                if parsed.path=='/health':
                    return self.respond({'status':'ok','mode':'TESTNET_AND_SIMULATION','live_payments':False})
                user=self.session()
                if parsed.path=='/api/wallet':
                    return self.respond({**engine.wallet(user),'execution_ready':Path('/etc/bailey/testnet-worker-ready').is_file()})
                if parsed.path=='/api/wallet/balance':
                    return self.respond(testnet.balances(engine.wallet(user)['address']))
                if parsed.path=='/api/me':
                    with engine.db() as db:
                        enrolled=bool(db.execute('SELECT 1 FROM credentials WHERE user_id=?',(user,)).fetchone())
                    return self.respond({'user_id':user,'enrolled':enrolled,**engine.summary(user)})
                if parsed.path=='/api/proposal':
                    return self.respond(engine.get(user,parse_qs(parsed.query).get('id',[''])[0]))
                self.respond({'error':'Not found'},404)
            except ValueError as exc:
                self.respond({'error':str(exc)},400)
            except Exception:
                self.respond({'error':'Service unavailable; no payment executed'},503)

        def do_POST(self):
            try:
                self.guard()
                if self.headers.get('Origin')!=origin or self.headers.get('Content-Type')!='application/json':
                    raise ValueError('Same-origin JSON request required')
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=32768:
                    raise ValueError('Invalid request size')
                data=json.loads(self.rfile.read(size))
                if not isinstance(data,dict):
                    raise ValueError('JSON object required')
                if self.path=='/api/redeem':
                    return self.respond({'redeemed':True},cookie=engine.redeem(data['invite']))
                if self.path=='/api/login/options':
                    return self.respond(auth.options(data['user_id'],'login'))
                if self.path=='/api/login/verify':
                    result=auth.verify(data['user_id'],data['challenge_id'],data['credential'],expected_kind=('login',))
                    if result['kind']!='login':
                        raise ValueError('Wrong ceremony')
                    session=result.pop('session')
                    return self.respond(result,cookie=session)
                user=self.session()
                if self.path=='/api/passkey/options':
                    if data.get('kind') not in ('register','approve'):
                        raise ValueError('Unsupported ceremony')
                    return self.respond(auth.options(user,data['kind'],data.get('proposal_id')))
                if self.path=='/api/passkey/verify':
                    result=auth.verify(user,data['challenge_id'],data['credential'],expected_kind=('register','approve'))
                    session=result.pop('session')
                    return self.respond(result,cookie=session)
                if self.path=='/api/stop':
                    return self.respond(engine.stop(user))
                if self.path=='/api/testnet/balance':
                    return self.respond(testnet.balances(data['address']))
                if self.path=='/api/testnet/transaction':
                    return self.respond(testnet.transaction(data['address']))
                if self.path=='/api/testnet/receipt':
                    return self.respond(testnet.receipt(data['hash']))
                self.respond({'error':'Not found'},404)
            except (ValueError,KeyError,TypeError) as exc:
                self.respond({'error':str(exc)},400)
            except Exception:
                self.respond({'error':'Verification or provider request failed; no fiat payment executed'},400)
    HTTPServer((host,port),Handler).serve_forever()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db',default=os.environ.get('BAILEY_PAYMENT_DB','local/payments/testers.db'))
    parser.add_argument('--origin',default=os.environ.get('BAILEY_PAYMENT_ORIGIN','http://localhost:8765'))
    sub=parser.add_subparsers(dest='action',required=True)
    web=sub.add_parser('serve'); web.add_argument('--host',default='127.0.0.1'); web.add_argument('--port',type=int,default=8765)
    invitation=sub.add_parser('invite'); invitation.add_argument('identity',help='photon:<verified owner/tester identity>')
    args=parser.parse_args()
    engine=Engine(args.db)
    if args.action=='invite':
        result=engine.invite(args.identity)
        print(json.dumps({'user_id':result['user_id'],'enrollment_url':args.origin+'/#invite='+result['invite'],'expires':result['expires']}))
    else:
        serve(engine,args.origin,args.host,args.port)


if __name__=='__main__':
    main()
