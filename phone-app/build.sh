#!/bin/bash
# Builds public/ledger-snap.apk with the Debian/Ubuntu packages:
#   aapt apksigner zipalign dalvik-exchange libandroid-23-java android-framework-res + a JDK
# KEYSTORE is a private signing key. Keep it out of git; updates must be signed with the same one.
set -euo pipefail
cd "$(dirname "$0")"
: "${KEYSTORE:?path to the signing key}" "${KEYPASS:?password of the signing key}"
FRAMEWORK=/usr/share/android-framework-res/framework-res.apk
SDK=/usr/share/java/com.android.android-23.jar
OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT
mkdir "$OUT/gen" "$OUT/classes"
aapt package -f -m -J "$OUT/gen" -M AndroidManifest.xml -S res -I "$FRAMEWORK" -F "$OUT/raw.apk"
javac -nowarn -source 8 -target 8 -bootclasspath "$SDK" -d "$OUT/classes" $(find src "$OUT/gen" -name '*.java')
dalvik-exchange --dex --min-sdk-version=26 --output="$OUT/classes.dex" "$OUT/classes"
(cd "$OUT" && aapt add raw.apk classes.dex >/dev/null)
zipalign -f -p 4 "$OUT/raw.apk" "$OUT/aligned.apk"
apksigner sign --min-sdk-version 29 --ks "$KEYSTORE" --ks-pass env:KEYPASS --out ../public/ledger-snap.apk "$OUT/aligned.apk"
rm -f ../public/ledger-snap.apk.idsig
apksigner verify --min-sdk-version 29 --print-certs ../public/ledger-snap.apk | grep -v "^WARNING"
ls -l ../public/ledger-snap.apk
