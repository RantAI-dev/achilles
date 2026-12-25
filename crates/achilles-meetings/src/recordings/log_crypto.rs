//! Sealing of raw recording log objects, and the key each recording derives from the master key.
//! Everything that touches the cipher library is in this file, so the library can be swapped here.

use std::fmt;

use base64ct::{Base64, Encoding};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, digest, hkdf};
use uuid::Uuid;

/// The largest sealed object. Whoever records an object refuses a larger one, and so does the table.
pub const MAX_SEALED_LOG_OBJECT_BYTES: usize = 64 * 1024 * 1024;

/// The largest plaintext [`seal_log_object`] takes. Sealed, it is the largest object.
pub const MAX_LOG_OBJECT_BYTES: usize = MAX_SEALED_LOG_OBJECT_BYTES - HEADER_BYTES - TAG_BYTES;

/// How many objects one recording may have. Every object is sealed with a random 96-bit nonce under
/// the one key of its recording, and random nonces are safe for up to 2^32 seals under one key. This
/// limit stays 2^18 times below that. Whoever records an object counts and refuses the next one.
pub const MAX_LOG_OBJECTS_PER_RECORDING: u32 = 16_384;

const MAGIC: &[u8; 8] = b"ACHLOGE1";
const HEADER_BYTES: usize = MAGIC.len() + aead::NONCE_LEN;
const TAG_BYTES: usize = 16;
const KEY_BYTES: usize = 32;
const KEY_INFO: &[u8] = b"achilles/recording-log/v1";

/// The log key was derived from another master key than the one this process holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("the master key of this recording log is not available")]
pub struct KeyMissing;

/// Why [`LogKeyring::from_base64`] refused the configured master key. It never holds the value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum LogKeyConfigError {
    #[error("ACHILLES_RECORDING_LOG_KEY: must be base64 in the standard alphabet, with padding")]
    NotBase64,
    #[error("ACHILLES_RECORDING_LOG_KEY: must be the base64 of exactly 32 bytes")]
    WrongLength,
}

/// The random source of the operating system failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("the random source of the operating system failed")]
pub struct RandomSourceError;

/// Why [`seal_log_object`] refused an object.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SealError {
    #[error("the log object is larger than the limit")]
    TooLarge,
    #[error(transparent)]
    RandomSource(#[from] RandomSourceError),
    #[error("the cipher refused the log object")]
    Cipher,
}

/// Why [`open_log_object`] refused an object.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum OpenError {
    #[error("not a sealed log object")]
    NotSealed,
    #[error("the sealed log object is truncated")]
    Truncated,
    #[error("the sealed log object is larger than the limit")]
    TooLarge,
    /// A changed byte, another key, or another recording, fence or position.
    #[error("the sealed log object does not open")]
    Rejected,
}

/// The master key of this process. Its `Debug` shows no byte, and it has no `Display` or `Serialize`.
pub struct LogKeyring {
    master_key: [u8; KEY_BYTES],
    master_key_id: String,
}

/// The key of one recording. Its `Debug` shows no byte, and it has no `Display` or `Serialize`.
pub struct LogKey([u8; KEY_BYTES]);

impl fmt::Debug for LogKeyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LogKeyring(..)")
    }
}

impl fmt::Debug for LogKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LogKey(..)")
    }
}

impl LogKey {
    /// Takes the key that [`LogKey::expose_raw_bytes`] gave. The two exist so that a parent process
    /// can hand the key of one recording to a child over a pipe. The bytes never go into a log line,
    /// a command line or a database row.
    #[must_use]
    pub fn from_raw_bytes(bytes: [u8; KEY_BYTES]) -> Self {
        Self(bytes)
    }

    /// The key itself, for the pipe to a child process only: see [`LogKey::from_raw_bytes`].
    #[must_use]
    pub fn expose_raw_bytes(&self) -> &[u8; KEY_BYTES] {
        &self.0
    }
}

impl LogKeyring {
    #[must_use]
    pub fn new(master_key: [u8; KEY_BYTES]) -> Self {
        let hash = digest::digest(&digest::SHA256, &master_key);
        let master_key_id = hash
            .as_ref()
            .iter()
            .take(4)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Self {
            master_key,
            master_key_id,
        }
    }

    /// Reads the master key from the text of `ACHILLES_RECORDING_LOG_KEY`: base64 of exactly 32 bytes,
    /// in the standard alphabet (`+` and `/`) with `=` padding.
    pub fn from_base64(text: &str) -> Result<Self, LogKeyConfigError> {
        let bytes = Base64::decode_vec(text).map_err(|_| LogKeyConfigError::NotBase64)?;
        let master_key = bytes
            .try_into()
            .map_err(|_| LogKeyConfigError::WrongLength)?;
        Ok(Self::new(master_key))
    }

