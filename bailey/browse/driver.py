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


_SECRET_HINT = ('password', 'passcode', 'pin', 'otp', 'one-time', 'cc-number', 'cc-csc', 'cc-exp',
                'cvc', 'cvv', 'card number', 'security code', 'postcode')
_RISK_HINT = ('pay', 'buy', 'order', 'checkout', 'confirm', 'delete', 'remove', 'send', 'post',
              'submit', 'subscribe', 'book', 'transfer', 'donate', 'unsubscribe', 'place order')

_PROBE_JS = """
(() => {
  const spec = %s;
  const secret = new RegExp(%s, 'i');
  const risky = new RegExp(%s, 'i');
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const pick = () => {
    let el = null;
    if (spec.selector) el = document.querySelector(spec.selector);
    if (!el && spec.text) {
      const want = spec.text.trim().toLowerCase();
      const nodes = Array.from(document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],summary,label'));
      el = nodes.find(e => visible(e) && ((e.innerText || e.value || '').trim().toLowerCase() === want))
        || nodes.find(e => visible(e) && (e.innerText || e.value || '').trim().toLowerCase().includes(want));
    }
    return el;
  };
  const el = pick();
  if (!el) return {found: false};
  el.scrollIntoView({block: 'center', inline: 'center'});
  const type = (el.getAttribute('type') || '').toLowerCase();
  const form = el.form || el.closest('form');
  const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.name || el.id || '').trim().slice(0, 90);
  const hint = [el.name, el.id, el.getAttribute('autocomplete'), type, label].join(' ').toLowerCase();
  const submits = type === 'submit' || (el.tagName === 'BUTTON' && !!form && (!type || type === 'submit'));
  return {found: true, label: label, kind: el.tagName.toLowerCase(), input_type: type,
          submits: submits, secret: type === 'password' || secret.test(hint) || (spec.forType && secret.test(hint)),
          risky: submits || risky.test(label), href: el.href || ''};
})()
"""

_ACT_JS = """
(() => {
  const spec = %s;
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  let el = null;
  if (spec.selector) el = document.querySelector(spec.selector);
  if (!el && spec.text) {
    const want = spec.text.trim().toLowerCase();
    const nodes = Array.from(document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],summary,label'));
    el = nodes.find(e => visible(e) && ((e.innerText || e.value || '').trim().toLowerCase() === want))
      || nodes.find(e => visible(e) && (e.innerText || e.value || '').trim().toLowerCase().includes(want));
  }
  if (!el) return {clicked: false};
  el.scrollIntoView({block: 'center', inline: 'center'});
  el.focus();
  el.click();
  return {clicked: true, label: (el.innerText || el.value || '').trim().slice(0, 90)};
})()
"""

_TYPE_JS = """
(() => {
  const spec = %s;
  const el = document.querySelector(spec.selector);
  if (!el) return {typed: false};
  el.scrollIntoView({block: 'center'});
  el.focus();
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value');
  if (setter && setter.set) setter.set.call(el, spec.value); else el.value = spec.value;
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  return {typed: true, label: (el.name || el.id || spec.selector).slice(0, 90),
          value_length: spec.value.length};
})()
"""

_SELECT_JS = """
(() => {
  const spec = %s;
  const el = document.querySelector(spec.selector);
  if (!el) return {selected: false};
  el.value = spec.value;
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  return {selected: true, label: (el.name || el.id || spec.selector).slice(0, 90)};
})()
"""


def _probe(selector=None, text=None, for_type=False):
    spec = json.dumps({'selector': selector, 'text': text, 'forType': for_type})
    return _PROBE_JS % (spec, json.dumps('|'.join(_SECRET_HINT)), json.dumps('|'.join(_RISK_HINT)))


def probe_target(selector=None, text=None):
    async def work(client, session_id):
        result = await _evaluate_async(client, session_id, _probe(selector, text)) or {'found': False}
        result['url'] = await _evaluate_async(client, session_id, 'location.href')
        return result
    return _run(work)


def act_click(selector=None, text=None):
    spec = json.dumps({'selector': selector, 'text': text})

    async def work(client, session_id):
        await _evaluate_async(client, session_id, _ACT_JS % spec)
        await _settle(client, session_id, SETTLE_MS)
        page = await _snapshot(client, session_id)
        return page
    return _run(work)


