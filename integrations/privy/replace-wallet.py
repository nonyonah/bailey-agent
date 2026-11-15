"""Run privately to create the explicitly requested replacement test wallet."""
import getpass
import json
import os
from pathlib import Path
import subprocess
import importlib.util
import argparse


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--local-only',action='store_true',help='Create and save the replacement without configuring InstaBox')
    args=parser.parse_args()
    state=json.loads((Path.home()/'.config/bailey/privy/wallet.json').read_text())
    env=os.environ.copy()
    env['PRIVY_APP_ID']=state['appId']
    env['PRIVY_APP_SECRET']=getpass.getpass('Privy app secret (hidden): ').strip()
    if not env['PRIVY_APP_SECRET']:raise SystemExit('App secret required')
    result=subprocess.run(['node','replace-wallet.mjs'],cwd=Path(__file__).resolve().parent,env=env)
    if result.returncode:raise SystemExit(result.returncode)
    if args.local_only:
        print('Replacement saved privately on this Mac. The deployed Bailey wallet binding has NOT changed.')
        return
    spec=importlib.util.spec_from_file_location('bailey_private_worker_setup',Path(__file__).with_name('configure-worker.py'))
    setup=importlib.util.module_from_spec(spec);spec.loader.exec_module(setup)
    setup.main(app_secret=env['PRIVY_APP_SECRET'])


if __name__=='__main__':main()
