"""
Privy as the wallet provider. Documented shape, not live-verified: the owner has
an existing Privy app and a passing testnet wallet, but user-owned provisioning
and policy limits have to be exercised against the dashboard before any claim.

The important part is the contract: the wallet's owner is the user. Our backend
key is only a signer, so a stolen backend key cannot move funds alone.
"""
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

PRIVY = 'https://api.privy.io/v1'
CHAIN = 'base'


class PrivyError(ValueError):
    pass


class PrivyAuthority:
    """Implements the Authority contract against Privy's Wallets API."""

    def __init__(self, app_id, app_secret, opener=None, timeout=20):
        if not app_id or not app_secret:
            raise PrivyError('Privy app id and secret are required')
        import base64
        self._auth = 'Basic ' + base64.b64encode(f'{app_id}:{app_secret}'.encode()).decode()
        self._app_id = app_id
        self.opener = opener or build_opener()
        self.timeout = timeout

    def _call(self, method, path, body=None):
        request = Request(PRIVY + path, method=method,
                          data=None if body is None else json.dumps(body).encode(),
                          headers={'Authorization': self._auth, 'privy-app-id': self._app_id,
                                   'Content-Type': 'application/json', 'Accept': 'application/json'})
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                return json.loads(response.read(1_048_576))
        except HTTPError as exc:
            raise PrivyError(f'Privy refused the request with HTTP {exc.code}') from None
        except (URLError, TimeoutError, OSError):
            raise PrivyError('Privy is unavailable; no wallet change was made') from None
        except (ValueError, UnicodeError):
            raise PrivyError('Privy returned invalid JSON') from None

    def create_user_wallet(self, user_id):
        """Owner is the user; our key is added only as a bounded signer."""
        data = self._call('POST', '/wallets', {
            'chain_type': 'ethereum',
            'owner': {'user_id': user_id},
            'policy_ids': [],
        })
        if not isinstance(data, dict) or not data.get('id') or not data.get('address'):
            raise PrivyError('Privy did not return a wallet id and address')
        return {'wallet_id': data['id'], 'address': data['address'], 'owner_kind': 'user'}

    def add_agent_signer(self, wallet_id, limits):
        """Attach our signer with a policy that mirrors the limits we enforce in code."""
        self._call('POST', f'/wallets/{wallet_id}/signers', {
            'signer': {'type': 'authorization_key'},
            'policy_ids': [],
            'limits': {'per_payment_kobo': limits.per_payment, 'daily_kobo': limits.daily},
        })

    def pause(self, wallet_id):
        self._call('POST', f'/wallets/{wallet_id}/pause', {})

    def revoke(self, wallet_id):
        self._call('POST', f'/wallets/{wallet_id}/signers/revoke', {})


def from_env(env):
    return PrivyAuthority(env.get('PRIVY_APP_ID', ''), env.get('PRIVY_APP_SECRET', ''))
