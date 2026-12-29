#!/usr/bin/env bash
# Regenerates the synthetic PEC signature fixtures in src-tauri/tests/fixtures/pec/.
# Keys and certificates are test-only. Existing files are kept: delete a file
# (or the whole directory) to have it generated again.
#
# OPENSSL=/path/to/openssl overrides the binary (needs the `cms` command).
set -euo pipefail

OPENSSL="${OPENSSL:-openssl}"
OUT="$(cd "$(dirname "$0")/.." && pwd)/src-tauri/tests/fixtures/pec"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"
cd "$OUT"

# ---------------------------------------------------------------------------
# CA tree
#   root-ca "PEC Test Root"
#   ├─ intermediate-ca  O=Agenzia per l'Italia Digitale, CN=AgID CA1 TEST
#   │  ├─ provider          RSA-2048, SAN posta-certificata@pec.example.it
#   │  ├─ provider-p256     P-256,    same SAN
#   │  ├─ provider-p384     P-384,    same SAN
#   │  ├─ provider-p521     P-521,    same SAN (unsupported curve)
#   │  └─ provider-expired  RSA-2048, same SAN, valid 2023-01-01 -> 2024-01-01
#   └─ test-ca          O=Test CA, CN=Test CA (not the PEC providers' CA)
#      └─ other             RSA-2048, SAN mario@example.it
# ---------------------------------------------------------------------------

