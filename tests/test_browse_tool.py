import importlib.util
import json
import sys
import unittest
from unittest.mock import patch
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

    def test_unknown_actions_never_report_a_page_action(self):
        for action in ('submit', 'login', 'eval', 'javascript'):
            result = json.loads(browse.handle({'action': action}))
            self.assertFalse(result['success'])
            self.assertNotIn('result', result)

    def test_click_needs_a_target(self):
        result = json.loads(browse.handle({'action': 'click'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_input')

    def test_type_never_takes_a_secret(self):
        with patch.object(browse, 'SCHEMA', browse.SCHEMA):
            with patch('bailey.browse.driver.probe_target',
                       return_value={'found': True, 'secret': True, 'label': 'Password', 'url': 'https://a.example/'}):
                result = json.loads(browse.handle({'action': 'type', 'selector': '#pw', 'value': 'hunter2'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'secret_field')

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


class BrowseConfirmationTests(unittest.TestCase):
    def setUp(self):
        import os, tempfile
        self.home = tempfile.mkdtemp()
        os.environ['HERMES_HOME'] = self.home

    def tearDown(self):
        import os
        os.environ.pop('HERMES_HOME', None)

    def test_token_only_fires_the_exact_action(self):
        from bailey.browse import confirm
        token = confirm.request('click', '{"selector":"#pay","text":""}', 'https://a.example/cart', 'Pay now')
        self.assertFalse(confirm.consume(token['confirm'], 'click', '{"selector":"#pay","text":""}', 'https://b.example/'))
        self.assertFalse(confirm.consume(token['confirm'], 'type', '{"selector":"#pay","text":""}', 'https://a.example/cart'))
        self.assertTrue(confirm.consume(token['confirm'], 'click', '{"selector":"#pay","text":""}', 'https://a.example/cart'))

    def test_token_is_single_use(self):
        from bailey.browse import confirm
        token = confirm.request('click', 't', 'https://a.example/', 'Buy')
        self.assertTrue(confirm.consume(token['confirm'], 'click', 't', 'https://a.example/'))
        self.assertFalse(confirm.consume(token['confirm'], 'click', 't', 'https://a.example/'))

    def test_expired_tokens_are_dropped(self):
        import time
        from bailey.browse import confirm
        token = confirm.request('click', 't', 'https://a.example/', 'Buy')
        items = confirm._load()
        items[token['confirm']]['expires_at'] = time.time() - 1
        confirm._save(items)
        self.assertFalse(confirm.consume(token['confirm'], 'click', 't', 'https://a.example/'))


class BrowseSigninTests(unittest.TestCase):
    def test_signin_needs_a_password_form(self):
        with patch('bailey.browse.driver.login_probe', return_value={'found': False}), \
             patch('bailey.browse.driver.code_probe', return_value={'found': False}):
            result = json.loads(browse.handle({'action': 'signin'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'no_login_form')

    def test_signin_finish_needs_the_token(self):
        result = json.loads(browse.handle({'action': 'signin_finish'}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'invalid_input')

    def test_unclaimed_password_is_not_reported_as_a_login(self):
        from bailey.commerce.client import CommerceError
        with patch.object(browse, '_client') as client:
            client.return_value.signin_claim.side_effect = CommerceError('not_found', 'gone')
            result = json.loads(browse.handle({'action': 'signin_finish', 'token': 'a' * 32}))
        self.assertFalse(result['success'])
        self.assertEqual(result['code'], 'password_not_arrived')


class BrowseCodeStepTests(unittest.TestCase):
    def test_a_code_page_gets_a_code_link(self):
        with patch('bailey.browse.driver.login_probe', return_value={'found': False}), \
             patch('bailey.browse.driver.code_probe', return_value={'found': True, 'origin': 'https://a.example',
                                                                   'title': 'Verify', 'url': 'https://a.example/verify'}), \
             patch.object(browse, '_client') as client:
            client.return_value.signin_handoff.return_value = {'url': 'https://r.example/signin/x', 'token': 'b' * 32}
            result = json.loads(browse.handle({'action': 'signin'}))
        self.assertTrue(result['success'])
        self.assertEqual(result['result']['kind'], 'code')
        client.return_value.signin_handoff.assert_called_once_with('https://a.example', 'Verify', kind='code')

    def test_finishing_a_password_step_reports_a_following_code_step(self):
        with patch('bailey.browse.driver.login_finish', return_value={'signed_in': False, 'url': 'https://a.example/verify',
                                                                      'title': 'Verify', 'text': 'Enter code'}), \
             patch('bailey.browse.driver.code_probe', return_value={'found': True}), \
             patch('bailey.browse.driver.login_probe', return_value={'found': False}), \
             patch.object(browse, '_client') as client:
            client.return_value.signin_claim.return_value = {'password': 'pw', 'kind': 'password', 'origin': 'https://a.example'}
            result = json.loads(browse.handle({'action': 'signin_finish', 'token': 'c' * 32}))
        self.assertTrue(result['result']['needs_code'])
        self.assertFalse(result['result']['signed_in'])

    def test_a_claimed_code_is_typed_into_the_code_field(self):
        with patch('bailey.browse.driver.code_finish', return_value={'signed_in': True, 'url': 'https://a.example/home',
                                                                     'title': 'Home', 'text': 'Welcome'}) as code_finish, \
             patch.object(browse, '_client') as client:
            client.return_value.signin_claim.return_value = {'password': '123456', 'kind': 'code', 'origin': 'https://a.example'}
            result = json.loads(browse.handle({'action': 'signin_finish', 'token': 'd' * 32}))
        code_finish.assert_called_once_with('123456')
        self.assertTrue(result['result']['signed_in'])
        self.assertFalse(result['result']['needs_code'])
