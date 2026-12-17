//! Narrows a sniffed WebM or MP4 to its audio-only type, so a voice recording keeps `audio/webm`
//! or `audio/mp4`. The walk reads only the first [`MEDIA_PROBE_BYTES`] bytes, at most
//! [`MAX_ELEMENTS`] elements or boxes per level, with checked arithmetic and `get` for every read.
//! Hostile bytes stop the walk and keep the base type. They never panic.

use super::{MEDIA_PROBE_BYTES, detect_file};

/// Elements or boxes read per level before the walk gives up and keeps the base type.
const MAX_ELEMENTS: usize = 64;

// EBML element IDs, length marker bits included.
const EBML_SEGMENT: u32 = 0x1853_8067;
const EBML_CLUSTER: u32 = 0x1F43_B675;
const EBML_TRACKS: u32 = 0x1654_AE6B;
const EBML_TRACK_ENTRY: u32 = 0xAE;
const EBML_TRACK_TYPE: u32 = 0x83;
/// The Matroska `TrackType` value for audio.
const TRACK_TYPE_AUDIO: u64 = 2;

// MP4 box types.
const MOOV: [u8; 4] = *b"moov";
const TRAK: [u8; 4] = *b"trak";
const MDIA: [u8; 4] = *b"mdia";
const HDLR: [u8; 4] = *b"hdlr";
const MDAT: [u8; 4] = *b"mdat";
const MOOF: [u8; 4] = *b"moof";

/// Returns the media type of an upload from its first bytes.
///
/// It starts from [`detect_file`]. A `video/webm` whose Tracks element lies wholly inside the
/// probe and lists only audio tracks becomes `audio/webm`. A `video/mp4` whose `moov` lies wholly
/// inside the probe and whose tracks all have a `soun` handler becomes `audio/mp4`. Every other
/// answer keeps the base type. The result is `None` exactly when [`detect_file`] returns `None`.
#[must_use]
pub fn detect_upload(probe: &[u8]) -> Option<&'static str> {
    let probe = probe.get(..MEDIA_PROBE_BYTES.min(probe.len()))?;
    match detect_file(probe)? {
        "video/webm" if webm_is_audio_only(probe) => Some("audio/webm"),
        "video/mp4" if mp4_is_audio_only(probe) => Some("audio/mp4"),
        base => Some(base),
    }
}

/// An EBML element header read at some offset.
struct EbmlHead {
    id: u32,
    /// Offset of the first payload byte.
    body: usize,
    /// Payload size, or `None` for the reserved all-ones size, which means unknown.
    size: Option<u64>,
}

fn ebml_head(data: &[u8], pos: usize) -> Option<EbmlHead> {
    let rest = data.get(pos..)?;
    let (raw_id, id_len) = vint(rest)?;
    if id_len > 4 {
        return None;
    }
    let (raw_size, size_len) = vint(rest.get(id_len..)?)?;
    // A size vint keeps 7 value bits per length byte; all of them set means unknown.
    let all_ones = (1_u64 << (7 * size_len)) - 1;
    let value = raw_size & all_ones;
    Some(EbmlHead {
        id: u32::try_from(raw_id).ok()?,
        body: pos.checked_add(id_len)?.checked_add(size_len)?,
        size: (value != all_ones).then_some(value),
    })
}

/// Reads one EBML variable-length integer from the start of `bytes`. Returns the raw value, length
/// marker included, and the length in bytes. A first byte of zero has no valid length.
fn vint(bytes: &[u8]) -> Option<(u64, usize)> {
    let first = *bytes.first()?;
    let len = usize::try_from(first.leading_zeros())
        .ok()?
        .checked_add(1)?;
    if len > 8 {
        return None;
    }
    let raw = bytes
        .get(..len)?
        .iter()
        .fold(0_u64, |acc, &byte| (acc << 8) | u64::from(byte));
    Some((raw, len))
}

/// The offset just past an element's payload, when its size is known and the element ends by
/// `limit`.
fn ebml_end(head: &EbmlHead, limit: usize) -> Option<usize> {
    let size = usize::try_from(head.size?).ok()?;
    head.body.checked_add(size).filter(|&end| end <= limit)
}

fn webm_is_audio_only(probe: &[u8]) -> bool {
    // The EBML header comes first. Skip it to reach the Segment.
    let mut pos = 0;
    for _ in 0..MAX_ELEMENTS {
        let Some(head) = ebml_head(probe, pos) else {
            return false;
        };
        if head.id == EBML_SEGMENT {
            return segment_tracks_are_audio_only(probe, head.body);
        }
        let Some(end) = ebml_end(&head, probe.len()) else {
            return false;
        };
        pos = end;
    }
    false
}

/// Walks the children of a Segment, whose own size is not used, up to its Tracks element. A
/// Cluster before Tracks, an unknown size, or an element past the probe ends the walk.
fn segment_tracks_are_audio_only(probe: &[u8], body: usize) -> bool {
    let mut pos = body;
    for _ in 0..MAX_ELEMENTS {
        let Some(head) = ebml_head(probe, pos) else {
            return false;
        };
        if head.id == EBML_CLUSTER {
            return false;
        }
        let Some(end) = ebml_end(&head, probe.len()) else {
            return false;
        };
        if head.id == EBML_TRACKS {
            return probe.get(head.body..end).is_some_and(tracks_are_audio_only);
        }
        pos = end;
    }
    false
}

