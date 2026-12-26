#!/usr/bin/env bash
set -euo pipefail

# Android release signing gate and post-build APK verifier used by
# .github/workflows/release.yml. Fails closed when signing secrets are missing
# or if the built APK is debug-signed, debuggable, or missing expected metadata.

usage() {
  echo "Usage:" >&2
  echo "  $0 prepare-keystore <output-keystore-path> <output-sha256-file>" >&2
  echo "  $0 verify-apk <apk-path> <expected-cert-sha256-file>" >&2
  echo "  $0 verify-aab <aab-path> <expected-cert-sha256-file>" >&2
  exit 2
}

normalize_hex() {
  tr '[:upper:]' '[:lower:]' | tr -cd '0-9a-f'
}

find_build_tool() {
  local tool="$1"
  if [ -n "${ANDROID_BUILD_TOOLS_DIR:-}" ] && [ -x "${ANDROID_BUILD_TOOLS_DIR}/${tool}" ]; then
    printf '%s\n' "${ANDROID_BUILD_TOOLS_DIR}/${tool}"
    return 0
  fi
  if command -v "$tool" >/dev/null 2>&1; then
    command -v "$tool"
    return 0
  fi
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [ -n "$sdk" ] && [ -d "$sdk/build-tools" ]; then
    local found
    found="$(find "$sdk/build-tools" -maxdepth 2 -type f -name "$tool" | sort -V | tail -1)"
    if [ -n "$found" ] && [ -x "$found" ]; then
      printf '%s\n' "$found"
      return 0
    fi
  fi
  echo "::error::Required Android SDK build tool not found: $tool (ANDROID_BUILD_TOOLS_DIR=${ANDROID_BUILD_TOOLS_DIR:-unset}, ANDROID_HOME=${sdk:-unset})" >&2
  exit 1
}

cmd_prepare_keystore() {
  local ks_out="${1:-}"
  local sha_out="${2:-}"
  [ -n "$ks_out" ] && [ -n "$sha_out" ] || usage

  local missing=()
  for v in ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS; do
    if [ -z "${!v:-}" ]; then
      missing+=("$v")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "::error::Missing required Android release signing secret(s): ${missing[*]}. Refusing to fall back to the Android debug signing key." >&2
    exit 1
  fi

  mkdir -p "$(dirname -- "$ks_out")" "$(dirname -- "$sha_out")"
  # Decode with strict mode; strip surrounding whitespace/newlines first so
  # multi-line base64 secrets decode identically across GNU/BSD base64.
  umask 077
  printf '%s' "$ANDROID_KEYSTORE_BASE64" | tr -d ' \t\r\n' | base64 -d > "$ks_out"
  chmod 600 "$ks_out"
  if [ ! -s "$ks_out" ]; then
    echo "::error::Decoded ANDROID_KEYSTORE_BASE64 produced an empty keystore file." >&2
    rm -f -- "$ks_out"
    exit 1
  fi

  local kt_out
  if ! kt_out="$(keytool -list -v -keystore "$ks_out" -alias "$ANDROID_KEY_ALIAS" -storepass:env ANDROID_KEYSTORE_PASSWORD 2>&1)"; then
    echo "::error::Failed to read alias '$ANDROID_KEY_ALIAS' from decoded Android release keystore (check ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS)." >&2
    rm -f -- "$ks_out"
    exit 1
  fi

  if grep -q "CN=Android Debug" <<<"$kt_out"; then
    echo "::error::Refusing to release with an Android Debug certificate (CN=Android Debug)." >&2
    rm -f -- "$ks_out"
    exit 1
  fi

  local cert_sha256
  cert_sha256="$(printf '%s\n' "$kt_out" | awk -F'SHA256:' '/SHA256:/ {print $2; exit}' | normalize_hex)"
  if [ "${#cert_sha256}" -ne 64 ]; then
    echo "::error::Could not extract 64-hex SHA-256 certificate fingerprint from release keystore alias '$ANDROID_KEY_ALIAS'." >&2
    rm -f -- "$ks_out"
    exit 1
  fi

  printf '%s\n' "$cert_sha256" > "$sha_out"
  echo "Prepared Android release keystore (alias=$ANDROID_KEY_ALIAS, cert sha256=${cert_sha256:0:12}...)"
}

