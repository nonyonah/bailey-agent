import json
import unittest

import mcp.server as server


class McpProtocolTests(unittest.TestCase):
    def test_initialize_announces_tools(self):
        response = server.handle_request({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {}})
        self.assertEqual(response['result']['protocolVersion'], server.PROTOCOL_VERSION)
        self.assertIn('tools', response['result']['capabilities'])

    def test_tools_list_describes_the_market_tool(self):
        response = server.handle_request({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'})
        tools = response['result']['tools']
        self.assertEqual([tool['name'] for tool in tools], ['bailey_crypto'])
        self.assertIn('action', tools[0]['inputSchema']['properties'])

    def test_call_returns_text_content(self):
        response = server.handle_request({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
                                          'params': {'name': 'bailey_crypto', 'arguments': {'action': 'nonsense'}}})
        self.assertTrue(response['result']['isError'])
        self.assertTrue(response['result']['content'][0]['text'])

    def test_unknown_tool_is_an_error_not_a_crash(self):
        response = server.handle_request({'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call',
                                          'params': {'name': 'nope', 'arguments': {}}})
        self.assertTrue(response['result']['isError'])

    def test_unknown_method_is_reported_with_the_jsonrpc_code(self):
        response = server.handle_request({'jsonrpc': '2.0', 'id': 5, 'method': 'resources/list'})
        self.assertEqual(response['error']['code'], -32601)

    def test_notifications_get_no_response(self):
        self.assertIsNone(server.handle_request({'jsonrpc': '2.0', 'method': 'notifications/initialized'}))


if __name__ == '__main__':
    unittest.main()
