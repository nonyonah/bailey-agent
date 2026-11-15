"""Offline payment journey simulator. No keys, network calls or live execution.

Run: python3 -m bailey.payment_demo --scenario success
Approval here is a simulated operator step, not WebAuthn or payment authority.
"""
from dataclasses import dataclass, replace
import argparse
import json


@dataclass(frozen=True)
class Proposal:
    action: str
    card: str
    merchant: str
    amount_minor: int
    currency: str
    fee_minor: int
    expires_at: int

    def __post_init__(self):
        if self.action not in ('fund', 'purchase'):
            raise ValueError('Unsupported action')
        if self.card != 'sim-card-001':
            raise ValueError('Only the synthetic card is supported')
        if self.currency != 'SIM_FIAT':
            raise ValueError('Only synthetic currency is supported')
        if type(self.amount_minor) is not int or self.amount_minor <= 0:
            raise ValueError('Amount must be positive integer minor units')
        if type(self.fee_minor) is not int or self.fee_minor < 0:
            raise ValueError('Fee must be nonnegative integer minor units')
        if self.action == 'purchase' and self.merchant != 'sim-merchant-001':
            raise ValueError('Merchant is outside the demo allowlist')


class SimulatedProvider:
    """Deterministic fixtures; unknown results never imply success or failure."""

    def __init__(self):
        self.calls = 0

    def execute(self, proposal, outcome):
        if outcome not in ('success', 'declined', 'delayed', 'unknown'):
            raise ValueError('Unsupported simulated outcome')
        self.calls += 1
        return {
            'state': {'success': 'succeeded', 'declined': 'declined',
                      'delayed': 'pending', 'unknown': 'unknown'}[outcome],
            'reference': f'SIM-{proposal.action}-{self.calls}',
            'receipt': f'SIM-RECEIPT-{self.calls}' if outcome == 'success' else None,
        }


class DemoJourney:
    """In-memory single-user fixture, deliberately not a production ledger."""

    def __init__(self):
        self.provider = SimulatedProvider()
        self.approvals = {}
        self.results = {}
        self.events = []
        self.card_minor = 0
        self.stopped = False

    def approve(self, proposal, now):
        if now >= proposal.expires_at:
            raise ValueError('Expired proposal requires a new preview')
        ticket = f'SIM-APPROVAL-{len(self.approvals) + 1}'
        self.approvals[ticket] = proposal
        self.events.append({'event': 'simulated_approval', 'ticket': ticket})
        return ticket

    def execute(self, ticket, proposal, now, outcome='success'):
        if self.stopped:
            raise ValueError('Demo kill switch is active')
        if self.approvals.get(ticket) != proposal:
            raise ValueError('Unapproved or changed proposal')
        # Return the original result on retry, including unknown/pending results.
        if ticket in self.results:
            return dict(self.results[ticket])
        if now >= proposal.expires_at:
            raise ValueError('Approval expired; prepare a new proposal')
        if proposal.amount_minor + proposal.fee_minor > 10000:
            raise ValueError('Demo per-action cap exceeded')
        if proposal.action == 'purchase' and proposal.amount_minor + proposal.fee_minor > self.card_minor:
            raise ValueError('Insufficient simulated card balance')
        if any(r['state'] in ('pending', 'unknown') for r in self.results.values()):
            raise ValueError('Resolve outstanding outcome before further actions')
        result = self.provider.execute(proposal, outcome)
        self.results[ticket] = dict(result)
        if result['state'] == 'succeeded':
            self.card_minor += (proposal.amount_minor if proposal.action == 'fund'
                                else -(proposal.amount_minor + proposal.fee_minor))
        self.events.append({'event': 'simulated_result', 'action': proposal.action, **result})
        return dict(result)


def run(scenario):
    journey = DemoJourney()
    funding = Proposal('fund', 'sim-card-001', '', 5000, 'SIM_FIAT', 100, 90)
    transcript = [{'speaker': 'user', 'text': 'Fund my linked card.'},
                  {'speaker': 'bailey', 'text': 'SIMULATION: credit 50.00 SIM_FIAT; fee 1.00. Synthetic stablecoin debit: 51.00 SIM_USD at fixture rate 1:1. Not a market quote.'}]
    ticket = journey.approve(funding, 0)
    transcript.append({'speaker': 'operator', 'text': 'SIMULATED approval; no passkey verification.'})
    result = journey.execute(ticket, funding, 1,
                             scenario if scenario in ('declined', 'delayed', 'unknown') else 'success')
    transcript.append({'speaker': 'bailey', 'funding': result})
    if result['state'] == 'succeeded':
        purchase = Proposal('purchase', 'sim-card-001', 'sim-merchant-001', 2000, 'SIM_FIAT', 0, 90)
        transcript.extend([
            {'speaker': 'user', 'text': 'Buy the demo item.'},
            {'speaker': 'bailey', 'text': 'SIMULATION: one demo item, total 20.00 SIM_FIAT, shipping/taxes included; merchant sim-merchant-001.'}])
        ticket = journey.approve(purchase, 2)
        try:
            current = replace(purchase, amount_minor=2100) if scenario == 'changed' else purchase
            result = journey.execute(ticket, current, 90 if scenario == 'expired' else 3,
                                     'declined' if scenario == 'purchase-declined' else 'success')
            transcript.append({'speaker': 'bailey', 'purchase': result})
        except ValueError as exc:
            transcript.append({'speaker': 'bailey', 'purchase': 'blocked', 'reason': str(exc)})
    return {'mode': 'OFFLINE_SIMULATION', 'scenario': scenario, 'transcript': transcript,
            'simulated_card_balance_minor': journey.card_minor, 'events': journey.events,
            'limitations': 'No real funds, providers, persisted ledger, FX quote, chat integration or WebAuthn. Pending/unknown resolution requires future reconciliation implementation.'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scenario', choices=('success', 'declined', 'delayed', 'unknown',
                                               'purchase-declined', 'changed', 'expired'), default='success')
    print(json.dumps(run(parser.parse_args().scenario), indent=2))