cmd_verify_apk() {
  local apk="${1:-}"
  local sha_file="${2:-}"
  [ -n "$apk" ] && [ -n "$sha_file" ] || usage

  if [ ! -s "$apk" ]; then
    echo "::error::Signed APK not found or empty: $apk" >&2
    exit 1
  fi
  local expected_sha256
  expected_sha256="$(normalize_hex < "$sha_file")"
  if [ "${#expected_sha256}" -ne 64 ]; then
    echo "::error::Invalid expected cert SHA-256 file: $sha_file" >&2
    exit 1
  fi

  local apksigner aapt2
  apksigner="$(find_build_tool apksigner)"
  aapt2="$(find_build_tool aapt2)"

  local sig_out
  if ! sig_out="$("$apksigner" verify --verbose --print-certs "$apk" 2>&1)"; then
    echo "::error::apksigner verify failed for $apk:" >&2
    printf '%s\n' "$sig_out" >&2
    exit 1
  fi
  printf '%s\n' "$sig_out"

  if grep -q "CN=Android Debug" <<<"$sig_out"; then
    echo "::error::APK $apk is signed with CN=Android Debug; refusing release." >&2
    exit 1
  fi

  local actual_sha256
  # Match both apksigner <=36 ("Signer #1 certificate SHA-256 digest: ...")
  # and apksigner 37+ ("V2 Signer: certificate SHA-256 digest: ...",
  # "V3.0 Signer: certificate SHA-256 digest: ..."), while excluding public key lines.
  actual_sha256="$(printf '%s\n' "$sig_out" | awk -F'SHA-256 digest:' '/Signer( #[0-9]+|:) certificate SHA-256 digest:/ {print $2; exit}' | normalize_hex)"
  if [ "$actual_sha256" != "$expected_sha256" ]; then
    echo "::error::APK signing cert SHA-256 mismatch: got '${actual_sha256:-none}', expected '$expected_sha256'." >&2
    exit 1
  fi

  local badging manifest_tree
  badging="$("$aapt2" dump badging "$apk")"
  if ! grep -Fq "package: name='com.jerryfane.herdrup'" <<<"$badging"; then
    echo "::error::Unexpected Android package name in $apk" >&2
    printf '%s\n' "$badging" | head -5 >&2
    exit 1
  fi
  if grep -Fq "application-debuggable" <<<"$badging"; then
    echo "::error::Release APK $apk has application-debuggable set; refusing release." >&2
    exit 1
  fi
  for feat in android.hardware.camera android.hardware.camera.autofocus android.hardware.microphone; do
    if ! grep -Fq "uses-feature-not-required: name='${feat}'" <<<"$badging"; then
      echo "::error::Release APK $apk is missing optional uses-feature-not-required for ${feat}." >&2
      exit 1
    fi
    if grep -Fq "uses-feature: name='${feat}'" <<<"$badging"; then
      echo "::error::Release APK $apk declares ${feat} as required; Play would filter out devices without it." >&2
      exit 1
    fi
  done

  manifest_tree="$("$aapt2" dump xmltree "$apk" --file AndroidManifest.xml)"
  if ! grep -Fq "com.google.firebase.messaging.default_notification_icon" <<<"$manifest_tree"; then
    echo "::error::Release APK $apk is missing com.google.firebase.messaging.default_notification_icon meta-data." >&2
    exit 1
  fi
  if ! grep -Eq 'android:allowBackup(\(0x[0-9a-f]+\))?=(false|\(type 0x12\)0x0|"false")([[:space:]]|$)' <<<"$manifest_tree"; then
    echo "::error::Release APK $apk must set android:allowBackup=\"false\" so SSH keys are not backed up." >&2
    exit 1
  fi

  local zip_list
  zip_list="$(python3 -c 'import sys, zipfile; print("\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))' "$apk")"
  if ! grep -Fxq "lib/arm64-v8a/libmygoapp.so" <<<"$zip_list"; then
    echo "::error::Release APK $apk is missing lib/arm64-v8a/libmygoapp.so." >&2
    exit 1
  fi
  if ! grep -Eq '^res/.*ic_stat_notification\.png$' <<<"$zip_list"; then
    # AGP release resource optimization can shorten res/ paths (e.g. res/1A.png)
    # while keeping the resource table entry; check aapt2 dump resources via a
    # variable (not a pipe into grep -q, which would SIGPIPE under pipefail).
    local res_dump
    res_dump="$("$aapt2" dump resources "$apk")"
    if ! grep -Fq "drawable/ic_stat_notification" <<<"$res_dump"; then
      echo "::error::Release APK $apk is missing drawable/ic_stat_notification." >&2
      exit 1
    fi
  fi

  echo "Verified release APK $apk (com.jerryfane.herdrup, non-debuggable, cert sha256=${actual_sha256:0:12}..., notification icon present)"
}

