import unittest
from unittest.mock import patch
from bailey.payment_service import testnet


class TestnetTests(unittest.TestCase):
    def test_transaction_is_only_testnet_usdc_self_transfer(self):
        wallet='0x'+'1'*40
        tx=testnet.transaction(wallet)
        self.assertEqual(tx['chainId'],'0x14a34')
        self.assertEqual(tx['to'],testnet.USDC)
        self.assertEqual(tx['from'],wallet)
        self.assertEqual(tx['value'],'0x0')
        self.assertEqual(int(tx['data'][-64:],16),10000)
        self.assertEqual(tx['data'][10:74],wallet[2:].rjust(64,'0'))

    def test_mainnet_rpc_and_invalid_addresses_are_rejected(self):
        with patch.object(testnet,'rpc',return_value='0x2105'):
            with self.assertRaisesRegex(ValueError,'Wrong RPC'):testnet.balances('0x'+'1'*40)
        with self.assertRaises(ValueError):testnet.transaction('arbitrary')
        with self.assertRaises(ValueError):testnet.rpc('eth_sendRawTransaction',[])

    def test_receipt_never_asserts_fiat_success(self):
        tx='0x'+'1'*64
        with patch.object(testnet,'rpc',side_effect=['0x14a34',None]):
            result=testnet.receipt(tx)
            self.assertEqual(result['status'],'pending')
            self.assertFalse(result['fiat_paid'])
