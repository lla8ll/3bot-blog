#!/usr/bin/env bash
# Only used after a credential-free build and input validation (or a synthetic test).
set -euo pipefail
umask 077
if [ "$#" != 5 ]; then echo "Expected APK AAB keystore alias fingerprint" >&2; exit 1; fi
apk="$1"; aab="$2"; keystore="$3"; alias="$4"; pin="$5"
if ! [[ "$alias" =~ ^[A-Za-z0-9._-]+$ ]] || ! [[ "$pin" =~ ^[a-f0-9]{64}$ ]]; then echo "Invalid signing identity" >&2; exit 1; fi
: "${ANDROID_HOME:?}" "${STORE_PASSWORD:?}" "${KEY_PASSWORD:?}"
tools="$ANDROID_HOME/build-tools/35.0.0"
test -s "$apk" && test -s "$aab" && test -s "$keystore"
test ! -e app-release-signed.apk && test ! -e app-release-bundle.aab
if "$tools/apksigner" verify "$apk"; then echo "Unexpected signed input APK" >&2; exit 1; fi
unzip -tq "$aab"
if unzip -Z1 "$aab" | grep -Ei '^META-INF/[^/]+\.(RSA|DSA|EC)$'; then echo "Unexpected signed input AAB" >&2; exit 1; fi
actual=$(keytool -exportcert -keystore "$keystore" -alias "$alias" -storepass:env STORE_PASSWORD | sha256sum | cut -d' ' -f1)
test "$actual" = "$pin" || { echo "Keystore certificate does not match approved identity" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$tools/zipalign" -f 4 "$apk" "$work/aligned.apk"
"$tools/apksigner" sign --ks "$keystore" --ks-key-alias "$alias" --ks-pass env:STORE_PASSWORD --key-pass env:KEY_PASSWORD --out app-release-signed.apk "$work/aligned.apk"
jarsigner -keystore "$keystore" -storepass:env STORE_PASSWORD -keypass:env KEY_PASSWORD -signedjar app-release-bundle.aab "$aab" "$alias"
"$tools/apksigner" verify --print-certs app-release-signed.apk | grep -F "Signer #1 certificate SHA-256 digest: $pin"
jarsigner -verify app-release-bundle.aab > "$work/aab.txt"
grep -F 'jar verified.' "$work/aab.txt"
if grep -i 'unsigned entries' "$work/aab.txt"; then echo "Unsigned AAB entries" >&2; exit 1; fi
keytool -printcert -rfc -jarfile app-release-bundle.aab > "$work/aab.pem"
aab_cert=$(openssl x509 -in "$work/aab.pem" -outform DER | sha256sum | cut -d' ' -f1)
test "$aab_cert" = "$pin"