/// True when a Tracks body holds at least one TrackEntry and every TrackEntry is audio.
fn tracks_are_audio_only(tracks: &[u8]) -> bool {
    let mut pos = 0;
    let mut found = false;
    for _ in 0..MAX_ELEMENTS {
        if pos == tracks.len() {
            return found;
        }
        let Some(head) = ebml_head(tracks, pos) else {
            return false;
        };
        let Some(end) = ebml_end(&head, tracks.len()) else {
            return false;
        };
        if head.id == EBML_TRACK_ENTRY {
            let Some(entry) = tracks.get(head.body..end) else {
                return false;
            };
            if track_type(entry) != Some(TRACK_TYPE_AUDIO) {
                return false;
            }
            found = true;
        }
        pos = end;
    }
    pos == tracks.len() && found
}

/// The value of the first TrackType child of one TrackEntry body, looking at no more than
/// [`MAX_ELEMENTS`] children.
fn track_type(entry: &[u8]) -> Option<u64> {
    let mut pos = 0;
    for _ in 0..MAX_ELEMENTS {
        let head = ebml_head(entry, pos)?;
        let end = ebml_end(&head, entry.len())?;
        if head.id == EBML_TRACK_TYPE {
            return uint(entry.get(head.body..end)?);
        }
        pos = end;
    }
    None
}

/// A big-endian unsigned integer of one to eight bytes.
fn uint(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || bytes.len() > 8 {
        return None;
    }
    Some(
        bytes
            .iter()
            .fold(0_u64, |acc, &byte| (acc << 8) | u64::from(byte)),
    )
}

/// An MP4 box header read at some offset.
struct BoxHead {
    kind: [u8; 4],
    /// Offset of the first byte after the header.
    body: usize,
    /// Offset just past the box.
    end: usize,
}

/// Reads the box header at `pos`. A size of 0 (the box runs to the end of the file), a size
/// smaller than its own header, and a size that overflows all yield `None`.
fn box_head(data: &[u8], pos: usize) -> Option<BoxHead> {
    let rest = data.get(pos..)?;
    let kind: [u8; 4] = rest.get(4..8)?.try_into().ok()?;
    let (header_len, size) = match u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) {
        1 => {
            let large = u64::from_be_bytes(rest.get(8..16)?.try_into().ok()?);
            if large < 16 {
                return None;
            }
            (16, usize::try_from(large).ok()?)
        }
        0 | 2..=7 => return None,
        small => (8, usize::try_from(small).ok()?),
    };
    Some(BoxHead {
        kind,
        body: pos.checked_add(header_len)?,
        end: pos.checked_add(size)?,
    })
}

fn mp4_is_audio_only(probe: &[u8]) -> bool {
    let mut pos = 0;
    for _ in 0..MAX_ELEMENTS {
        let Some(head) = box_head(probe, pos) else {
            return false;
        };
        match head.kind {
            MOOV => {
                return probe
                    .get(head.body..head.end)
                    .is_some_and(moov_is_audio_only);
            }
            // Media data or a fragment before `moov` leaves the track types out of the probe.
            MDAT | MOOF => return false,
            _ => pos = head.end,
        }
    }
    false
}

/// True when a moov body holds at least one trak and every trak's handler is `soun`.
fn moov_is_audio_only(moov: &[u8]) -> bool {
    let mut pos = 0;
    let mut found = false;
    for _ in 0..MAX_ELEMENTS {
        if pos == moov.len() {
            return found;
        }
        let Some(head) = box_head(moov, pos) else {
            return false;
        };
        if head.kind == TRAK {
            let Some(trak) = moov.get(head.body..head.end) else {
                return false;
            };
            if !trak_is_soun(trak) {
                return false;
            }
            found = true;
        }
        pos = head.end;
    }
    pos == moov.len() && found
}

/// True when the trak's first mdia holds an hdlr whose handler type is `soun`.
fn trak_is_soun(trak: &[u8]) -> bool {
    child_body(trak, MDIA)
        .and_then(|mdia| child_body(mdia, HDLR))
        // The hdlr body is version and flags (4 bytes), pre_defined (4 bytes), then handler_type.
        .is_some_and(|hdlr| hdlr.get(8..12) == Some(b"soun".as_slice()))
}

/// The body of the first child box of type `kind`, looking at no more than [`MAX_ELEMENTS`]
/// boxes.
fn child_body(data: &[u8], kind: [u8; 4]) -> Option<&[u8]> {
    let mut pos = 0;
    for _ in 0..MAX_ELEMENTS {
        let head = box_head(data, pos)?;
        if head.kind == kind {
            return data.get(head.body..head.end);
        }
        pos = head.end;
    }
    None
}

#[cfg(test)]
mod tests;
