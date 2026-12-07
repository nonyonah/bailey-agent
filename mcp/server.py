"""A dependency-free MCP server: JSON-RPC over stdio, exposing market data to any agent.

Run it with `python -m mcp.server`. It speaks the Model Context Protocol well enough
for Claude Desktop, Cursor, or any client that lists tools and calls them.
"""
import json
import os
import sys
import traceback

PROTOCOL_VERSION = '2024-11-05'
SERVER_NAME = 'bailey-market-data'
SERVER_VERSION = '0.1.0'


def _tools():
    from plugins.bailey_productivity.crypto import SCHEMA
    schema = json.loads(json.dumps(SCHEMA))
    return [{
        'name': schema['name'],
        'description': schema['description'],
        'inputSchema': schema['parameters'],
    }]


def _call(params):
    from plugins.bailey_productivity.crypto import handle
    name = params.get('name')
    if name != 'bailey_crypto':
        return {'content': [{'type': 'text', 'text': json.dumps({'error': f'unknown tool {name}'})}], 'isError': True}
    arguments = params.get('arguments') or {}
    raw = handle(arguments)
    payload = json.loads(raw)
    text = payload.get('result', {}).get('summary') if payload.get('success') else payload.get('error')
    body = json.dumps(payload, ensure_ascii=False)
    return {'content': [{'type': 'text', 'text': body if text is None else f"{text}\n\n{body}"}],
            'isError': not payload.get('success', False)}


def handle_request(request):
    method = request.get('method')
    request_id = request.get('id')
    if method == 'initialize':
        return {'jsonrpc': '2.0', 'id': request_id, 'result': {
            'protocolVersion': PROTOCOL_VERSION,
            'capabilities': {'tools': {'listChanged': False}},
            'serverInfo': {'name': SERVER_NAME, 'version': SERVER_VERSION},
        }}
    if method in ('notifications/initialized', 'initialized'):
        return None
    if method == 'tools/list':
        return {'jsonrpc': '2.0', 'id': request_id, 'result': {'tools': _tools()}}
    if method == 'tools/call':
        try:
            return {'jsonrpc': '2.0', 'id': request_id, 'result': _call(request.get('params') or {})}
        except Exception as exc:  # never let a tool failure kill the session
            traceback.print_exc(file=sys.stderr)
            return {'jsonrpc': '2.0', 'id': request_id,
                    'result': {'content': [{'type': 'text', 'text': str(exc)}], 'isError': True}}
    if method == 'ping':
        return {'jsonrpc': '2.0', 'id': request_id, 'result': {}}
    if request_id is None:
        return None
    return {'jsonrpc': '2.0', 'id': request_id,
            'error': {'code': -32601, 'message': f'method not found: {method}'}}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            print(json.dumps({'jsonrpc': '2.0', 'id': None,
                              'error': {'code': -32700, 'message': 'parse error'}}), flush=True)
            continue
        response = handle_request(request)
        if response is not None:
            print(json.dumps(response, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    main()
