#!/usr/bin/env bash
# Info-zaslon na Raspberry Piju: Chromium preko cijelog zaslona, bez kolačića i spremljenog profila.
# Uporaba: ./kiosk.sh http://ADRESA-POSLUZITELJA:8080 "Trg bana Jelačića"
SERVER="${1:-http://localhost:8080}"
STANICA="${2:-Trg bana Jelačića}"
URL="$SERVER/zaslon?stanica=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$STANICA")"
PROFIL="$(mktemp -d)"            # privremeni profil, briše se nakon zatvaranja
trap 'rm -rf "$PROFIL"' EXIT
xset s off 2>/dev/null; xset -dpms 2>/dev/null; xset s noblank 2>/dev/null
BROWSER=$(command -v chromium || command -v chromium-browser)
"$BROWSER" --kiosk --incognito --user-data-dir="$PROFIL" --noerrdialogs --disable-infobars \
  --disable-session-crashed-bubble --check-for-update-interval=31536000 --overscroll-history-navigation=0 "$URL"
