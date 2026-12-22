#!/bin/sh
# Checks a LendTrace evidence package with openssl and standard shell tools only. No network, no LendTrace software.
#
#   sh verify-evidence.sh <package folder> [--root <certificate.pem>]
#
#   1. Every event's hash is recomputed, and each event must contain the hash of the one before it.
#   2. The last hash must be the one in the checkpoint statement.
#   3. The timestamp authority's signature on that statement must be valid, up to the root certificate.
#
# --root names a copy of the authority's root certificate that you obtained yourself. Without it the copy in the
# package is used, but only if it is one this script knows (KNOWN_ROOTS below): anybody can make a certificate, sign a
# timestamp with any date and put both in a package.
# Exit code: 0 all checks passed, 1 a check failed, 2 the ledger is consistent but has no valid outside timestamp.
set -u
LC_ALL=C; export LC_ALL

# SHA-256 fingerprints of the authorities' roots. DigiCert Trusted Root G4, as published on digicert.com:
KNOWN_ROOTS="55:2F:7B:DC:F1:A7:AF:9E:6C:E6:72:01:7F:4F:12:AB:F7:72:40:C7:8E:76:1A:C2:03:D1:D9:D2:0A:C8:99:88"

dir=${1:-}; root=
if [ "${2:-}" = "--root" ]; then root=${3:-}; fi
if [ -z "$dir" ] || [ ! -d "$dir" ] || { [ $# -gt 1 ] && [ ! -f "$root" ]; }; then
  echo "Usage: sh verify-evidence.sh <package folder> [--root <certificate.pem>]" >&2; exit 1
fi
# Full paths, so that a folder name such as "a=b" is never taken for something else.
dir=$(CDPATH= cd -- "$dir" && pwd) || exit 1
case $root in ""|/*) ;; *) root=$PWD/$root ;; esac
command -v openssl >/dev/null 2>&1 || { echo "openssl was not found." >&2; exit 1; }
for f in events.txt checkpoint.txt; do [ -s "$dir/$f" ] || { echo "FAIL  $f is missing or empty"; exit 1; }; done

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
fail() { echo "FAIL  $1"; echo; echo "Result: this package does NOT verify."; exit 1; }

# ---- the statement: exactly four lines in a fixed form
tenant=$(sed -n 's/^tenant: \([a-z0-9_-]*\)$/\1/p' "$dir/checkpoint.txt")
seq=$(sed -n 's/^sequence: \([1-9][0-9]*\)$/\1/p' "$dir/checkpoint.txt")
head=$(sed -n 's/^head: \([0-9a-f]*\)$/\1/p' "$dir/checkpoint.txt")
printf 'LendTrace ledger checkpoint v1\ntenant: %s\nsequence: %s\nhead: %s\n' "$tenant" "$seq" "$head" > "$tmp/statement"
if [ ${#head} -ne 64 ] || ! cmp -s "$tmp/statement" "$dir/checkpoint.txt"; then fail "checkpoint.txt is not in the expected form"; fi

# Events are written without raw control characters. One could hide text from this check, or from you on the screen.
tr -d '\000-\011\013-\037' < "$dir/events.txt" | cmp -s - "$dir/events.txt" || fail "events.txt contains control characters, which LendTrace never writes"

# ---- the events: one file per line without its line break, hashed by openssl in batches
mkdir "$tmp/e"
awk -v d="$tmp/e" '{ f = sprintf("%s/%09d", d, NR); printf "%s", $0 > f; close(f) }' "$dir/events.txt" || fail "events.txt could not be read"
(cd "$tmp/e" && find . -type f | sort | xargs openssl dgst -sha256 -r) > "$tmp/hashes" || fail "the events could not be hashed"
# Each line starts ["<previous hash>", "<institution>", <sequence>, ... or, since hash version 2, [2, "<previous hash>", ...
result=$(awk -v tenant="$tenant" -v seq="$seq" -v head="$head" '
  NR == FNR { hash[FNR] = substr($1, 1, 64); count = FNR; next }
  {
    line = $0; version = 1
    if (substr(line, 1, 4) == "[2, ") { version = 2; line = "[" substr(line, 5) }
    prev = substr(line, 3, 64); rest = substr(line, 67); want = "\", \"" tenant "\", "
    if (substr(line, 1, 2) != "[\"" || prev !~ /^[0-9a-f]+$/ || substr(rest, 1, length(want)) != want) { print "BAD line " FNR " is not an event of this institution"; bad = 1; exit }
    n = substr(rest, length(want) + 1); sub(/,.*/, "", n); n += 0
    if (FNR == 1) { first = n; if (n == 1 && prev !~ /^0+$/) { print "BAD event 1 does not start the ledger"; bad = 1; exit } }
    else if (n != last + 1) { print "BAD event " last + 1 " is missing"; bad = 1; exit }
    else if (prev != hash[FNR - 1]) { print "BAD event " last " was altered, or event " n " does not follow it"; bad = 1; exit }
    if (version < before) { print "BAD event " n " has an older hash version than the event before it"; bad = 1; exit }
    if (version == 1) old = n
    before = version; last = n; lines = FNR
  }
  END {
    if (bad) exit
    if (lines != count) print "BAD the events could not all be read"
    else if (last != seq) print "BAD the last event is " last ", but the checkpoint is for " seq
    else if (hash[count] != head) print "BAD the last event does not match the checkpoint"
    else print "OK " first " " old + 0
  }' "$tmp/hashes" "$dir/events.txt")
