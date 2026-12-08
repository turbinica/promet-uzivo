#!/usr/bin/env bash
# Pokretanje: ./run.sh   (prvi put napravi virtualno okruženje i instalira pakete)
set -e
cd "$(dirname "$0")"
if [ ! -d .venv ]; then
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements.txt
fi
[ -f data/alerts.json ] || echo "[]" > data/alerts.json
exec .venv/bin/python -m app.main
