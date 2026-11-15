from dataclasses import replace
import unittest
from bailey.payment_demo import DemoJourney, Proposal, run


class PaymentDemoTests(unittest.TestCase):
    def proposal(self):
        return Proposal('fund', 'sim-card-001', '', 5000, 'SIM_FIAT', 100, 90)

    def test_happy_path_and_partial_failure_preserve_balance(self):
        self.assertEqual(run('success')['simulated_card_balance_minor'], 3000)
        for scenario in ('purchase-declined', 'changed', 'expired'):
            self.assertEqual(run(scenario)['simulated_card_balance_minor'], 5000)
        for scenario in ('declined', 'delayed', 'unknown'):
            self.assertEqual(run(scenario)['simulated_card_balance_minor'], 0)

    def test_duplicate_unknown_or_success_never_dispatches_twice(self):
        for outcome in ('success', 'unknown', 'delayed', 'declined'):
            journey = DemoJourney()
            p = self.proposal()
            ticket = journey.approve(p, 0)
            first = journey.execute(ticket, p, 1, outcome)
            self.assertEqual(journey.execute(ticket, p, 100), first)
            self.assertEqual(journey.provider.calls, 1)

    def test_changed_amount_fee_destination_and_expiry_block(self):
        for change in ({'amount_minor': 5100}, {'fee_minor': 200}, {'expires_at': 100}):
            journey = DemoJourney()
            p = self.proposal()
            ticket = journey.approve(p, 0)
            with self.assertRaises(ValueError):
                journey.execute(ticket, replace(p, **change), 1)
            self.assertEqual(journey.provider.calls, 0)
        with self.assertRaises(ValueError):
            replace(self.proposal(), card='real-card')

    def test_expiry_kill_switch_limits_and_unknown_block_new_actions(self):
        for mode in ('expired', 'stopped', 'cap', 'unknown'):
            journey = DemoJourney()
            p = replace(self.proposal(), amount_minor=10000) if mode == 'cap' else self.proposal()
            if mode == 'unknown':
                ticket = journey.approve(p, 0)
                journey.execute(ticket, p, 1, 'unknown')
            ticket = journey.approve(p, 0)
            journey.stopped = mode == 'stopped'
            with self.assertRaises(ValueError):
                journey.execute(ticket, p, 90 if mode == 'expired' else 1)

    def test_no_purchase_without_balance_and_no_fractional_amounts(self):
        journey = DemoJourney()
        p = Proposal('purchase', 'sim-card-001', 'sim-merchant-001', 100, 'SIM_FIAT', 0, 90)
        ticket = journey.approve(p, 0)
        with self.assertRaises(ValueError):
            journey.execute(ticket, p, 1)
        for value in (True, 1.2, -1, 0):
            with self.assertRaises(ValueError):
                replace(p, amount_minor=value)
