"""Run in your own private terminal; credentials are never printed or saved."""
import getpass
import os
from pathlib import Path
import subprocess


def main():
    env = os.environ.copy()
    for name, label in (
        ('PRIVY_APP_ID', 'Privy app ID'),
        ('PRIVY_APP_SECRET', 'Privy app secret'),
        ('PRIVY_WALLET_OWNER_ID', 'Wallet owner authorization key quorum ID'),
    ):
        value = getpass.getpass(label + ' (hidden): ').strip()
        if not value:
            raise SystemExit('All three values are required; nothing provisioned.')
        env[name] = value
    env['BAILEY_PRIVY_STATE'] = str(Path.home() / '.config' / 'bailey' / 'privy' / 'wallet.json')
    result = subprocess.run(['npm', 'run', 'provision'], cwd=Path(__file__).resolve().parent, env=env)
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
