"""Price alerts the assistant owns: a threshold, a direction, and a check that runs on a timer."""
import json
import os
import pathlib
import time
import uuid

MAX_ALERTS = 20


def _path():
    root = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')
    directory = pathlib.Path(root) / 'crypto'
    directory.mkdir(parents=True, exist_ok=True)
    return directory / 'alerts.json'


def load():
    try:
        data = json.loads(_path().read_text())
    except (OSError, ValueError):
        return []
    return [item for item in data if isinstance(item, dict) and item.get('id')]


def save(alerts):
    path = _path()
    path.write_text(json.dumps(alerts[:MAX_ALERTS], indent=1))
    os.chmod(path, 0o600)


def add(coin_id, direction, threshold, currency='ngn', note=None):
    if direction not in ('above', 'below'):
        raise ValueError('direction must be above or below')
    try:
        amount = float(threshold)
    except (TypeError, ValueError):
        raise ValueError('threshold must be a number') from None
    if amount <= 0:
        raise ValueError('threshold must be above zero')
    alerts = load()
    if len(alerts) >= MAX_ALERTS:
        raise ValueError(f'at most {MAX_ALERTS} alerts at a time; cancel one first')
    alert = {
        'id': uuid.uuid4().hex[:8],
        'coin_id': str(coin_id).strip().lower(),
        'direction': direction,
        'threshold': amount,
        'currency': currency if currency in ('ngn', 'usd') else 'ngn',
        'note': (note or '')[:160],
        'created_at': int(time.time()),
        'last_fired': None,
    }
    alerts.append(alert)
    save(alerts)
    return alert


def remove(alert_id):
    alerts = load()
    kept = [item for item in alerts if item['id'] != str(alert_id)]
    save(kept)
    return len(kept) != len(alerts)


def fired(alerts, prices):
    """Which alerts the latest prices satisfy. Pure, so it is cheap to test."""
    out = []
    for alert in alerts:
        coin = (prices or {}).get(alert['coin_id']) or {}
        value = coin.get(alert['currency'])
        if value is None:
            continue
        value = float(value)
        if alert['direction'] == 'above' and value >= alert['threshold']:
            out.append({**alert, 'price': value})
        elif alert['direction'] == 'below' and value <= alert['threshold']:
            out.append({**alert, 'price': value})
    return out


def mark_fired(alert_id, when=None):
    alerts = load()
    for alert in alerts:
        if alert['id'] == alert_id:
            alert['last_fired'] = int(when or time.time())
    save(alerts)