def act_type(selector, value, submit=False):
    spec = json.dumps({'selector': selector, 'value': value})

    async def work(client, session_id):
        typed = await _evaluate_async(client, session_id, _TYPE_JS % spec)
        if not (typed or {}).get('typed'):
            raise BrowseError('not_found', 'that field is not on the page')
        if submit:
            await client.send_raw('Input.dispatchKeyEvent', {'type': 'keyDown', 'key': 'Enter', 'code': 'Enter',
                                                             'windowsVirtualKeyCode': 13}, session_id=session_id)
            await client.send_raw('Input.dispatchKeyEvent', {'type': 'keyUp', 'key': 'Enter', 'code': 'Enter',
                                                             'windowsVirtualKeyCode': 13}, session_id=session_id)
            await _settle(client, session_id, SETTLE_MS)
        return {'typed': True, 'submitted': bool(submit), 'url': await _evaluate_async(client, session_id, 'location.href')}
    return _run(work)


def act_press(key):
    keymap = {'enter': ('Enter', 13), 'tab': ('Tab', 9), 'escape': ('Escape', 27), 'esc': ('Escape', 27),
              'arrowdown': ('ArrowDown', 40), 'arrowup': ('ArrowUp', 38), 'space': (' ', 32)}
    name = str(key or 'enter').strip().lower()
    if name not in keymap:
        raise BrowseError('invalid_input', 'that key is not supported')
    label, code = keymap[name]

    async def work(client, session_id):
        for kind in ('keyDown', 'keyUp'):
            await client.send_raw('Input.dispatchKeyEvent', {'type': kind, 'key': label, 'code': label,
                                                             'windowsVirtualKeyCode': code}, session_id=session_id)
        await _settle(client, session_id, 800)
        return {'pressed': label, 'url': await _evaluate_async(client, session_id, 'location.href')}
    return _run(work)


def act_select(selector, value):
    spec = json.dumps({'selector': selector, 'value': value})

    async def work(client, session_id):
        result = await _evaluate_async(client, session_id, _SELECT_JS % spec)
        if not (result or {}).get('selected'):
            raise BrowseError('not_found', 'that dropdown is not on the page')
        return result
    return _run(work)


def act_scroll(direction='down', amount=800):
    step = -abs(int(amount)) if str(direction).lower() == 'up' else abs(int(amount))

    async def work(client, session_id):
        await _evaluate_async(client, session_id, f'window.scrollBy(0, {int(step)})')
        await asyncio.sleep(0.4)
        return {'scrolled': step, 'url': await _evaluate_async(client, session_id, 'location.href'),
                'scroll_y': await _evaluate_async(client, session_id, 'Math.round(window.scrollY)')}
    return _run(work)


def act_back():
    async def work(client, session_id):
        await _evaluate_async(client, session_id, 'history.back()')
        await _settle(client, session_id, 2000)
        page = await _snapshot(client, session_id)
        return page
    return _run(work)


def list_tabs():
    async def work(client, session_id):
        result = await client.send_raw('Target.getTargets')
        tabs = [{'index': i, 'title': truncate(t.get('title'), TITLE_LIMIT), 'url': t.get('url')}
                for i, t in enumerate(t for t in result.get('targetInfos', []) if t.get('type') == 'page')]
        return {'tabs': tabs, 'current': await _evaluate_async(client, session_id, 'location.href')}
    return _run(work)


_LOGIN_JS = """
(() => {
  const spec = %s;
  const pw = document.querySelector('input[type=password]');
  const form = pw ? (pw.form || pw.closest('form')) : document.querySelector('form');
  const user = form ? form.querySelector('input[type=email],input[name*=user i],input[id*=user i],input[autocomplete*=email i],input[type=text]') : null;
  const submit = form ? form.querySelector('input[type=submit],button[type=submit],button') : null;
  const label = el => el ? (el.innerText || el.value || el.getAttribute('aria-label') || el.name || el.id || '').trim().slice(0, 60) : '';
  if (spec.action === 'probe') {
    return {found: !!pw, username: label(user), submit: label(submit), url: location.href,
            origin: location.origin, title: document.title};
  }
  if (spec.action === 'fill') {
    if (!pw) return {filled: false};
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (setter && setter.set) setter.set.call(pw, spec.secret); else pw.value = spec.secret;
    pw.dispatchEvent(new Event('input', {bubbles: true}));
    pw.dispatchEvent(new Event('change', {bubbles: true}));
    return {filled: true};
  }
  if (spec.action === 'submit') {
    if (!submit) return {submitted: false};
    submit.focus();
    submit.click();
    return {submitted: true, label: label(submit)};
  }
  return {};
})()
"""