    /// The first 8 hex characters of SHA-256 of the master key.
    #[must_use]
    pub fn master_key_id(&self) -> &str {
        &self.master_key_id
    }

    /// A new salt for the key of one recording.
    pub fn new_salt(&self) -> Result<[u8; KEY_BYTES], RandomSourceError> {
        random_bytes()
    }

    /// The key of a recording. `master_key_id` is the one stored beside `salt`.
    pub fn log_key(
        &self,
        recording_id: Uuid,
        salt: &[u8; KEY_BYTES],
        master_key_id: &str,
    ) -> Result<LogKey, KeyMissing> {
        if master_key_id != self.master_key_id {
            return Err(KeyMissing);
        }
        let mut key = [0; KEY_BYTES];
        let info = [KEY_INFO, recording_id.as_bytes()];
        // HKDF fails only for an output above 8160 bytes.
        hkdf_sha256(&self.master_key, salt, &info, &mut key).map_err(|_| KeyMissing)?;
        Ok(LogKey(key))
    }
}

fn random_bytes<const N: usize>() -> Result<[u8; N], RandomSourceError> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| RandomSourceError)?;
    Ok(bytes)
}

struct OutputLen(usize);

impl hkdf::KeyType for OutputLen {
    fn len(&self) -> usize {
        self.0
    }
}

/// `info` is the concatenation of its parts.
fn hkdf_sha256(
    ikm: &[u8],
    salt: &[u8],
    info: &[&[u8]],
    out: &mut [u8],
) -> Result<(), ring::error::Unspecified> {
    hkdf::Salt::new(hkdf::HKDF_SHA256, salt)
        .extract(ikm)
        .expand(info, OutputLen(out.len()))?
        .fill(out)
}

fn cipher(key: &LogKey) -> Result<aead::LessSafeKey, ring::error::Unspecified> {
    aead::UnboundKey::new(&aead::AES_256_GCM, &key.0).map(aead::LessSafeKey::new)
}

fn associated_data(recording_id: Uuid, fence: u64, seq: u32) -> aead::Aad<Vec<u8>> {
    let parts: [&[u8]; 4] = [
        MAGIC,
        recording_id.as_bytes(),
        &fence.to_be_bytes(),
        &seq.to_be_bytes(),
    ];
    aead::Aad::from(parts.concat())
}

/// Seals one log object. The recording, the fence and the position are bound to it, so it opens
/// only in the place it was sealed for.
pub fn seal_log_object(
    key: &LogKey,
    recording_id: Uuid,
    fence: u64,
    seq: u32,
    plain: &[u8],
) -> Result<Vec<u8>, SealError> {
    seal_with_nonce(key, recording_id, fence, seq, plain, random_bytes()?)
}

/// Private, because two objects sealed with one nonce under one key give up their secrecy. Only
/// [`seal_log_object`], with a new random nonce, and the test of the fixed example call it.
fn seal_with_nonce(
    key: &LogKey,
    recording_id: Uuid,
    fence: u64,
    seq: u32,
    plain: &[u8],
    nonce: [u8; aead::NONCE_LEN],
) -> Result<Vec<u8>, SealError> {
    if plain.len() > MAX_LOG_OBJECT_BYTES {
        return Err(SealError::TooLarge);
    }
    let mut stored = Vec::with_capacity(HEADER_BYTES + plain.len() + TAG_BYTES);
    stored.extend_from_slice(MAGIC);
    stored.extend_from_slice(&nonce);
    stored.extend_from_slice(plain);
    let (_, body) = stored.split_at_mut(HEADER_BYTES);
    let tag = cipher(key)
        .and_then(|cipher| {
            cipher.seal_in_place_separate_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                associated_data(recording_id, fence, seq),
                body,
            )
        })
        .map_err(|_| SealError::Cipher)?;
    stored.extend_from_slice(tag.as_ref());
    Ok(stored)
}