cmd_verify_aab() {
  local aab="${1:-}"
  local sha_file="${2:-}"
  [ -n "$aab" ] && [ -n "$sha_file" ] || usage

  if [ ! -s "$aab" ]; then
    echo "::error::Signed AAB not found or empty: $aab" >&2
    exit 1
  fi
  local expected_sha256
  expected_sha256="$(normalize_hex < "$sha_file")"
  if [ "${#expected_sha256}" -ne 64 ]; then
    echo "::error::Invalid expected cert SHA-256 file: $sha_file" >&2
    exit 1
  fi

  local js_out
  if ! js_out="$(jarsigner -verify -verbose -certs "$aab" 2>&1)"; then
    echo "::error::jarsigner verify failed for $aab:" >&2
    printf '%s\n' "$js_out" >&2
    exit 1
  fi
  if ! grep -Fq "jar verified." <<<"$js_out"; then
    echo "::error::jarsigner did not report 'jar verified.' for $aab" >&2
    printf '%s\n' "$js_out" | tail -20 >&2
    exit 1
  fi
  if grep -Fqi "unsigned entries" <<<"$js_out"; then
    echo "::error::AAB $aab contains unsigned entries; refusing release." >&2
    printf '%s\n' "$js_out" | tail -20 >&2
    exit 1
  fi

  local cert_out
  if ! cert_out="$(keytool -printcert -jarfile "$aab" 2>&1)"; then
    echo "::error::keytool -printcert -jarfile failed for $aab:" >&2
    printf '%s\n' "$cert_out" >&2
    exit 1
  fi
  if grep -q "CN=Android Debug" <<<"$cert_out"; then
    echo "::error::AAB $aab is signed with CN=Android Debug; refusing release." >&2
    exit 1
  fi

  local actual_sha256
  actual_sha256="$(printf '%s\n' "$cert_out" | awk -F'SHA256:' '/SHA256:/ {print $2; exit}' | normalize_hex)"
  if [ "$actual_sha256" != "$expected_sha256" ]; then
    echo "::error::AAB signing cert SHA-256 mismatch: got '${actual_sha256:-none}', expected '$expected_sha256'." >&2
    exit 1
  fi

  local zip_list
  zip_list="$(python3 -c 'import sys, zipfile; print("\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))' "$aab")"
  if ! grep -Fxq "base/lib/arm64-v8a/libmygoapp.so" <<<"$zip_list"; then
    echo "::error::Release AAB $aab is missing base/lib/arm64-v8a/libmygoapp.so." >&2
    exit 1
  fi
  if ! grep -Fxq "base/manifest/AndroidManifest.xml" <<<"$zip_list"; then
    echo "::error::Release AAB $aab is missing base/manifest/AndroidManifest.xml." >&2
    exit 1
  fi
  if ! python3 -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); sys.exit(0 if any(i.filename == "BUNDLE-METADATA/com.android.tools.build.debugsymbols/arm64-v8a/libmygoapp.so.sym" and i.file_size > 0 for i in z.infolist()) else 1)' "$aab"; then
    echo "::error::Release AAB $aab is missing non-empty native debug symbols (BUNDLE-METADATA/com.android.tools.build.debugsymbols/arm64-v8a/libmygoapp.so.sym)." >&2
    exit 1
  fi

  echo "Verified release AAB $aab (upload key cert sha256=${actual_sha256:0:12}..., arm64-v8a + debug symbols present)"
}

case "${1:-}" in
  prepare-keystore) shift; cmd_prepare_keystore "$@" ;;
  verify-apk) shift; cmd_verify_apk "$@" ;;
  verify-aab) shift; cmd_verify_aab "$@" ;;
  *) usage ;;
esac
