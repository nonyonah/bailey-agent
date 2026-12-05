"""One-action confirmation for consequential page actions.

A click that submits a form or pays, and typing that then submits, need the owner's
word in chat. The tool hands out a short token for the exact action; nothing fires
without it, and a token dies after a few minutes or once used.
"""
import json
import os
import pathlib
import secrets
import time

TTL_SECONDS = 600


def _store_path():
    root = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')
    path = pathlib.Path(root) / 'browser'
    path.mkdir(parents=True, exist_ok=True)
    return path / 'pending.json'


def _load():
    path = _store_path()
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    now = time.time()
    return {token: item for token, item in data.items()
            if isinstance(item, dict) and item.get('expires_at', 0) > now}


def _save(items):
    path = _store_path()
    path.write_text(json.dumps(items))
    os.chmod(path, 0o600)


def request(action, target, page_url, label):
    """Mint a confirmation token for one consequential action."""
    items = _load()
    token = secrets.token_hex(3)
    items[token] = {'action': action, 'target': target, 'page_url': page_url, 'label': label,
                    'expires_at': time.time() + TTL_SECONDS}
    _save(items)
    return {'confirm': token, 'expires_in_seconds': TTL_SECONDS,
            'label': label, 'page_url': page_url}


def consume(token, action, target, page_url):
    """True when this token was issued for this exact action on this page."""
    items = _load()
    item = items.get(str(token or ''))
    if not item:
        return False
    if item.get('action') != action or item.get('target') != target or item.get('page_url') != page_url:
        return False
    items.pop(str(token), None)
    _save(items)
    return True