/// Opens what [`seal_log_object`] returned for the same recording, fence and position.
pub fn open_log_object(
    key: &LogKey,
    recording_id: Uuid,
    fence: u64,
    seq: u32,
    stored: &[u8],
) -> Result<Vec<u8>, OpenError> {
    let rest = stored.strip_prefix(MAGIC).ok_or(OpenError::NotSealed)?;
    let (nonce, body) = rest.split_first_chunk().ok_or(OpenError::Truncated)?;
    let plain_len = body
        .len()
        .checked_sub(TAG_BYTES)
        .ok_or(OpenError::Truncated)?;
    if plain_len > MAX_LOG_OBJECT_BYTES {
        return Err(OpenError::TooLarge);
    }
    let mut plain = body.to_vec();
    cipher(key)
        .and_then(|cipher| {
            cipher
                .open_in_place(
                    aead::Nonce::assume_unique_for_key(*nonce),
                    associated_data(recording_id, fence, seq),
                    &mut plain,
                )
                .map(|_| ())
        })
        .map_err(|_| OpenError::Rejected)?;
    plain.truncate(plain_len);
    Ok(plain)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    const RECORDING: Uuid = Uuid::from_u128(0x0190_f1b2_7c3d_7a4e_8b5c_6d7e_8f90_1234);
    const OTHER_RECORDING: Uuid = Uuid::from_u128(0x0190_f1b2_7c3d_7a4e_8b5c_6d7e_8f90_1235);
    const SALT: [u8; 32] = counting_from(0xa0);
    const PLAINTEXT: &[u8] = b"one log object";

    const fn counting_from(first: u8) -> [u8; 32] {
        let mut bytes = [0; 32];
        let mut i = 0;
        while i < bytes.len() {
            #[allow(clippy::cast_possible_truncation, reason = "i is below 32")]
            {
                bytes[i] = first + i as u8;
            }
            i += 1;
        }
        bytes
    }

    fn unhex(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    fn keyring() -> LogKeyring {
        LogKeyring::new(counting_from(0))
    }

    fn key_of(keyring: &LogKeyring, recording_id: Uuid) -> LogKey {
        keyring
            .log_key(recording_id, &SALT, keyring.master_key_id())
            .unwrap()
    }

    fn sealed(key: &LogKey) -> Vec<u8> {
        seal_log_object(key, RECORDING, 7, 42, PLAINTEXT).unwrap()
    }

    #[test]
    fn a_master_key_is_read_from_padded_standard_base64() {
        // These 32 bytes give both characters that the URL alphabet spells differently.
        let master_key = counting_from(0xdf);
        let text = Base64::encode_string(&master_key);
        assert!(text.contains(['+', '/']) && text.ends_with('='), "{text}");
        let keyring = LogKeyring::from_base64(&text).unwrap();
        assert_eq!(
            keyring.master_key_id(),
            LogKeyring::new(master_key).master_key_id()
        );
    }

    #[test]
    fn a_bad_master_key_text_is_refused_without_showing_it() {
        let good = Base64::encode_string(&counting_from(0xdf));
        let cases = [
            (String::new(), LogKeyConfigError::WrongLength),
            (
                Base64::encode_string(&[0xdf; 31]),
                LogKeyConfigError::WrongLength,
            ),
            (
                Base64::encode_string(&[0xdf; 33]),
                LogKeyConfigError::WrongLength,
            ),
            (
                Base64::encode_string(&[0xdf; 64]),
                LogKeyConfigError::WrongLength,
            ),
            (good.replace(['+', '/'], "_"), LogKeyConfigError::NotBase64),
            (
                good.trim_end_matches('=').to_owned(),
                LogKeyConfigError::NotBase64,
            ),
            (format!("{good}\n"), LogKeyConfigError::NotBase64),
            ("not base64 at all".to_owned(), LogKeyConfigError::NotBase64),
        ];
        for (text, expected) in cases {
            let error = LogKeyring::from_base64(&text).unwrap_err();
            assert_eq!(error, expected);
            let shown = format!("{error} {error:?}");
            assert!(shown.contains("ACHILLES_RECORDING_LOG_KEY"), "{shown}");
            assert!(
                text.is_empty() || !shown.contains(text.trim_end()),
                "{shown}"
            );
        }
    }

    #[test]
    fn hkdf_matches_the_sha256_vectors_of_rfc_5869() {
        let range = |from: u8, to: u8| (from..=to).collect::<Vec<u8>>();
        let cases = [
            (
                vec![0x0b; 22],
                range(0x00, 0x0c),
                range(0xf0, 0xf9),
                "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
            ),
            (
                range(0x00, 0x4f),
                range(0x60, 0xaf),
                range(0xb0, 0xff),
                "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c\
                 59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71\
                 cc30c58179ec3e87c14c01d5c1f3434f1d87",
            ),
            (
                vec![0x0b; 22],
                Vec::new(),
                Vec::new(),
                "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
            ),
        ];
        for (ikm, salt, info, okm) in cases {
            let expected = unhex(okm);
            let mut whole = vec![0; expected.len()];
            hkdf_sha256(&ikm, &salt, &[&info], &mut whole).unwrap();
            assert_eq!(whole, expected);

            // `log_key` passes the info in two parts.
            let (head, tail) = info.split_at(info.len() / 2);
            let mut in_parts = vec![0; expected.len()];
            hkdf_sha256(&ikm, &salt, &[head, tail], &mut in_parts).unwrap();
            assert_eq!(in_parts, expected);
        }
    }

    /// The files and the values come from Python's `cryptography`, so a second implementation holds
    /// the derivation and the stored form.
    #[test]
    fn the_example_of_another_implementation_matches_both_ways() {
        const MASTER_KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
        const KEY_SALT: &str = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";
        const LOG_KEY: &str = "eff2f9e9a6d87d28027cc50dd52fdc362b3cf4f32a2c3818a8138b063ec52d08";
        const NONCE: &str = "404142434445464748494a4b";
        let recording_id = Uuid::from_u128(0x019b_5000_0000_7000_8000_0000_0000_0001);
        let plain = include_bytes!("../../tests/fixtures/recording_log/plain.mlog").as_slice();
        let sealed = include_bytes!("../../tests/fixtures/recording_log/sealed.mlog").as_slice();
        assert_eq!((plain.len(), sealed.len()), (714, 750));

        let keyring = LogKeyring::new(unhex(MASTER_KEY).try_into().unwrap());
        assert_eq!(keyring.master_key_id(), "630dcd29");
        let salt = unhex(KEY_SALT).try_into().unwrap();
        let key = keyring.log_key(recording_id, &salt, "630dcd29").unwrap();
        assert_eq!(key.expose_raw_bytes().as_slice(), unhex(LOG_KEY));

        let opened = open_log_object(&key, recording_id, 7, 3, sealed).unwrap();
        assert!(opened == plain, "the opened object differs from plain.mlog");
        let nonce = unhex(NONCE).try_into().unwrap();
        let again = seal_with_nonce(&key, recording_id, 7, 3, plain, nonce).unwrap();
        assert!(
            again == sealed,
            "the sealed object differs from sealed.mlog"
        );
    }

    #[test]
    fn a_key_handed_over_as_bytes_opens_the_same_objects() {
        let key = key_of(&keyring(), RECORDING);
        let handed_over = LogKey::from_raw_bytes(*key.expose_raw_bytes());
        let opened = open_log_object(&handed_over, RECORDING, 7, 42, &sealed(&key));
        assert_eq!(opened.unwrap(), PLAINTEXT);
    }

    #[test]
    fn a_sealed_object_opens_again_in_the_documented_form() {
        let key = key_of(&keyring(), RECORDING);
        for plaintext in [PLAINTEXT, b"".as_slice()] {
            let stored = seal_log_object(&key, RECORDING, 7, 42, plaintext).unwrap();
            assert_eq!(stored[..8], *b"ACHLOGE1");
            assert_eq!(stored.len(), 8 + 12 + plaintext.len() + 16);
            let opened = open_log_object(&key, RECORDING, 7, 42, &stored).unwrap();
            assert_eq!(opened, plaintext);
        }
    }

    #[test]
    fn an_object_does_not_open_for_another_recording_fence_or_position() {
        let key = key_of(&keyring(), RECORDING);
        let stored = sealed(&key);
        for (recording_id, fence, seq) in [
            (OTHER_RECORDING, 7, 42),
            (RECORDING, 8, 42),
            (RECORDING, 7 | 1 << 32, 42),
            (RECORDING, 7, 43),
            (RECORDING, 42, 7),
        ] {
            assert_eq!(
                open_log_object(&key, recording_id, fence, seq, &stored),
                Err(OpenError::Rejected),
                "{recording_id} {fence} {seq}"
            );
        }
    }

    #[test]
    fn the_key_of_another_recording_or_another_salt_opens_nothing() {
        let keyring = keyring();
        let stored = sealed(&key_of(&keyring, RECORDING));
        let other_salt = keyring
            .log_key(RECORDING, &counting_from(0xa1), keyring.master_key_id())
            .unwrap();
        for key in [key_of(&keyring, OTHER_RECORDING), other_salt] {
            assert_eq!(
                open_log_object(&key, RECORDING, 7, 42, &stored),
                Err(OpenError::Rejected)
            );
        }
    }

    #[test]
    fn a_flipped_byte_anywhere_fails() {
        let key = key_of(&keyring(), RECORDING);
        let stored = sealed(&key);
        for i in 0..stored.len() {
            let mut changed = stored.clone();
            changed[i] ^= 1;
            assert!(
                open_log_object(&key, RECORDING, 7, 42, &changed).is_err(),
                "byte {i}"
            );
        }
        assert!(open_log_object(&key, RECORDING, 7, 42, &stored).is_ok());
    }

    #[test]
    fn two_seals_of_the_same_object_differ() {
        let key = key_of(&keyring(), RECORDING);
        let (first, second) = (sealed(&key), sealed(&key));
        assert_ne!(first[8..20], second[8..20], "the nonce is used twice");
        assert_ne!(first[20..], second[20..]);
    }

    #[test]
    fn two_salts_differ() {
        let keyring = keyring();
        assert_ne!(keyring.new_salt().unwrap(), keyring.new_salt().unwrap());
    }

    #[test]
    fn another_master_key_does_not_open_an_object_with_the_right_salt() {
        let stored = sealed(&key_of(&keyring(), RECORDING));
        let other = LogKeyring::new(counting_from(1));
        assert_ne!(other.master_key_id(), keyring().master_key_id());
        assert_eq!(
            open_log_object(&key_of(&other, RECORDING), RECORDING, 7, 42, &stored),
            Err(OpenError::Rejected)
        );
    }

    #[test]
    fn a_master_key_id_of_another_keyring_answers_key_missing() {
        let keyring = keyring();
        let other = LogKeyring::new(counting_from(1));
        for id in [other.master_key_id(), "", &keyring.master_key_id()[..7]] {
            assert_eq!(
                keyring.log_key(RECORDING, &SALT, id).err(),
                Some(KeyMissing)
            );
        }
        assert!(
            keyring
                .log_key(RECORDING, &SALT, keyring.master_key_id())
                .is_ok()
        );
    }

    #[test]
    fn an_object_above_the_size_limit_is_refused() {
        let key = key_of(&keyring(), RECORDING);
        let mut plaintext = vec![0; MAX_LOG_OBJECT_BYTES + 1];
        assert_eq!(
            seal_log_object(&key, RECORDING, 7, 42, &plaintext),
            Err(SealError::TooLarge)
        );

        plaintext.pop();
        let mut stored = seal_log_object(&key, RECORDING, 7, 42, &plaintext).unwrap();
        assert_eq!(stored.len(), MAX_SEALED_LOG_OBJECT_BYTES);
        assert!(open_log_object(&key, RECORDING, 7, 42, &stored).unwrap() == plaintext);
        stored.push(0);
        assert_eq!(
            open_log_object(&key, RECORDING, 7, 42, &stored),
            Err(OpenError::TooLarge)
        );
    }

    #[test]
    fn a_truncated_or_mislabelled_object_is_an_error() {
        let key = key_of(&keyring(), RECORDING);
        let stored = sealed(&key);
        for len in 0..stored.len() {
            let expected = match len {
                0..8 => OpenError::NotSealed,
                8..36 => OpenError::Truncated,
                _ => OpenError::Rejected,
            };
            assert_eq!(
                open_log_object(&key, RECORDING, 7, 42, &stored[..len]),
                Err(expected),
                "{len} bytes"
            );
        }

        let mut mislabelled = stored;
        mislabelled[..8].copy_from_slice(b"ACHLOG01");
        assert_eq!(
            open_log_object(&key, RECORDING, 7, 42, &mislabelled),
            Err(OpenError::NotSealed)
        );
    }

    /// `check::<T, _>` is ambiguous, and so does not compile, when `T` implements the trait.
    macro_rules! assert_not_impl {
        ($trait:path: $($type:ty),+) => {{
            trait Ambiguous<A> {
                fn check() {}
            }
            impl<T: ?Sized> Ambiguous<()> for T {}
            impl<T: ?Sized + $trait> Ambiguous<u8> for T {}
            $(<$type as Ambiguous<_>>::check();)+
        }};
    }

    #[test]
    fn the_debug_output_holds_no_key() {
        let master_key = counting_from(0xc0);
        let keyring = LogKeyring::new(master_key);
        let key = key_of(&keyring, RECORDING);
        assert_eq!(format!("{key:?}"), "LogKey(..)");
        for (printed, bytes) in [
            (format!("{key:?} {key:#?}"), key.expose_raw_bytes()),
            (format!("{keyring:?} {keyring:#?}"), &master_key),
        ] {
            let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
            assert!(!printed.to_lowercase().contains(&hex));
            assert!(!printed.contains(&Base64::encode_string(bytes)));
            assert!(!printed.contains(&format!("{bytes:?}")));
        }
    }

    #[test]
    fn the_keys_have_no_display_and_no_serialize() {
        assert_not_impl!(std::fmt::Display: LogKey, LogKeyring);
        assert_not_impl!(serde::Serialize: LogKey, LogKeyring);
    }
}
