"""Solana wallet valuation: read token balances over public RPC, price them with CoinGecko."""
import http.client
import json
import os
import re
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

from .client import CryptoError

DEFAULT_RPC = 'https://api.mainnet-beta.solana.com'
# The SPL Token program's public address, not a credential.
TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'  # ggignore
WRAPPED_SOL = 'So11111111111111111111111111111111111111112'
_ADDRESS = re.compile(r'^[1-9A-HJ-NP-Za-km-z]{32,44}$')


def check_address(address):
    text = str(address or '').strip()
    if not _ADDRESS.match(text):
        raise CryptoError('invalid_input', 'that is not a Solana address')
    return text


def _rpc_url():
    return os.environ.get('SOLANA_RPC_URL', '').strip() or DEFAULT_RPC


def _call(opener, method, params, attempts=2):
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}).encode()
    last = None
    for attempt in range(attempts):
        request = Request(_rpc_url(), data=body, method='POST',
                          headers={'Content-Type': 'application/json', 'User-Agent': 'Bailey-crypto/0.1'})
        try:
            with opener.open(request, timeout=25) as response:
                raw = response.read(8_388_609)
            payload = json.loads(raw)
            if payload.get('error'):
                raise CryptoError('upstream', 'the Solana RPC refused that request')
            return payload.get('result') or {}
        except HTTPError as exc:
            raise CryptoError('upstream', f'the Solana RPC returned HTTP {exc.code}') from None
        except (URLError, TimeoutError, OSError) as exc:
            last = exc
        except (http.client.HTTPException, ValueError) as exc:
            last = exc
        if attempt + 1 < attempts:
            time.sleep(1.5)
    raise CryptoError('unavailable', 'the Solana RPC dropped that request; a dedicated node helps on busy wallets') from last


def balances(address, opener=None):
    """Native SOL plus every SPL token the address holds, with amounts as decimal text."""
    owner = check_address(address)
    opener = opener or build_opener()
    out = []
    lamports = _call(opener, 'getBalance', [owner])
    if isinstance(lamports, dict) and lamports.get('value'):
        out.append({'mint': WRAPPED_SOL, 'native': True, 'amount': int(lamports['value']) / 1_000_000_000})
    tokens = _call(opener, 'getTokenAccountsByOwner', [owner, {'programId': TOKEN_PROGRAM}, {'encoding': 'jsonParsed'}])
    for entry in (tokens.get('value') or []):
        try:
            info = entry['account']['data']['parsed']['info']
            amount = (info.get('tokenAmount') or {})
            decimals = int(amount.get('decimals') or 0)
            raw = int(amount.get('amount') or 0)
        except (KeyError, TypeError, ValueError):
            continue
        if raw <= 0:
            continue
        out.append({'mint': info.get('mint'), 'native': False, 'amount': raw / (10 ** decimals)})
    return out
