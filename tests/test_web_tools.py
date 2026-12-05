import unittest
from bailey.profile import reviewed_config
from bailey.runtime_check import ALLOWED


class WebToolPolicyTests(unittest.TestCase):
    def test_chat_channels_can_search_the_web(self):
        for channel in ('photon', 'slack', 'whatsapp_cloud'):
            self.assertIn('web', reviewed_config(2)['platform_toolsets'][channel])

    def test_web_tools_are_not_globally_disabled(self):
        disabled = reviewed_config(2)['agent']['disabled_toolsets']
        self.assertNotIn('web', disabled)
        self.assertNotIn('search', disabled)
        self.assertIn('terminal', disabled)

    def test_resolved_web_tools_are_permitted(self):
        self.assertIn('web_search', ALLOWED)
        self.assertIn('web_extract', ALLOWED)


if __name__ == '__main__':
    unittest.main()
