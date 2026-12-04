#!/bin/sh
# Prints the path of a compactc built from the head of LFDT-Minokawa/compact pull request
# 954, the unreleased compiler that knows NumberedSet. NUMBERED_SET_COMPACTC names an
# existing build; otherwise Nix builds the pinned commit on first use and caches it.
set -eu
if [ -n "${NUMBERED_SET_COMPACTC:-}" ]; then
  echo "$NUMBERED_SET_COMPACTC"
  exit 0
fi
out=$(nix --extra-experimental-features 'nix-command flakes' build --no-link --print-out-paths \
  --accept-flake-config \
  'github:LFDT-Minokawa/compact/fbe3399868f4010e8f40ef9fd01b1662fdbeb3a6#compactc')
echo "$out/bin/compactc"
