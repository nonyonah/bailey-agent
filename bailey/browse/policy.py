"""URL and output rules for the read-only browser, kept import-light so tests run without a browser."""
import ipaddress
import re
from urllib.parse import urlsplit

TEXT_LIMIT = 6000
LINK_LIMIT = 60
TITLE_LIMIT = 200
BLOCKED_HOSTS = {'localhost', 'localhost.localdomain', 'metadata.google.internal', 'instance-data'}
BLOCKED_SUFFIXES = ('.localhost', '.internal', '.local')
_SCHEME_HINT = re.compile(r'^[a-zA-Z][a-zA-Z0-9+.-]*:')


class BrowseError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _split(raw):
    text = (raw or '').strip()
    if not text:
        raise BrowseError('invalid_url', 'a page URL is required')
    if len(text) > 2000:
        raise BrowseError('invalid_url', 'that URL is too long to open')
    if not _SCHEME_HINT.match(text):
        text = 'https://' + text
    parts = urlsplit(text)
    if parts.scheme not in ('http', 'https'):
        raise BrowseError('blocked_url', 'only http and https pages can be opened')
    host = (parts.hostname or '').strip('.').lower()
    if not host:
        raise BrowseError('invalid_url', 'that URL has no host')
    return parts, host


def check_url(raw):
    """Return the normalised URL, refusing schemes and addresses that reach into this machine."""
    parts, host = _split(raw)
    if host in BLOCKED_HOSTS or host.endswith(BLOCKED_SUFFIXES):
        raise BrowseError('blocked_url', 'that address is not reachable from the browser')
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is not None and not address.is_global:
        raise BrowseError('blocked_url', 'private and loopback addresses cannot be opened')
    if parts.port not in (None, 80, 443):
        raise BrowseError('blocked_url', 'only the standard web ports can be opened')
    return parts.geturl()


def same_public_destination(url):
    """Guard the final URL after redirects: a public link may land on a private host."""
    try:
        check_url(url)
    except BrowseError:
        return False
    return True


def truncate(value, limit):
    text = ' '.join(str(value or '').split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + '…'


def clean_text(value, limit=TEXT_LIMIT):
    text = str(value or '').replace('\r', '')
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + '…'


def clean_links(pairs, limit=LINK_LIMIT):
    seen, links = set(), []
    for label, href in pairs or []:
        url = str(href or '').strip()
        if not url or url in seen:
            continue
        if not _SCHEME_HINT.match(url) or url.split(':', 1)[0].lower() not in ('http', 'https'):
            continue
        seen.add(url)
        links.append({'title': truncate(label, 90) or url, 'url': url})
        if len(links) >= limit:
            break
    return links
