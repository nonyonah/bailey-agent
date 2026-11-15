#!/usr/bin/env bash
# Root-only, staged testnet code installation. Does not install keys or enable signing.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 2
stage=${1:?Root-owned staging directory required}
[[ "$stage" == /opt/* && -d "$stage/tests" ]] || exit 2
sudo -u bailey env PYTHONPATH="$stage" /opt/bailey-payment-venv/bin/python -m unittest discover -s "$stage/tests" -q
node --check "$stage/integrations/privy/send-test.mjs"
node --check "$stage/bailey/payment_service/static/app.js"
cd "$stage/integrations/privy"
npm ci --ignore-scripts --omit=dev
npm test
backup=$(mktemp -d /opt/bailey-sponsored-backup.XXXXXX)
cp -a /opt/bailey/plugins/bailey_productivity "$backup/plugin"
cp -a /opt/bailey/bailey/payment_service "$backup/service"
rollback() {
  cp -a "$backup/plugin/." /opt/bailey/plugins/bailey_productivity/
  cp -a "$backup/service/." /opt/bailey/bailey/payment_service/
  systemctl start bailey-payment-test bailey-gateway
}
trap rollback ERR
systemctl stop bailey-gateway bailey-payment-test
for file in payments.py payment_engine.py payment_testnet.py; do
  install -m 0644 "$stage/plugins/bailey_productivity/$file" "/opt/bailey/plugins/bailey_productivity/$file"
done
cp -a "$stage/bailey/payment_service/." /opt/bailey/bailey/payment_service/
install -d -m 0755 /opt/bailey/integrations/privy
cp -a "$stage/integrations/privy/." /opt/bailey/integrations/privy/
install -m 0644 "$stage/deploy/systemd/bailey-testnet-worker.service" /etc/systemd/system/bailey-testnet-worker.service
env PYTHONPATH=/opt/bailey /opt/bailey-payment-venv/bin/python -m bailey.payment_service.admin \
  --db /home/bailey/data/payment-testers/service.db bind-wallet photon:nonyonah@gmail.com \
  --wallet-record /data/home/bailey-wallet-binding.json
# Preserve the live identity file and append only new tool-routing instructions.
sudo -u bailey python3 - <<'PY'
from pathlib import Path
p=Path('/home/bailey/data/SOUL.md')
text=p.read_text()
note='\nIndividual wallets: use bailey_payments wallet_address for the authenticated sender. No shared wallet fallback. Use testnet_self_transfer to prepare a fixed 0.01 test USDC self-transfer on Base Sepolia with gas sponsorship and external passkey approval. Authorized, submitting and broadcast are not confirmed. Only confirmed status proves the checked test transfer; bank/card and simulation balances are unchanged. Never collect wallet secrets in chat.\n'
if 'Individual wallets: use bailey_payments wallet_address' not in text:p.write_text(text+note)
PY
systemctl daemon-reload
systemctl start bailey-payment-test bailey-gateway
systemctl is-active bailey-payment-test bailey-gateway
trap - ERR
echo 'Sponsored test code installed. Signing remains disabled pending private worker setup.'
