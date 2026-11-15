import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from bailey.profile import reviewed_config
from bailey.payments.prototype import Prototype

# Load with its plugin package context, independently of Hermes's core plugins package.
import sys
spec = importlib.util.spec_from_file_location('bailey_payment_test_plugin', Path(__file__).parents[1]/'plugins/bailey_productivity/__init__.py', submodule_search_locations=[str(Path(__file__).parents[1]/'plugins/bailey_productivity')])
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
payments = __import__('bailey_payment_test_plugin.payments', fromlist=['payments'])


class PaymentAgentTests(unittest.TestCase):
    def test_wallet_lookup_is_bound_to_sender_not_global_record(self):
        import os
        from bailey.payment_service.engine import Engine
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'testers.db'; engine=Engine(path)
            user=engine.invite('photon:owner')['user_id']
            engine.invite('photon:other')
            engine.bind_wallet(user,{'provider':'privy','chainId':84532,'address':'0x'+'ab'*20,
                                     'walletId':'wallet-one','ownerId':'owner-key','appId':'app'})
            with patch.dict(os.environ,{'BAILEY_PAYMENT_ORIGIN':'https://test.invalid','BAILEY_PAYMENT_DB':str(path)}):
                with patch.object(payments,'tester_identity',return_value='photon:owner'):
                    result=payments.dispatch({'action':'wallet_address'})
                    self.assertEqual(result['address'],'0x'+'ab'*20)
                    self.assertNotIn('ownerId',result)
                with patch.object(payments,'tester_identity',return_value='photon:other'):
                    with self.assertRaises(ValueError):payments.dispatch({'action':'wallet_address'})
                with patch.object(payments,'tester_identity',side_effect=ValueError('Unauthenticated')):
                    with self.assertRaises(ValueError):payments.dispatch({'action':'wallet_address'})

    def test_schema_has_no_payment_execution_or_approval(self):
        actions = payments.SCHEMA['parameters']['properties']['action']['enum']
        self.assertNotIn('execute', actions)
        self.assertNotIn('approve', actions)
        self.assertFalse(payments.dispatch({'action': 'capabilities'})['live_payments'])
        for channel in ('cli', 'photon', 'slack'):
            self.assertIn('bailey_payments', reviewed_config(2)['platform_toolsets'][channel])
        self.assertNotIn('bailey_payments', reviewed_config(2)['platform_toolsets']['cron'])

    def test_agent_can_prepare_inspect_and_cancel_but_not_execute(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            p = payments.dispatch({'action': 'prepare_simulation', 'amount': '10'}, home)
            identifier = p['id']
            self.assertEqual(p['mode'], 'SIMULATION')
            result = payments.dispatch({'action': 'status', 'proposal_id': identifier}, home)
            self.assertFalse(result['live_funds_moved'])
            self.assertEqual(result['status'], 'proposed')
            payments.dispatch({'action': 'cancel', 'proposal_id': identifier}, home)
            with self.assertRaisesRegex(ValueError, 'cancelled'):
                Prototype(home/'bailey-payment-prototype.db').approve(identifier)
            for action in ('approve', 'execute', 'send'):
                with self.assertRaises(ValueError):
                    payments.dispatch({'action': action, 'proposal_id': identifier}, home)

    def test_live_rate_path_does_not_create_local_proposal(self):
        class Client:
            def rate(self, amount, token):
                return {'mode': 'public_rate_preview', 'amount': amount, 'token': token}
        result = payments.dispatch({'action': 'rate', 'amount': '5'}, client=Client())
        self.assertEqual(result['mode'], 'public_rate_preview')

    def test_private_storage_and_argument_restrictions(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            with self.assertRaises(ValueError):
                payments.dispatch({'action': 'prepare_simulation', 'amount': '10', 'account': '1234567890'}, home)
            home.chmod(0o755)
            with self.assertRaises(ValueError):
                payments.dispatch({'action': 'prepare_simulation', 'amount': '10'}, home)

    def test_handler_errors_are_json_not_fake_success(self):
        with patch.object(payments, 'dispatch', side_effect=RuntimeError('SECRET')):
            result = json.loads(payments.handle({'action': 'capabilities'}))
        self.assertFalse(result['success'])
        self.assertNotIn('SECRET', json.dumps(result))

    def test_tester_records_cannot_select_another_user_in_arguments(self):
        import os
        with tempfile.TemporaryDirectory() as directory:
            from bailey.payment_service.engine import Engine
            path=Path(directory)/'testers.db'
            engine=Engine(path)
            owner=engine.invite('photon:owner')['user_id']
            other=engine.invite('photon:other')['user_id']
            with patch.dict(os.environ,{'BAILEY_PAYMENT_ORIGIN':'https://test.invalid','BAILEY_PAYMENT_DB':str(path)}), patch.object(payments,'tester_identity',return_value='photon:owner'):
                p=payments.dispatch({'action':'fund_test','amount':'1','request_key':'owner-fund'})
                self.assertTrue(p['approval_url'].startswith('https://test.invalid/#proposal='))
                with self.assertRaises(ValueError):payments.dispatch({'action':'tester_summary','user_id':other})
            with self.assertRaises(ValueError):engine.get(other,p['id'])