# `openssl ca` is used because it sets exact validity dates on every version.
cat > "$WORK/ca.cnf" <<CNF
[ca]
default_ca = test_ca
[test_ca]
database = $WORK/index.txt
new_certs_dir = $WORK
rand_serial = yes
default_md = sha256
policy = any
unique_subject = no
[any]
organizationName = optional
commonName = supplied
[req]
distinguished_name = dn
[dn]
[root_ext]
basicConstraints = critical, CA:true
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[intermediate_ext]
basicConstraints = critical, CA:true, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[provider_ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = emailProtection
subjectAltName = email:posta-certificata@pec.example.it
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[other_ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = emailProtection
subjectAltName = email:mario@example.it
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
CNF
: > "$WORK/index.txt"

# issue <name> <subject> <extension section> <key type> <start> <end> [issuer name; empty = self-signed]
# key type: rsa | P-256 | P-521
issue() {
  local name="$1" subject="$2" ext="$3" keytype="$4" start="$5" end="$6" issuer="${7:-}"
  if [ "$keytype" = rsa ]; then
    "$OPENSSL" genrsa -out "$name.key" 2048 2>/dev/null
  else
    "$OPENSSL" genpkey -algorithm EC -pkeyopt "ec_paramgen_curve:$keytype" -out "$name.key"
  fi
  "$OPENSSL" req -new -config "$WORK/ca.cnf" -key "$name.key" -subj "$subject" -out "$WORK/$name.csr"
  local signer=(-selfsign -keyfile "$name.key")
  if [ -n "$issuer" ]; then
    signer=(-cert "$issuer.pem" -keyfile "$issuer.key")
  fi
  "$OPENSSL" ca -config "$WORK/ca.cnf" -batch -notext -preserveDN "${signer[@]}" \
    -startdate "$start" -enddate "$end" \
    -extensions "$ext" -in "$WORK/$name.csr" -out "$WORK/$name.pem" 2>"$WORK/ca.log" ||
    { cat "$WORK/ca.log" >&2; exit 1; }
  cp "$WORK/$name.pem" "$name.pem"
}

FROM=20200101000000Z
TO=20450101000000Z
TREE="root-ca intermediate-ca provider provider-p256 provider-p384 provider-p521 provider-expired test-ca other"
CHAIN_EXTRA="other-agid provider-testca fake-root forged-intermediate-ca forged-provider"
tree_complete=true
for name in $TREE; do
  [ -f "$name.key" ] && [ -f "$name.pem" ] || tree_complete=false
done
if [ "$tree_complete" = false ]; then
  # The tree is issued as a whole: a partial leftover (e.g. from a run that
  # failed midway) must not mix keys of two generations. Everything signed by
  # the old tree is stale too.
  for name in $TREE; do rm -f "$name.key" "$name.pem"; done
  rm -f ./*-signed.der ./detached-*.der envelope.eml
  issue root-ca "/CN=PEC Test Root" root_ext rsa "$FROM" "$TO"
  issue intermediate-ca "/O=Agenzia per l'Italia Digitale/CN=AgID CA1 TEST" intermediate_ext rsa "$FROM" "$TO" root-ca
  issue provider "/O=Test Provider S.p.A./CN=Test Provider" provider_ext rsa "$FROM" "$TO" intermediate-ca
  issue provider-p256 "/O=Test Provider S.p.A./CN=Test Provider P-256" provider_ext P-256 "$FROM" "$TO" intermediate-ca
  issue provider-p384 "/O=Test Provider S.p.A./CN=Test Provider P-384" provider_ext P-384 "$FROM" "$TO" intermediate-ca
  issue provider-p521 "/O=Test Provider S.p.A./CN=Test Provider P-521" provider_ext P-521 "$FROM" "$TO" intermediate-ca
  issue provider-expired "/O=Test Provider S.p.A./CN=Test Provider Expired" provider_ext rsa \
    20230101000000Z 20240101000000Z intermediate-ca
  issue test-ca "/O=Test CA/CN=Test CA" intermediate_ext rsa "$FROM" "$TO" root-ca
  issue other "/CN=Mario Rossi" other_ext rsa "$FROM" "$TO" test-ca
  # The chain fixtures and the test trust list below were issued by the old tree.
  for name in $CHAIN_EXTRA; do rm -f "$name.key" "$name.pem"; done
  rm -f tsl-test.xml
fi

# ---------------------------------------------------------------------------
# Chain fixtures for the provider check (pec::chain), issued as one group
#   intermediate-ca ─ other-agid       RSA-2048, SAN mario@example.it
#   test-ca         ─ provider-testca  RSA-2048, SAN posta-certificata@pec.example.it
#   fake-root "PEC Test Root" (same name as root-ca, another key)
#   └─ forged-intermediate-ca  same subject as intermediate-ca
#      └─ forged-provider      SAN posta-certificata@pec.example.it
# ---------------------------------------------------------------------------
extra_complete=true
for name in $CHAIN_EXTRA; do
  [ -f "$name.key" ] && [ -f "$name.pem" ] || extra_complete=false
done
if [ "$extra_complete" = false ]; then
  for name in $CHAIN_EXTRA; do rm -f "$name.key" "$name.pem"; done
  issue other-agid "/CN=Mario Rossi" other_ext rsa "$FROM" "$TO" intermediate-ca
  issue provider-testca "/O=Other Provider S.p.A./CN=Other Provider" provider_ext rsa "$FROM" "$TO" test-ca
  issue fake-root "/CN=PEC Test Root" root_ext rsa "$FROM" "$TO"
  issue forged-intermediate-ca "/O=Agenzia per l'Italia Digitale/CN=AgID CA1 TEST" intermediate_ext rsa \
    "$FROM" "$TO" fake-root
  issue forged-provider "/O=Forged Provider S.p.A./CN=Forged Provider" provider_ext rsa "$FROM" "$TO" \
    forged-intermediate-ca
fi

# Self-issued CA "Loop CA": the chain tests derive from it many same-name,
# same-key CAs (re-signed with loop-ca.key) to bound the path search.
if [ ! -f loop-ca.pem ] || [ ! -f loop-ca.key ]; then
  rm -f loop-ca.pem loop-ca.key
  issue loop-ca "/CN=Loop CA" root_ext rsa "$FROM" "$TO"
fi

# ---------------------------------------------------------------------------
# Minimal trust list (pec::trust_list): the test root as a CA/QC service, the
# second intermediate as a TSA service (must be ignored), a CA/PKC history
# instance without certificates, and the intermediate in the list's own
# signature (not a service, must be ignored). Namespaced like TSL-IT.
# ---------------------------------------------------------------------------
pem_b64() { grep -v -- '-----' "$1" | tr -d '\n'; }
if [ ! -f tsl-test.xml ]; then
  cat > tsl-test.xml <<XML
<?xml version="1.0" encoding="UTF-8"?>
<tsl:TrustServiceStatusList xmlns:tsl="http://uri.etsi.org/02231/v2#" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
  <tsl:TrustServiceProviderList>
    <tsl:TrustServiceProvider>
      <tsl:TSPServices>
        <tsl:TSPService>
          <tsl:ServiceInformation>
            <tsl:ServiceTypeIdentifier>http://uri.etsi.org/TrstSvc/Svctype/CA/QC</tsl:ServiceTypeIdentifier>
            <tsl:ServiceDigitalIdentity>
              <tsl:DigitalId>
                <tsl:X509Certificate>
$(pem_b64 root-ca.pem | fold -w 64)
                </tsl:X509Certificate>
              </tsl:DigitalId>
            </tsl:ServiceDigitalIdentity>
          </tsl:ServiceInformation>
          <tsl:ServiceHistory>
            <tsl:ServiceHistoryInstance>
              <tsl:ServiceTypeIdentifier>http://uri.etsi.org/TrstSvc/Svctype/CA/PKC</tsl:ServiceTypeIdentifier>
              <tsl:ServiceDigitalIdentity>
                <tsl:DigitalId><tsl:X509SKI>AAAA</tsl:X509SKI></tsl:DigitalId>
              </tsl:ServiceDigitalIdentity>
            </tsl:ServiceHistoryInstance>
          </tsl:ServiceHistory>
        </tsl:TSPService>
        <tsl:TSPService>
          <tsl:ServiceInformation>
            <tsl:ServiceTypeIdentifier>http://uri.etsi.org/TrstSvc/Svctype/TSA</tsl:ServiceTypeIdentifier>
            <tsl:ServiceDigitalIdentity>
              <tsl:DigitalId>
                <tsl:X509Certificate>$(pem_b64 test-ca.pem)</tsl:X509Certificate>
              </tsl:DigitalId>
            </tsl:ServiceDigitalIdentity>
          </tsl:ServiceInformation>
        </tsl:TSPService>
      </tsl:TSPServices>
    </tsl:TrustServiceProvider>
  </tsl:TrustServiceProviderList>
  <ds:Signature>
    <ds:KeyInfo><ds:X509Data><ds:X509Certificate>$(pem_b64 intermediate-ca.pem)</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
  </ds:Signature>
</tsl:TrustServiceStatusList>
XML
fi

# ---------------------------------------------------------------------------
# BER signatures (indefinite lengths, as produced by 3 of 5 PEC providers)
# ---------------------------------------------------------------------------

[ -f content.txt ] || printf 'Content-Type: text/plain; charset=us-ascii\r\n\r\nMessaggio di posta certificata di prova.\r\n' > content.txt

# With -stream -outform DER, OpenSSL emits BER and carries the content inside as
# a constructed OCTET STRING, even without -nodetach.
if [ ! -f stream-signed.der ]; then
  "$OPENSSL" cms -sign -binary -stream -outform DER -md sha256 \
    -signer provider.pem -inkey provider.key -certfile intermediate-ca.pem \
    -in content.txt -out "$WORK/stream-signed.der"
  if ! "$OPENSSL" asn1parse -inform DER -in "$WORK/stream-signed.der" | grep 'l=inf' >/dev/null; then
    echo "error: stream-signed.der has no indefinite lengths" >&2
    exit 1
  fi
  cp "$WORK/stream-signed.der" stream-signed.der
fi

# ---------------------------------------------------------------------------
# Synthetic envelope and DETACHED signatures over its signed part
# ---------------------------------------------------------------------------

# The signed part of envelope.eml, byte for byte (CRLF): a multipart/mixed with
# the text, daticert.xml and the original message, as a PEC envelope carries.
if [ ! -f envelope-signed-part.eml ]; then
  rm -f ./detached-*.der envelope.eml
  printf '%s\r\n' \
    'Content-Type: multipart/mixed; boundary="mixed-boundary"' \
    '' \
    '--mixed-boundary' \
    'Content-Type: text/plain; charset=UTF-8' \
    'Content-Transfer-Encoding: 8bit' \
    '' \
    'Messaggio di posta certificata di prova.' \
    '--mixed-boundary' \
    'Content-Type: application/xml; name="daticert.xml"' \
    'Content-Disposition: inline; filename="daticert.xml"' \
    '' \
    '<?xml version="1.0" encoding="UTF-8"?>' \
    '<postacert tipo="posta-certificata" errore="nessuno"><intestazione><mittente>mario@pec.example.it</mittente></intestazione></postacert>' \
    '--mixed-boundary' \
    'Content-Type: message/rfc822; name="postacert.eml"' \
    'Content-Disposition: inline; filename="postacert.eml"' \
    '' \
    'From: mario@pec.example.it' \
    'To: anna@pec.example.it' \
    'Subject: Prova' \
    '' \
    'Corpo del messaggio originale.' \
    '--mixed-boundary--' > envelope-signed-part.eml
fi

# sign <output> <signer> <extra openssl cms args...>
sign() {
  local out="$1" signer="$2"
  shift 2
  [ -f "$out" ] && return 0
  "$OPENSSL" cms -sign -binary -outform DER -signer "$signer.pem" -inkey "$signer.key" \
    -certfile intermediate-ca.pem -in envelope-signed-part.eml -out "$WORK/$out" "$@"
  "$OPENSSL" cms -verify -binary -noverify -inform DER -in "$WORK/$out" \
    -content envelope-signed-part.eml -out /dev/null 2>/dev/null ||
    { echo "error: $out does not verify" >&2; exit 1; }
  cp "$WORK/$out" "$out"
}

sign detached-rsa-sha256.der provider -md sha256
sign detached-rsa-sha512.der provider -md sha512
# Signer identified by SubjectKeyIdentifier instead of issuer + serial.
sign detached-rsa-keyid.der provider -md sha256 -keyid
# sha1 digestAlgorithm: the base the Rust tests patch into the mixed
# sha1/sha256WithRSAEncryption case one real provider uses.
sign detached-rsa-sha1.der provider -md sha1
sign detached-rsa-pss.der provider -md sha256 -keyopt rsa_padding_mode:pss
sign detached-p256.der provider-p256 -md sha256
sign detached-p384.der provider-p384 -md sha384
# SHA-1 is shorter than half of P-384's field: the verifier must pad it.
sign detached-p384-sha1.der provider-p384 -md sha1
sign detached-p521.der provider-p521 -md sha512
sign detached-other.der other -md sha256

# BER detached signature (indefinite lengths, as 3 of 5 providers send). With
# -stream, OpenSSL always embeds the content, so the eContent [0] element is cut
# out afterwards: its parent encapContentInfo has an indefinite length, so no
# length field changes.
if [ ! -f detached-rsa-sha256-ber.der ]; then
  "$OPENSSL" cms -sign -binary -stream -outform DER -md sha256 \
    -signer provider.pem -inkey provider.key -certfile intermediate-ca.pem \
    -in envelope-signed-part.eml -out "$WORK/attached-ber.der"
  dump="$("$OPENSSL" asn1parse -inform DER -in "$WORK/attached-ber.der")"
  # eContent: the first indefinite [0] at depth 4 (inside encapContentInfo);
  # it ends where encapContentInfo's own end-of-contents begins.
  start="$(printf '%s\n' "$dump" | awk -F: '/d=4 +hl=2 l=inf +cons: cont \[ 0 \]/ { print $1 + 0; exit }')"
  end="$(printf '%s\n' "$dump" | awk -F: -v s="$start" '$1 + 0 > s + 0 && /d=4 +hl=2 l= +0 prim: EOC/ { print $1 + 0; exit }')"
  [ -n "$start" ] && [ -n "$end" ] || { echo "error: eContent not found in BER signature" >&2; exit 1; }
  { head -c "$start" "$WORK/attached-ber.der"; tail -c "+$((end + 1))" "$WORK/attached-ber.der"; } > "$WORK/detached-ber.der"
  "$OPENSSL" asn1parse -inform DER -in "$WORK/detached-ber.der" | grep 'l=inf' >/dev/null ||
    { echo "error: detached BER signature has no indefinite lengths" >&2; exit 1; }
  "$OPENSSL" cms -verify -binary -noverify -inform DER -in "$WORK/detached-ber.der" \
    -content envelope-signed-part.eml -out /dev/null 2>/dev/null ||
    { echo "error: detached BER signature does not verify" >&2; exit 1; }
  cp "$WORK/detached-ber.der" detached-rsa-sha256-ber.der
fi

# The whole envelope (CRLF): multipart/signed around the signed part, signature
# = the BER one, as most real envelopes carry.
if [ ! -f envelope.eml ]; then
  {
    printf '%s\r\n' \
      'From: "Per conto di: mario@pec.example.it" <posta-certificata@pec.example.it>' \
      'To: anna@pec.example.it' \
      'Subject: POSTA CERTIFICATA: Prova' \
      'Date: Tue, 29 Dec 2026 10:00:00 +0100' \
      'Message-ID: <opec-test.1@pec.example.it>' \
      'MIME-Version: 1.0' \
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="signed-boundary"' \
      '' \
      'This is an S/MIME signed message' \
      '' \
      '--signed-boundary'
    cat envelope-signed-part.eml
    printf '%s\r\n' \
      '' \
      '--signed-boundary' \
      'Content-Type: application/pkcs7-signature; name="smime.p7s"' \
      'Content-Transfer-Encoding: base64' \
      'Content-Disposition: attachment; filename="smime.p7s"' \
      ''
    "$OPENSSL" base64 -in detached-rsa-sha256-ber.der | sed 's/$/\r/'
    printf '%s\r\n' '' '--signed-boundary--'
  } > envelope.eml
fi

echo "PEC fixtures ready in $OUT"
