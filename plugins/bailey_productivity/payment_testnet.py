"""Read-only Base Sepolia checks. No server-side transaction submission."""
import json
import re
from decimal import Decimal
from urllib.request import Request, build_opener, HTTPRedirectHandler

CHAIN_ID = 84532
USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
RPC = 'https://sepolia.base.org'


def address(value):
    if not isinstance(value,str) or not re.fullmatch(r'0x[0-9a-fA-F]{40}',value):
        raise ValueError('Invalid public wallet address')
    return value.lower()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None


def rpc(method, params):
    if method not in ('eth_chainId','eth_getBalance','eth_call','eth_getTransactionReceipt'):
        raise ValueError('RPC method not permitted')
    request = Request(RPC, data=json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params}).encode(),
                      headers={'Content-Type':'application/json','Accept':'application/json','User-Agent':'Bailey-Testnet/0.1'}, method='POST')
    with build_opener(NoRedirect()).open(request,timeout=15) as response:
        raw = response.read(1048577)
    if len(raw)>1048576:
        raise ValueError('RPC response too large')
    data=json.loads(raw)
    if not isinstance(data,dict) or data.get('id')!=1 or 'error' in data or 'result' not in data:
        raise ValueError('Testnet RPC unavailable')
    return data['result']


def balances(wallet):
    wallet=address(wallet)
    if int(rpc('eth_chainId',[]),16)!=CHAIN_ID:
        raise ValueError('Wrong RPC network')
    eth=rpc('eth_getBalance',[wallet,'latest'])
    usdc=rpc('eth_call',[{'to':USDC,'data':'0x70a08231'+wallet[2:].rjust(64,'0')},'latest'])
    return {'mode':'TESTNET','chain_id':CHAIN_ID,'address':wallet,
            'ownership_verified':False,'test_eth_wei':str(int(eth,16)),
            'test_usdc_units':str(int(usdc,16)), 'usdc_decimals':6,
            'test_usdc_amount':format(Decimal(int(usdc,16))/Decimal(1000000),'.6f'),
            'test_eth_amount':format(Decimal(int(eth,16))/Decimal(10**18),'.18f'),
            'note':'Public balance only; no Paycrest order or bank/card credit'}


def transaction(wallet):
    wallet=address(wallet)
    # 0.01 test USDC sent to the same wallet, never to a service custody address.
    return {'chainId':'0x14a34','from':wallet,'to':USDC,'value':'0x0',
            'data':'0xa9059cbb'+wallet[2:].rjust(64,'0')+hex(10000)[2:].rjust(64,'0')}


def receipt(tx_hash):
    if not isinstance(tx_hash,str) or not re.fullmatch(r'0x[0-9a-fA-F]{64}',tx_hash):
        raise ValueError('Invalid testnet transaction hash')
    if int(rpc('eth_chainId',[]),16)!=CHAIN_ID:
        raise ValueError('Wrong RPC network')
    result=rpc('eth_getTransactionReceipt',[tx_hash])
    if result is None:
        return {'mode':'TESTNET','status':'pending','hash':tx_hash,'fiat_paid':False}
    if result.get('transactionHash','').lower()!=tx_hash.lower():
        raise ValueError('Receipt mismatch')
    return {'mode':'TESTNET','status':'confirmed' if result.get('status')=='0x1' else 'reverted',
            'hash':tx_hash, 'explorer':'https://sepolia.basescan.org/tx/'+tx_hash,
            'note':'Network receipt only; not proof of a specific USDC payment or fiat payout', 'fiat_paid':False}
