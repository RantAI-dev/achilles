//! Self-signed ECDSA P-256 certificate for DTLS (RFC 5280), written out by hand.
//!
//! A WebRTC peer checks the fingerprint from the SDP and nothing else of the certificate
//! (RFC 8827, 6.5), so the names and dates are fixed.

use p256::ecdsa::signature::Signer;
use p256::ecdsa::{DerSignature, SigningKey};
use p256::elliptic_curve::Generate;
use p256::pkcs8::{EncodePrivateKey, EncodePublicKey};
use str0m_proto::crypto::dtls::DtlsCert;

const INTEGER: u8 = 0x02;
const BIT_STRING: u8 = 0x03;
const OCTET_STRING: u8 = 0x04;
const OID: u8 = 0x06;
const UTF8_STRING: u8 = 0x0c;
const UTC_TIME: u8 = 0x17;
const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
/// `[0]`, the version, and `[3]`, the extensions. Both are explicit tags.
const VERSION: u8 = 0xa0;
const EXTENSIONS: u8 = 0xa3;

const ECDSA_WITH_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
const BASIC_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x13];

/// One DER value: tag, length, content. The content must be shorter than 64 KiB.
fn der(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let content = parts.concat();
    debug_assert!(content.len() <= 0xffff);
    let mut out = vec![tag];
    match content.len() {
        len @ 0..=0x7f => out.push(len as u8),
        len @ 0x80..=0xff => out.extend([0x81, len as u8]),
        len => out.extend([0x82, (len >> 8) as u8, len as u8]),
    }
    out.extend(content);
    out
}

