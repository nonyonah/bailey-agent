#!/usr/bin/env bash
# Install only the testnet/simulation review service; no payment credentials.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 2
staging=${1:?Root-owned source staging path required}
origin=${2:?HTTPS origin required}
[[ "$staging" == /opt/* && -d "$staging" && "$origin" == https://* ]] || exit 2
install -d -o bailey -g bailey -m 0700 /home/bailey/data/payment-testers
python3 -m venv /opt/bailey-payment-venv
/opt/bailey-payment-venv/bin/python -m pip install --only-binary=:all: -r "$staging/bailey/payment_service/requirements.txt"
sudo -u bailey env PYTHONPATH="$staging" /opt/bailey-payment-venv/bin/python -m unittest discover -s "$staging/tests" -p test_payment_service.py -q
# Existing rollout validates native Hermes, archives profile and activates reviewed tools.
bash "$staging/deploy/rollout-phase2.sh" "$staging"
printf 'BAILEY_PAYMENT_DB=/home/bailey/data/payment-testers/service.db\nBAILEY_PAYMENT_ORIGIN=%s\n' "$origin" > /etc/bailey/payment-test.env
chmod 0644 /etc/bailey/payment-test.env
install -m 0644 "$staging/deploy/systemd/bailey-payment-test.service" /etc/systemd/system/bailey-payment-test.service
install -d -m 0755 /etc/systemd/system/bailey-gateway.service.d
printf '[Service]\nEnvironmentFile=/etc/bailey/payment-test.env\n' > /etc/systemd/system/bailey-gateway.service.d/payment-test.conf
systemctl daemon-reload
systemctl enable --now bailey-payment-test
systemctl restart bailey-gateway
systemctl is-active --quiet bailey-payment-test
systemctl is-active --quiet bailey-gateway
echo 'Testnet review service and agent tools active; mainnet execution disabled'
