//! What the child of an import writes to standard output: a four byte big-endian length, that many
//! bytes of JSON `{"dropped":[...]}`, then the payload.
//!
//! The child has read a file from somebody else, so the reader here trusts nothing it says.

use serde::{Deserialize, Serialize};

use crate::error::OfficeError;

/// The most entries `dropped` may hold, and the most bytes one `feature` key may have. The list is
/// stored with the job and shown to the person.
const MAX_DROPPED: usize = 64;
const MAX_FEATURE_BYTES: usize = 64;
const MAX_HEADER_BYTES: usize = 16_384;

/// Something a file has that the import left out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dropped {
    /// A fixed key the client translates, such as `charts`. ASCII letters and digits.
    pub feature: String,
    pub count: u64,
}

impl Dropped {
    #[must_use]
    pub fn new(feature: &str, count: u64) -> Self {
        Self {
            feature: feature.to_owned(),
            count,
        }
    }

    fn is_valid(&self) -> bool {
        !self.feature.is_empty()
            && self.feature.len() <= MAX_FEATURE_BYTES
            && self
                .feature
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric())
    }
}

/// The child's answer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ImportPayload {
    pub dropped: Vec<Dropped>,
    /// Opaque to the job; the importer of the format reads it.
    pub payload: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Header {
    dropped: Vec<Dropped>,
}

impl ImportPayload {
    /// The bytes the child writes.
    ///
    /// # Errors
    ///
    /// [`OfficeError::Internal`] for a `dropped` list the reader would refuse.
    pub fn encode(&self) -> Result<Vec<u8>, OfficeError> {
        check(&self.dropped)?;
        let header = serde_json::to_vec(&Header {
            dropped: self.dropped.clone(),
        })
        .map_err(|error| OfficeError::Internal(error.to_string()))?;
        let length = u32::try_from(header.len()).map_err(|_| malformed())?;
        let mut bytes = Vec::with_capacity(4 + header.len() + self.payload.len());
        bytes.extend_from_slice(&length.to_be_bytes());
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(&self.payload);
        Ok(bytes)
    }

    /// Reads what [`Self::encode`] wrote.
    ///
    /// # Errors
    ///
    /// [`OfficeError::Internal`] for anything else: the child is our own program.
    pub fn decode(mut bytes: Vec<u8>) -> Result<Self, OfficeError> {
        let (length, rest) = bytes.split_first_chunk::<4>().ok_or_else(malformed)?;
        let length = usize::try_from(u32::from_be_bytes(*length)).map_err(|_| malformed())?;
        if length > MAX_HEADER_BYTES {
            return Err(malformed());
        }
        let header = rest.get(..length).ok_or_else(malformed)?;
        let header: Header = serde_json::from_slice(header).map_err(|_| malformed())?;
        check(&header.dropped)?;
        bytes.drain(..4 + length);
        Ok(Self {
            dropped: header.dropped,
            payload: bytes,
        })
    }
}

fn check(dropped: &[Dropped]) -> Result<(), OfficeError> {
    if dropped.len() > MAX_DROPPED || !dropped.iter().all(Dropped::is_valid) {
        return Err(malformed());
    }
    Ok(())
}

fn malformed() -> OfficeError {
    OfficeError::Internal("the office child answered a malformed payload".to_owned())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn a_payload_round_trips() {
        let answer = ImportPayload {
            dropped: vec![Dropped::new("charts", 3)],
            payload: vec![0, 1, 2, 255],
        };
        assert_eq!(
            ImportPayload::decode(answer.encode().unwrap()).unwrap(),
            answer
        );
        let empty = ImportPayload::default();
        assert_eq!(
            ImportPayload::decode(empty.encode().unwrap()).unwrap(),
            empty
        );
    }

    #[test]
    fn what_is_no_payload_is_refused() {
        let mut long_header = 20_000_u32.to_be_bytes().to_vec();
        long_header.resize(20_004, b' ');
        for bytes in [
            Vec::new(),
            vec![0, 0],
            vec![0, 0, 0, 9, b'{'],
            vec![255, 255, 255, 255],
            [&[0, 0, 0, 2][..], b"{}"].concat(),
            long_header,
        ] {
            assert!(ImportPayload::decode(bytes).is_err());
        }
        for dropped in [
            vec![Dropped::new("a b", 1)],
            vec![Dropped::new("", 1)],
            vec![Dropped::new(&"a".repeat(65), 1)],
            vec![Dropped::new("charts", 1); 65],
        ] {
            let answer = ImportPayload {
                dropped,
                payload: Vec::new(),
            };
            assert!(answer.encode().is_err());
            // The reader refuses it too, whatever wrote it.
            let header = serde_json::to_vec(&Header {
                dropped: answer.dropped,
            })
            .unwrap();
            let mut bytes = u32::try_from(header.len()).unwrap().to_be_bytes().to_vec();
            bytes.extend_from_slice(&header);
            assert!(ImportPayload::decode(bytes).is_err());
        }
    }
}
