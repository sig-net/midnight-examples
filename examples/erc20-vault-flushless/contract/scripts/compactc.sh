#!/bin/sh
# Prints the path of a compactc that knows the NumberedSet ledger ADT: compactc 0.36.0 (the
# release this repository pins, whose output runs on compact-runtime 0.21) with
# numbered-set-on-compactc-0.36.0.patch applied, the compiler half of LFDT-Minokawa/compact
# pull request 954. NUMBERED_SET_COMPACTC names an existing build. Otherwise the first run
# clones the tag, applies the patch and builds it and the tag's zkir-v3 (which compactc runs
# from PATH to generate proving keys) with Nix, and later runs reuse the build.
set -eu
if [ -n "${NUMBERED_SET_COMPACTC:-}" ]; then
  echo "$NUMBERED_SET_COMPACTC"
  exit 0
fi
here=$(cd "$(dirname "$0")" && pwd)
patch="$here/numbered-set-on-compactc-0.36.0.patch"
tag_commit=b5d9e4dfc532fe47011c4f6296e254f4853eb469
key=$(cat "$patch" | sha256sum | cut -c1-16)
cache="${XDG_CACHE_HOME:-$HOME/.cache}/erc20-vault-flushless/compactc-$tag_commit-$key"
if [ ! -x "$cache/bin/compactc" ]; then
  rm -rf "$cache"
  mkdir -p "$cache"
  git clone --quiet --filter=blob:none https://github.com/LFDT-Minokawa/compact "$cache/src" >&2
  git -C "$cache/src" -c advice.detachedHead=false checkout --quiet "$tag_commit"
  git -C "$cache/src" apply "$patch"
  nix --extra-experimental-features 'nix-command flakes' build --accept-flake-config \
    -o "$cache/compactc" "path:$cache/src#compactc" >&2
  nix --extra-experimental-features 'nix-command flakes' build --accept-flake-config \
    -o "$cache/zkir" "path:$cache/src#zkir-v3-bin" >&2
  mkdir -p "$cache/bin"
  printf '#!/bin/sh\nPATH="%s:$PATH" exec "%s" "$@"\n' "$cache/zkir/bin" "$cache/compactc/bin/compactc" \
    > "$cache/bin/compactc"
  chmod +x "$cache/bin/compactc"
fi
echo "$cache/bin/compactc"
