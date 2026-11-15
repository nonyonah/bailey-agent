"""Shared Base Sepolia read-only adapter."""
import sys
from bailey.payments import payment_testnet
sys.modules[__name__] = payment_testnet
