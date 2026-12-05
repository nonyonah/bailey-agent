import importlib.util
import json
import sys
import unittest
from pathlib import Path

from bailey.browse.policy import BrowseError, check_url, clean_links, clean_text

spec = importlib.util.spec_from_file_location(
    'bailey_browse_test_plugin',
    Path(__file__).parents[1] / 'plugins/bailey_productivity/__init__.py',
    submodule_search_locations=[str(Path(__file__).parents[1] / 'plugins/bailey_productivity')])
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
browse = __import__('bailey_browse_test_plugin.browse', fromlist=['browse'])


class BrowseUrlPolicyTests(unittest.TestCase):
    def test_bare_host_gets_https(self):
        self.assertEqual(check_url('example.com/path'), 'https://example.com/path')

    def test_non_web_schemes_are_refused(self):
        for raw in ('file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com'):
            with self.assertRaises(BrowseError):
                check_url(raw)

    def test_private_and_loopback_targets_are_refused(self):
        for raw in ('http://localhost:8787/health', 'http://127.0.0.1:9222/json', 'http://10.0.0.5/',
                    'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://box.internal/'):
            with self.assertRaises(BrowseError):
                check_url(raw)

    def test_standard_ports_only(self):
        self.assertTrue(check_url('https://example.com:443/a').startswith('https://example.com:443/'))
        with self.assertRaises(BrowseError):
            check_url('http://example.com:8787/health')


class BrowseOutputTests(unittest.TestCase):
    def test_text_is_flattened_and_capped(self):
        text = clean_text('a\n\n\n\nb ' + 'x' * 100, limit=20)
        self.assertLessEqual(len(text), 20)

    def test_links_keep_web_urls_only(self):
        links = clean_links([['one', 'https://a.example/1'], ['one again', 'https://a.example/1'],
                             ['mail', 'mailto:owner@example.com'], ['two', 'https://b.example/2']])
        self.assertEqual([link['url'] for link in links], ['https://a.example/1', 'https://b.example/2'])

    def test_links_are_capped(self):
        links = clean_links([[str(i), f'https://a.example/{i}'] for i in range(200)])
        self.assertEqual(len(links), 60)


class BrowseToolTests(unittest.TestCase):
    def test_unknown_arguments_are_refused(self):
        result = json.loads(browse.handle({'action': 'open', 'url': 'https://example.com', 'password': 'x'}))
        self.assertFalse(result['success'])

    def test_unimplemented_actions_never_report_a_page_action(self):
        for action in ('click', 'type', 'submit', 'login'):
            result = json.loads(browse.handle({'action': action}))
            self.assertFalse(result['success'])
            self.assertNotIn('result', result)

    def test_open_without_a_url_fails_before_touching_a_browser(self):
        result = json.loads(browse.handle({'action': 'open'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_url')

    def test_private_address_is_refused(self):
        result = json.loads(browse.handle({'action': 'open', 'url': 'http://127.0.0.1:9222/json/version'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'blocked_url')


if __name__ == '__main__':
    unittest.main()
