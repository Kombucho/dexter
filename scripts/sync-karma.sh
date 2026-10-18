#!/usr/bin/env bash
# Vendor Karma's forensic library into src/karma. Karma stays the source of truth for the per-coin
# lenses (entry, clusters, fresh-flow, behaviour, siblings); Dexter owns the hunting loop on top.
# Re-run after Karma ships a lens change. Never edit src/karma by hand, change it in Karma.
set -euo pipefail
KARMA="${KARMA_DIR:-$HOME/Desktop/03_Code/Karma}"
here="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$here/src/karma"
mkdir -p "$here/src/karma"
cp -R "$KARMA/src/lib/karma/." "$here/src/karma/"
# every seed file: the newer lenses read their corpus from seed/ (crews, side wallets, terminals, kols, coin calls)
cp "$KARMA"/seed/*.json "$here/seed/"
git -C "$KARMA" rev-parse --short HEAD > "$here/src/karma/KARMA_COMMIT"
echo "vendored Karma @ $(cat "$here/src/karma/KARMA_COMMIT")"