def _login(action, secret=None):
    spec = json.dumps({'action': action, 'secret': secret})
    return _LOGIN_JS % spec


def storage_state():
    """Playwright storage state for the open page. The caller uploads it and must not return it to chat."""
    from .sessionlink import cookies_to_storage_state

    async def work(client, session_id):
        origin = await _evaluate_async(client, session_id, 'location.origin') or ''
        await client.send_raw('Network.enable', {}, session_id=session_id)
        raw = await client.send_raw('Network.getCookies', {}, session_id=session_id)
        local = await _evaluate_async(
            client, session_id,
            'Object.entries(localStorage).map(([name, value]) => ({name, value}))',
        ) or []
        return cookies_to_storage_state((raw or {}).get('cookies') or [], origin, local)

    return _run(work)


def login_probe():
    async def work(client, session_id):
        return await _evaluate_async(client, session_id, _login('probe')) or {'found': False}
    return _run(work)


def login_finish(secret):
    """Fill the password field this form is asking for, submit it, and report the page after."""
    if not secret:
        raise BrowseError('invalid_input', 'a password from the person is required')

    async def work(client, session_id):
        filled = await _evaluate_async(client, session_id, _login('fill', secret))
        if not (filled or {}).get('filled'):
            raise BrowseError('no_login_form', 'this page is no longer asking for a password')
        submitted = await _evaluate_async(client, session_id, _login('submit'))
        await _settle(client, session_id, SETTLE_MS)
        page = await _snapshot(client, session_id)
        still_asking = await _evaluate_async(client, session_id, "!!document.querySelector('input[type=password]')")
        wants_code = await _evaluate_async(client, session_id, f"!!document.querySelector({json.dumps(_OTP_SELECTOR)})")
        return {**page, 'submitted': bool((submitted or {}).get('submitted')),
                'needs_code': bool(wants_code), 'signed_in': not still_asking and not wants_code}
    return _run(work)


_OTP_SELECTOR = ('input[autocomplete="one-time-code"],input[name*=otp i],input[id*=otp i],'
                 'input[name*=code i],input[id*=code i],input[name*=verification i],'
                 'input[inputmode="numeric"][maxlength],input[type=tel][maxlength]')

_CODE_JS = """
(() => {
  const spec = %s;
  const el = document.querySelector(spec.selector);
  if (!el) return {found: false};
  if (spec.action === 'probe') {
    return {found: true, label: (el.name || el.id || el.getAttribute('aria-label') || 'code field').slice(0, 60),
            url: location.href, origin: location.origin, title: document.title};
  }
  el.scrollIntoView({block: 'center'});
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  if (setter && setter.set) setter.set.call(el, spec.value); else el.value = spec.value;
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  const form = el.form || el.closest('form');
  const submit = form ? form.querySelector('input[type=submit],button[type=submit],button') : null;
  if (submit) { submit.focus(); submit.click(); }
  return {found: true, submitted: !!submit};
})()
"""


def code_probe():
    spec = json.dumps({'selector': _OTP_SELECTOR, 'action': 'probe'})

    async def work(client, session_id):
        return await _evaluate_async(client, session_id, _CODE_JS % spec) or {'found': False}
    return _run(work)


def code_finish(secret):
    """Type the one-time code the person entered, submit the form, and report the page after."""
    if not secret:
        raise BrowseError('invalid_input', 'a code from the person is required')
    spec = json.dumps({'selector': _OTP_SELECTOR, 'action': 'fill', 'value': secret})

    async def work(client, session_id):
        result = await _evaluate_async(client, session_id, _CODE_JS % spec)
        if not (result or {}).get('found'):
            raise BrowseError('no_code_form', 'this page is no longer asking for a code')
        await _settle(client, session_id, SETTLE_MS)
        page = await _snapshot(client, session_id)
        still_asking = await _evaluate_async(client, session_id, f"!!document.querySelector({json.dumps(_OTP_SELECTOR)})")
        has_password = await _evaluate_async(client, session_id, "!!document.querySelector('input[type=password]')")
        return {**page, 'submitted': bool(result.get('submitted')),
                'signed_in': not still_asking and not has_password}
    return _run(work)
