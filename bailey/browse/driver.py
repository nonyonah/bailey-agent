"""Read-only Chromium driver over CDP: open a page, read it, screenshot it. It cannot type or click."""
import asyncio
import base64
import json
import os
import pathlib
import shutil
import subprocess
import time
import urllib.request

from .policy import (TEXT_LIMIT, LINK_LIMIT, TITLE_LIMIT, BrowseError, check_url, clean_text,
                     clean_links, truncate)

CHROMIUM_CANDIDATES = ('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable')
PORT = int(os.environ.get('BAILEY_BROWSER_PORT', '9222'))
SETTLE_MS = int(os.environ.get('BAILEY_BROWSER_SETTLE_MS', '3500'))
NAV_TIMEOUT = 20.0

_TEXT_JS = "(() => { const b = document.body; return b ? b.innerText : (document.documentElement ? document.documentElement.innerText : ''); })()"
_SELECTOR_JS = "(() => { const n = document.querySelectorAll(%s); return Array.from(n).slice(0, 20).map(e => e.innerText || e.textContent || '').join('\\n'); })()"
_LINKS_JS = "(() => Array.from(document.querySelectorAll('a[href]')).slice(0, 400).map(a => [a.innerText || a.getAttribute('aria-label') || a.title || '', a.href]))()"


def _binary():
    for candidate in CHROMIUM_CANDIDATES:
        if pathlib.Path(candidate).exists():
            return candidate
    found = shutil.which('chromium') or shutil.which('chromium-browser')
    if not found:
        raise BrowseError('browser_missing', 'no Chromium is installed on this machine')
    return found


def _profile_dir():
    root = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')
    return str(pathlib.Path(root) / 'browser' / 'profile')


def _media_dir():
    root = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')
    path = pathlib.Path(root) / 'media' / 'browser'
    path.mkdir(parents=True, exist_ok=True)
    return path


def _version():
    with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/version', timeout=2) as response:
        return json.load(response)


def ensure_browser():
    """Return the browser websocket endpoint, starting a headless Chromium if it is not up yet."""
    try:
        return _version()['webSocketDebuggerUrl']
    except Exception:
        pass
    binary = _binary()
    profile = pathlib.Path(_profile_dir())
    profile.mkdir(parents=True, exist_ok=True)
    subprocess.Popen(
        [binary, '--headless=new', f'--remote-debugging-port={PORT}', f'--user-data-dir={profile}',
         '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage',
         '--disable-background-networking', '--window-size=1280,1600', 'about:blank'],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    for _ in range(80):
        time.sleep(0.25)
        try:
            return _version()['webSocketDebuggerUrl']
        except Exception:
            continue
    raise BrowseError('browser_unavailable', 'the browser did not start')


async def _with_session(work):
    from cdp_use.client import CDPClient
    endpoint = ensure_browser()
    async with CDPClient(endpoint) as client:
        targets = await client.send_raw('Target.getTargets')
        pages = [t for t in targets.get('targetInfos', []) if t.get('type') == 'page']
        target_id = pages[0]['targetId'] if pages else (await client.send_raw('Target.createTarget', {'url': 'about:blank'}))['targetId']
        session_id = (await client.send_raw('Target.attachToTarget', {'targetId': target_id, 'flatten': True}))['sessionId']
        await client.send_raw('Page.enable', session_id=session_id)
        return await work(client, session_id)


def _run(work):
    return asyncio.run(_with_session(work))


async def _settle(client, session_id, extra_ms=SETTLE_MS):
    deadline = time.time() + NAV_TIMEOUT
    while time.time() < deadline:
        state = await _evaluate_async(client, session_id, 'document.readyState')
        if state == 'complete':
            break
        await asyncio.sleep(0.2)
    await asyncio.sleep(max(extra_ms, 0) / 1000.0)


async def _evaluate_async(client, session_id, expression):
    result = await client.send_raw('Runtime.evaluate', {'expression': expression, 'returnByValue': True},
                                   session_id=session_id)
    return (result.get('result') or {}).get('value')


async def _snapshot(client, session_id):
    title = await _evaluate_async(client, session_id, 'document.title') or ''
    href = await _evaluate_async(client, session_id, 'location.href') or ''
    text = await _evaluate_async(client, session_id, _TEXT_JS) or ''
    pairs = await _evaluate_async(client, session_id, _LINKS_JS) or []
    data = (await client.send_raw('Page.captureScreenshot', {'format': 'png'}, session_id=session_id)).get('data')
    return {'title': truncate(title, TITLE_LIMIT), 'url': href, 'text': clean_text(text, TEXT_LIMIT),
            'links': clean_links(pairs, LINK_LIMIT), 'screenshot': _write_png(data)}


def _write_png(data):
    if not data:
        return None
    path = _media_dir() / f'{int(time.time() * 1000)}.png'
    path.write_bytes(base64.b64decode(data))
    return str(path)


def open_url(raw, settle_ms=SETTLE_MS):
    url = check_url(raw)

    async def work(client, session_id):
        await client.send_raw('Page.navigate', {'url': url}, session_id=session_id)
        await _settle(client, session_id, settle_ms)
        page = await _snapshot(client, session_id)
        final = page['url'] or url
        from .policy import same_public_destination
        if not same_public_destination(final):
            await client.send_raw('Page.navigate', {'url': 'about:blank'}, session_id=session_id)
            raise BrowseError('blocked_url', 'that page redirected somewhere the browser may not go')
        return page

    return _run(work)


def read_page(selector=None):
    async def work(client, session_id):
        title = await _evaluate_async(client, session_id, 'document.title') or ''
        href = await _evaluate_async(client, session_id, 'location.href') or ''
        if selector:
            expression = _SELECTOR_JS % json.dumps(str(selector)[:200])
            text = await _evaluate_async(client, session_id, expression) or ''
        else:
            text = await _evaluate_async(client, session_id, _TEXT_JS) or ''
        return {'title': truncate(title, TITLE_LIMIT), 'url': href, 'text': clean_text(text, TEXT_LIMIT),
                'selector': selector}

    return _run(work)


def list_links():
    async def work(client, session_id):
        pairs = await _evaluate_async(client, session_id, _LINKS_JS) or []
        return {'url': await _evaluate_async(client, session_id, 'location.href'),
                'title': truncate(await _evaluate_async(client, session_id, 'document.title'), TITLE_LIMIT),
                'links': clean_links(pairs, LINK_LIMIT)}

    return _run(work)


def screenshot():
    async def work(client, session_id):
        page = await _snapshot(client, session_id)
        return {'url': page['url'], 'title': page['title'], 'screenshot': page['screenshot']}

    return _run(work)


def state():
    async def work(client, session_id):
        return {'url': await _evaluate_async(client, session_id, 'location.href'),
                'title': truncate(await _evaluate_async(client, session_id, 'document.title'), TITLE_LIMIT)}

    return _run(work)
