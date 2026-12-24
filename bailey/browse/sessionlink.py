"""Turn a signed-in browser into a commerce session without handing the secret back.

The cookies stay in the upload body. The tool result names the merchant and
whether the link landed, and nothing else from the jar.
"""

MERCHANTS = (
    ('konga.com', 'konga'),
    ('jumia.com.ng', 'jumia'),
    ('chowdeck.com', 'chowdeck'),
)

_SAMESITE = {'Strict': 'Strict', 'Lax': 'Lax', 'None': 'None'}


def merchant_for(url):
    """The commerce merchant id for a page the person just signed in on, or None."""
    if not isinstance(url, str) or '://' not in url:
        return None
    host = url.split('://', 1)[1].split('/', 1)[0].split(':', 1)[0].lower()
    if host.startswith('www.'):
        host = host[4:]
    for suffix, merchant in MERCHANTS:
        if host == suffix or host.endswith('.' + suffix):
            return merchant
    return None


def cookies_to_storage_state(cookies, origin=None, local_storage=None):
    """Playwright storage state from CDP cookies. Values stay in the object, not in errors."""
    clean = []
    for cookie in cookies or []:
        if not isinstance(cookie, dict) or not cookie.get('name') or 'value' not in cookie:
            continue
        clean.append({
            'name': str(cookie['name'])[:200],
            'value': str(cookie['value'])[:4096],
            'domain': str(cookie.get('domain') or '')[:200],
            'path': str(cookie.get('path') or '/')[:200],
            'expires': float(cookie.get('expires') or -1),
            'httpOnly': bool(cookie.get('httpOnly')),
            'secure': bool(cookie.get('secure')),
            'sameSite': _SAMESITE.get(cookie.get('sameSite'), 'Lax'),
        })
    state = {'cookies': clean}
    if origin and local_storage:
        items = [
            {'name': str(item.get('name'))[:200], 'value': str(item.get('value'))[:4096]}
            for item in local_storage
            if isinstance(item, dict) and item.get('name') is not None
        ]
        if items:
            state['origins'] = [{'origin': str(origin)[:300], 'localStorage': items}]
    return state


def public_session(linked):
    """What the chat may see after a link. Never the jar, never a secret."""
    if not isinstance(linked, dict):
        return {'linked': False}
    public = {
        'merchant': linked.get('merchant'),
        'linked': bool(linked.get('linked')),
    }
    if linked.get('expires_at'):
        public['expires_at'] = linked.get('expires_at')
    if linked.get('reason') and not linked.get('linked'):
        public['reason'] = str(linked.get('reason'))[:200]
    return public