case $result in OK\ *) first=${result#OK }; old=${first#* }; first=${first% *};; *) fail "${result#BAD }";; esac
echo "PASS  Events $first to $seq of $tenant are unbroken: every hash was recomputed and each event contains the previous one's."
[ "$old" = 0 ] || echo "NOTE  Up to event $old, the hash covers everything except the time the event was recorded (hash version 1)."
[ "$first" = 1 ] || echo "NOTE  Events before $first are not in this package. Their content is not shown, but it is fixed by the same chain."
echo "PASS  The checkpoint statement names the hash of event $seq."

# ---- the timestamp
if [ ! -s "$dir/timestamp.tsr" ]; then
  echo "NOTE  There is no timestamp. Whoever made this package could have rebuilt the whole chain before exporting it."
  echo; echo "Result: internally consistent, with no outside proof of when it existed."; exit 2
fi
given=$root
[ -n "$root" ] || { root=$dir/tsa-root.pem; [ -s "$root" ] || fail "tsa-root.pem is missing; give your own copy with --root"; }
# openssl trusts every certificate in the file but shows only the first, so a second one could hide behind it.
[ "$(grep -c -e '-----BEGIN' "$root")" = 1 ] || fail "the root certificate file must hold exactly one certificate"
openssl x509 -in "$root" -out "$tmp/root.pem" 2>/dev/null || fail "the root certificate could not be read"
print=$(openssl x509 -in "$tmp/root.pem" -noout -fingerprint -sha256 | sed 's/^[^=]*=//')
if [ -n "$given" ]; then echo "NOTE  Using your copy of the root certificate."; else echo "NOTE  Using the root certificate in the package."; fi
openssl x509 -in "$tmp/root.pem" -noout -subject | sed 's/^/      /'; echo "      SHA-256 fingerprint $print"

openssl ts -reply -in "$dir/timestamp.tsr" -text > "$tmp/text" 2>/dev/null || fail "timestamp.tsr could not be read"
when=$(sed -n 's/^Time stamp: //p' "$tmp/text")
grep -qi '^Hash Algorithm: sha256' "$tmp/text" || fail "the timestamp does not cover a SHA-256 hash"
# The time in the timestamp as seconds since 1970: every certificate must have been valid at that moment.
at=$(printf '%s\n' "$when" | awk '{
  m = (index("JanFebMarAprMayJunJulAugSepOctNovDec", $1) + 2) / 3; y = $4; split($3, t, ":")
  if (NF != 5 || $5 != "GMT" || m < 1 || m != int(m)) exit
  if (m <= 2) { y--; m += 12 }
  printf "%.0f", (365 * y + int(y / 4) - int(y / 100) + int(y / 400) + int((153 * (m - 3) + 2) / 5) + $2 - 719469) * 86400 + t[1] * 3600 + t[2] * 60 + int(t[3])
}')
[ -n "$at" ] || fail "the time in the timestamp could not be read"
check() { openssl ts -verify "$@" -data "$dir/checkpoint.txt" -in "$dir/timestamp.tsr" -CAfile "$tmp/root.pem" > "$tmp/ts" 2>&1; }
expired=
if openssl ts -help 2>&1 | grep -q attime; then
  check -attime "$at" || fail "the timestamp is not valid for this statement, root certificate and time"
  check || expired=1
elif ! check; then # LibreSSL, which macOS ships, checks certificates against today only
  grep -q 'certificate has expired' "$tmp/ts" && fail "a certificate has expired, and this openssl cannot check whether it was valid at that time. Use OpenSSL 1.1.1 or newer"
  fail "the timestamp is not valid for this statement, root certificate and time"
fi

known=
for k in $KNOWN_ROOTS; do [ "$print" = "$k" ] && known=1; done
if [ -z "$given" ] && [ -z "$known" ]; then
  echo "NOTE  This script does not know that root certificate. Whoever made the package could have made it too."
  echo "      Get the authority's root certificate yourself and run this again with --root."
  echo; echo "Result: internally consistent, with no trusted proof of when it existed."; exit 2
fi
echo "PASS  The timestamp authority signed this statement at $when."
[ -z "$expired" ] || echo "NOTE  A certificate of the authority has expired since. It was valid when this was signed."
echo "NOTE  README.txt and manifest.json only describe the package. They are not covered by this check."
echo
echo "Result: these events existed, exactly as shown, at $when."
