"""Private interactive credential handoff. Run yourself; never paste secrets in chat."""
import getpass
import json
from pathlib import Path
import subprocess
import tempfile
import os


def main(app_secret=None):
    state=json.loads((Path.home()/'.config/bailey/privy/wallet.json').read_text())
    values={'PRIVY_APP_ID':state['appId'],'PRIVY_WALLET_OWNER_ID':state['ownerId']}
    for name,label in [('PRIVY_APP_SECRET','Privy app secret'),('PRIVY_AUTHORIZATION_PRIVATE_KEY','Owner authorization private key')]:
        if name=='PRIVY_AUTHORIZATION_PRIVATE_KEY' and state.get('authorizationKeyPath'):
            keypath=Path(state['authorizationKeyPath'])
            if keypath.is_symlink() or keypath.stat().st_mode & 0o077:
                raise SystemExit('Authorization key must be a private regular file')
            value=keypath.read_text().strip()
        elif name=='PRIVY_APP_SECRET' and app_secret:
            value=app_secret
        else:
            value=getpass.getpass(label+' (hidden): ').strip()
        if not value or not value.isascii() or any(c.isspace() for c in value):
            raise SystemExit('Nonempty single-line credential required')
        values[name]=value
    box=input('InstaBox name [box-1dcd5f]: ').strip() or 'box-1dcd5f'
    # The upload command contains only a path; the credential file is never printed.
    with tempfile.TemporaryDirectory(prefix='bailey-private-') as directory:
        public=Path(directory)/'wallet-binding.json'
        public.write_text(json.dumps({k:state[k] for k in ('provider','chainId','address','walletId','ownerId','appId')}))
        subprocess.run(['instabox','push',box,str(public),'/data/home/.bailey-wallet-binding.json'],check=True)
        action='replace-wallet' if state.get('previousWalletId') else 'bind-wallet'
        binding=('sudo env PYTHONPATH=/opt/bailey /opt/bailey-payment-venv/bin/python -m bailey.payment_service.admin '
                 '--db /home/bailey/data/payment-testers/service.db '+action+
                 ' photon:nonyonah@gmail.com --wallet-record /data/home/.bailey-wallet-binding.json '
                 '--reason "Owner requested replacement test wallet after lost authorization key"')
        subprocess.run(['instabox','exec',box,'--',binding],check=True)
        path=Path(directory)/'privy-worker.env'
        fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
        with os.fdopen(fd,'w') as f:
            f.write(''.join(k+'='+json.dumps(v)+'\n' for k,v in values.items()))
        subprocess.run(['instabox','push',box,str(path),'/data/home/.bailey-privy-worker.env'],check=True)
        command='sudo install -o root -g root -m 600 /data/home/.bailey-privy-worker.env /etc/bailey/privy-worker.env && rm -f /data/home/.bailey-privy-worker.env && sudo systemctl enable bailey-testnet-worker && sudo systemctl restart bailey-testnet-worker && systemctl is-active bailey-testnet-worker && sudo touch /etc/bailey/testnet-worker-ready'
        subprocess.run(['instabox','exec',box,'--',command],check=True)
    print('Private worker configured. No transfer is authorized by this setup step.')


if __name__=='__main__':main()