pub(crate) fn generate() -> Option<DtlsCert> {
    let key = SigningKey::try_generate().ok()?;

    // Firefox wants serials that differ between processes and machines. The first byte keeps
    // the number positive and without a leading zero, as DER asks.
    let mut serial = <[u8; 16]>::try_generate().ok()?;
    serial[0] = (serial[0] & 0x7f) | 0x40;

    let algorithm = der(SEQUENCE, &[&der(OID, &[ECDSA_WITH_SHA256])]);
    let attribute = der(
        SEQUENCE,
        &[&der(OID, &[COMMON_NAME]), &der(UTF8_STRING, &[b"DTLS Peer"])],
    );
    let name = der(SEQUENCE, &[&der(SET, &[&attribute])]);
    // UTCTime ends with 2049: RFC 5280 wants GeneralizedTime from 2050 on.
    let validity = der(
        SEQUENCE,
        &[
            &der(UTC_TIME, &[b"250101000000Z"]),
            &der(UTC_TIME, &[b"491231235959Z"]),
        ],
    );
    let public_key = key.verifying_key().to_public_key_der().ok()?;
    // An empty value says "not a CA", because DER leaves out the default.
    let not_a_ca = der(
        SEQUENCE,
        &[
            &der(OID, &[BASIC_CONSTRAINTS]),
            &der(OCTET_STRING, &[&der(SEQUENCE, &[])]),
        ],
    );

    let to_be_signed = der(
        SEQUENCE,
        &[
            &der(VERSION, &[&der(INTEGER, &[&[2]])]), // v3, needed for an extension
            &der(INTEGER, &[&serial]),
            &algorithm,
            &name,
            &validity,
            &name,
            public_key.as_bytes(),
            &der(EXTENSIONS, &[&der(SEQUENCE, &[&not_a_ca])]),
        ],
    );
    let signature: DerSignature = key.sign(&to_be_signed);
    let certificate = der(
        SEQUENCE,
        &[
            &to_be_signed,
            &algorithm,
            &der(BIT_STRING, &[&[0], signature.as_bytes()]),
        ],
    );

    Some(DtlsCert {
        certificate,
        private_key: key.to_pkcs8_der().ok()?.as_bytes().to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::VerifyingKey;
    use p256::pkcs8::{DecodePrivateKey, DecodePublicKey};
    use str0m_proto::crypto::DtlsVersion;
    use str0m_proto::crypto::dtls::{DtlsInstance, DtlsOutput};
    use x509_cert::Certificate;
    use x509_cert::der::{Decode, Encode};

    use super::generate;

    #[test]
    fn certificate_parses_and_has_the_expected_fields() {
        let der = generate().unwrap().certificate;
        let cert = Certificate::from_der(&der).unwrap();
        // The parser accepts DER only, so equal bytes mean that no field is encoded differently.
        assert_eq!(cert.to_der().unwrap(), der);

        let tbs = cert.tbs_certificate();
        assert_eq!(tbs.version(), x509_cert::Version::V3);
        assert_eq!(tbs.issuer(), tbs.subject());
        assert_eq!(tbs.subject().to_string(), "CN=DTLS Peer");
        assert_eq!(tbs.signature(), cert.signature_algorithm());
        assert_eq!(tbs.signature().oid.to_string(), "1.2.840.10045.4.3.2");
        assert!(tbs.signature().parameters.is_none());
        let serial = tbs.serial_number().as_bytes();
        assert!(serial.len() == 16 && (0x40..0x80).contains(&serial[0]));
        let validity = tbs.validity();
        assert_eq!(validity.not_before.to_string(), "2025-01-01T00:00:00Z");
        assert_eq!(validity.not_after.to_string(), "2049-12-31T23:59:59Z");

        let extensions = tbs.extensions().unwrap();
        assert_eq!(extensions.len(), 1);
        let constraints =
            x509_cert::ext::pkix::BasicConstraints::from_der(extensions[0].extn_value.as_bytes());
        assert!(!constraints.unwrap().ca);
    }

    #[test]
    fn key_belongs_to_the_certificate_and_signs_it() {
        let made = generate().unwrap();
        let cert = Certificate::from_der(&made.certificate).unwrap();
        let tbs = cert.tbs_certificate();
        let spki = tbs.subject_public_key_info().to_der().unwrap();
        let public = VerifyingKey::from_public_key_der(&spki).unwrap();
        let private = p256::ecdsa::SigningKey::from_pkcs8_der(&made.private_key).unwrap();
        assert_eq!(private.verifying_key(), &public);

        let signature =
            p256::ecdsa::Signature::from_der(cert.signature().as_bytes().unwrap()).unwrap();
        public.verify(&tbs.to_der().unwrap(), &signature).unwrap();
        assert!(public.verify(b"something else", &signature).is_err());
    }

    #[test]
    fn two_certificates_differ_in_serial_and_key() {
        let [a, b] = [(); 2].map(|_| generate().unwrap());
        assert_ne!(a.private_key, b.private_key);
        let serial = |der: &[u8]| {
            let cert = Certificate::from_der(der).unwrap();
            cert.tbs_certificate().serial_number().clone()
        };
        assert_ne!(serial(&a.certificate), serial(&b.certificate));
    }

    /// Passes the packets of `from` to `to`, and collects what str0m reads from the events.
    fn pump(
        from: &mut dyn DtlsInstance,
        to: &mut dyn DtlsInstance,
        connected: &mut bool,
        peer_cert: &mut Vec<u8>,
    ) {
        let mut buf = [0; 2048];
        loop {
            match from.poll_output(&mut buf) {
                DtlsOutput::Packet(packet) => to.handle_packet(packet).unwrap(),
                DtlsOutput::PeerCert(cert) => *peer_cert = cert.to_vec(),
                DtlsOutput::Connected => *connected = true,
                DtlsOutput::Timeout(_) => return,
                _ => {}
            }
        }
    }

    #[test]
    fn handshake_shows_each_peer_the_fingerprint_of_the_other() {
        let provider = crate::default_provider();
        let fingerprint = |cert: &[u8]| provider.sha256_provider.sha256(cert);
        for version in [DtlsVersion::Dtls12, DtlsVersion::Dtls13] {
            let mut now = Instant::now();
            let certs = [(); 2].map(|_| provider.dtls_provider.generate_certificate().unwrap());
            let [mut a, mut b] = [0, 1].map(|i| {
                let dtls = provider.dtls_provider;
                dtls.new_dtls(&certs[i], now, version, None).unwrap()
            });
            a.set_active(true);
            b.set_active(false);
            let (mut connected, mut seen) = ([false; 2], [Vec::new(), Vec::new()]);
            for _ in 0..50 {
                a.handle_timeout(now).unwrap();
                b.handle_timeout(now).unwrap();
                pump(&mut *a, &mut *b, &mut connected[0], &mut seen[0]);
                pump(&mut *b, &mut *a, &mut connected[1], &mut seen[1]);
                now += Duration::from_millis(10);
            }
            assert_eq!(connected, [true; 2], "{version:?}");
            assert_eq!(fingerprint(&seen[0]), fingerprint(&certs[1].certificate));
            assert_eq!(fingerprint(&seen[1]), fingerprint(&certs[0].certificate));
        }
    }
}
