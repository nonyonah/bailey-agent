import unittest

from bailey.browse.sessionlink import cookies_to_storage_state, merchant_for, public_session


class SessionLinkTest(unittest.TestCase):
    def test_konga_login_page_maps_to_konga(self):
        self.assertEqual(merchant_for('https://www.konga.com/account/login'), 'konga')
        self.assertEqual(merchant_for('https://www.jumia.com.ng/customer/account/'), 'jumia')
        self.assertIsNone(merchant_for('https://example.com/account/login'))

    def test_cookies_become_playwright_state_without_inventing_fields(self):
        state = cookies_to_storage_state(
            [{'name': 'session', 'value': 'secret-cookie', 'domain': '.konga.com', 'path': '/', 'secure': True, 'httpOnly': True, 'sameSite': 'Lax'}],
            origin='https://www.konga.com',
            local_storage=[{'name': 'cart', 'value': '1'}],
        )
        self.assertEqual(state['cookies'][0]['name'], 'session')
        self.assertEqual(state['cookies'][0]['sameSite'], 'Lax')
        self.assertEqual(state['origins'][0]['origin'], 'https://www.konga.com')
        self.assertEqual(cookies_to_storage_state([{'value': 'no-name'}])['cookies'], [])

    def test_the_chat_result_never_carries_the_jar_or_a_secret(self):
        public = public_session({
            'merchant': 'konga',
            'linked': True,
            'expires_at': '2026-12-24T12:00:00Z',
            'cookies': [{'name': 'session', 'value': 'secret-cookie'}],
            'password': 'nope',
        })
        self.assertEqual(public, {
            'merchant': 'konga',
            'linked': True,
            'expires_at': '2026-12-24T12:00:00Z',
        })
        self.assertNotIn('password', public)
        self.assertNotIn('cookies', public)


if __name__ == '__main__':
    unittest.main()
