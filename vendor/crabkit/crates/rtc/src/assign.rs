//! Which announced track an m-line of the publisher's offer publishes.
//!
//! The rules, for the m-lines that have no track yet and the tracks and backup
//! codecs that still wait, sound and pictures apart:
//!
//! 1. The msid track id that was announced decides. When two m-lines of an offer
//!    have the same one, the first gets the track. That only touches the
//!    sender's own media.
//! 2. One m-line and one track are left: they belong together.
//! 3. The m-lines that send a number of layers go with the tracks announced
//!    with that number, when only one assignment is possible.
//! 4. As many m-lines as tracks are left: they go together in order, as long as
//!    no number of layers speaks against it. Clients announce a track and add
//!    its m-line in one step, but wait for the answer to the announcement when
//!    it asks for packet trailer features. So the order does not count when a
//!    track without them was announced after one with them.
//! 5. Otherwise nothing is assigned. The log says so once per m-line, and the
//!    m-line stays as it is in the answer.
//!
//! An m-line that has a track by any of the rules 1 to 4 gets the settings of that
//! track in the answer, pauses in silence and RED included, also when its id was
//! not announced.
//!
//! The rules run when an offer or an announcement arrives: while a client reconnects,
//! an offer may come before the announcement of its track. What was assigned
//! stays, only an id overrules it. A track is bound later, once str0m reports
//! the m-line, which it does when the connection is up (`match_unbound_media`).
//!
//! The m-line of a refused announcement looks like that of any other track. So
//! rules 2 to 4 rest for its kind until the second offer after the refusal: by
//! then the client has taken the m-line out. For a client that keeps it, an
//! m-line that is new while they rest and nothing of its kind waits is marked as
//! the refused one, and rules 2 to 4 pass it over for as long as it has its id.
//!
//! In doubt nothing is marked. After a resume an offer may come before the
//! announcement of its track, so a resume ends the marking until the next
//! refusal. What stays open: the m-line of a refused announcement that is offered
//! first after a resume, before the refusal, or while a track waits is not marked,
//! and can take a track that waits after the second offer.

use crabkit_proto as pb;
use crabkit_sfu::Codec;
use str0m::media::{MediaKind, Mid};

use crate::state::{Participant, PendingTrack, TrackKey};

/// A publisher m-line that sends and has no track yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnboundMedia {
    pub mid: Mid,
    pub kind: MediaKind,
    /// msid track id in the last offer
    pub cid: String,
    /// layers it sends, each as a stream of its own (`a=rid`), at least one
    pub layers: usize,
    /// str0m reported it: it can be bound
    pub reported: bool,
    pub takes: Option<Awaited>,
    /// the log said that its track is not clear
    pub logged: bool,
    /// it belongs to a refused announcement: only an id gives it a track
    pub refused: bool,
}

/// What an [`UnboundMedia`] publishes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Awaited {
    /// the pending track with this sid
    Track(String),
    /// the pending backup codec: (cid, track)
    Backup(String, TrackKey),
}

impl UnboundMedia {
    pub fn new(mid: Mid, kind: MediaKind, cid: String, layers: usize) -> Self {
        Self { mid, kind, cid, layers: layers.max(1), reported: false, takes: None, logged: false, refused: false }
    }
}

impl PendingTrack {
    /// Whether the client announced `cid` for this track or one of its codecs.
    fn has_cid(&self, cid: &str) -> bool {
        !cid.is_empty() && (self.cid == cid || self.info.codecs.iter().any(|c| c.cid == cid))
    }

    /// The layers the client announced; `None` for a codec that may send several
    /// in one stream.
    fn layers(&self) -> Option<usize> {
        let codec = self.info.codecs.first()?;
        (!Codec::from_mime(&codec.mime_type).is_svc()).then(|| codec.layers.len().max(1))
    }
}

impl Participant {
    /// An offer was accepted: `offered` are its m-lines that send and have no
    /// track. Those that were waiting keep what is known of them and their
    /// place before the new ones.
    pub fn media_offered(&mut self, mut offered: Vec<UnboundMedia>) {
        // the rest ends with the second offer
        let rests = |k: usize, kind| self.marks[k] && self.refused[k] > 1 && self.waiting(kind).is_empty();
        let marks = [rests(0, MediaKind::Audio), rests(1, MediaKind::Video)];
        for m in &mut offered {
            if let Some(old) = self.unbound.iter().find(|old| old.mid == m.mid) {
                (m.reported, m.takes, m.logged) = (old.reported, old.takes.clone(), old.logged);
                m.refused = old.refused && old.cid == m.cid;
            } else {
                m.refused = marks[usize::from(m.kind == MediaKind::Video)];
            }
        }
        let place = |m: &UnboundMedia| self.unbound.iter().position(|old| old.mid == m.mid).unwrap_or(usize::MAX);
        offered.sort_by_key(place);
        self.unbound = offered;
        for left in &mut self.refused {
            *left = left.saturating_sub(1);
        }
        self.assign_media();
    }

    /// An announcement of this kind was refused.
    pub fn track_refused(&mut self, typ: pb::TrackType) {
        let kind = match typ {
            pb::TrackType::Audio => 0,
            pb::TrackType::Video => 1,
            pb::TrackType::Data => return,
        };
        (self.refused[kind], self.marks[kind]) = (2, true);
    }

    /// str0m reported the m-line `mid`, which sends. `cid` is asked for when no
    /// offer showed it.
    pub fn media_reported(&mut self, mid: Mid, kind: MediaKind, cid: impl FnOnce() -> String) {
        if let Some(m) = self.unbound.iter_mut().find(|m| m.mid == mid) {
            m.reported = true;
        } else {
            self.unbound.push(UnboundMedia { reported: true, ..UnboundMedia::new(mid, kind, cid(), 1) });
            self.assign_media();
        }
    }

    /// Run the rules at the top of this file.
    pub fn assign_media(&mut self) {
        let mut taken: Vec<Option<Awaited>> = Vec::new();
        for m in &self.unbound {
            let named = self.named(&m.cid).filter(|t| !taken.iter().flatten().any(|other| other == t));
            taken.push(named);
        }
        for (i, m) in self.unbound.iter().enumerate() {
            if let Some(t) = m.takes.as_ref().filter(|t| taken[i].is_none() && self.waits(t))
                && !taken.iter().flatten().any(|other| other == t)
            {
                taken[i] = Some(t.clone());
            }
        }
        for (kind, refused) in [(MediaKind::Audio, self.refused[0]), (MediaKind::Video, self.refused[1])] {
            let open = |i: &usize| taken[*i].is_none() && self.unbound[*i].kind == kind && !self.unbound[*i].refused;
            let lines: Vec<usize> = (0..taken.len()).filter(open).collect();
            let mut waiting = self.waiting(kind);
            waiting.retain(|(t, _)| !taken.iter().flatten().any(|other| other == t));
            if lines.is_empty() || waiting.is_empty() {
                continue;
            }
            let pairs = if refused > 0 {
                Vec::new()
            } else {
                let sent: Vec<usize> = lines.iter().map(|i| self.unbound[*i].layers).collect();
                let announced: Vec<Option<usize>> = waiting.iter().map(|(_, layers)| *layers).collect();
                let in_order = self.lines_follow(waiting.iter().map(|(t, _)| t));
                pair(&sent, &announced, in_order)
            };
            if pairs.is_empty() {
                let mut new = false;
                for i in &lines {
                    new |= !std::mem::replace(&mut self.unbound[*i].logged, true);
                }
                if new {
                    let (lines, tracks) = (lines.len(), waiting.len());
                    tracing::warn!(?kind, lines, tracks, "not clear which m-line publishes which track, they wait");
                }
            }
            for (line, track) in pairs {
                taken[lines[line]] = Some(waiting[track].0.clone());
            }
        }
        for (m, t) in self.unbound.iter_mut().zip(taken) {
            m.takes = t;
        }
    }

    /// The waiting backup codec or track announced as `cid`.
    fn named(&self, cid: &str) -> Option<Awaited> {
        let backup = self.pending_backups.iter().find(|(c, _)| c == cid);
        backup.map(|(c, key)| Awaited::Backup(c.clone(), *key)).or_else(|| {
            let track = self.pending_tracks.iter().find(|t| t.has_cid(cid));
            track.map(|t| Awaited::Track(t.info.sid.clone()))
        })
    }

    fn waits(&self, awaited: &Awaited) -> bool {
        match awaited {
            Awaited::Track(sid) => self.pending_tracks.iter().any(|t| t.info.sid == *sid),
            Awaited::Backup(cid, key) => self.pending_backups.iter().any(|(c, k)| c == cid && k == key),
        }
    }

    /// Whether the client added the m-lines of these in the order in which it
    /// announced them: those without packet trailer features come first. For a
    /// backup codec its place among the tracks is not known.
    fn lines_follow<'a>(&self, waiting: impl Iterator<Item = &'a Awaited>) -> bool {
        let trailer = |t: &Awaited| match t {
            Awaited::Track(sid) => self.pending_tracks.iter().find(|t| t.info.sid == *sid).map(|t| t.trailer),
            Awaited::Backup(..) => None,
        };
        waiting.map(trailer).collect::<Option<Vec<bool>>>().is_some_and(|trailers| trailers.is_sorted())
    }

    /// What waits for an m-line of this kind, in the order of the announcements,
    /// with the number of layers where it is known. Only pictures have backup
    /// codecs.
    fn waiting(&self, kind: MediaKind) -> Vec<(Awaited, Option<usize>)> {
        let typ = if kind == MediaKind::Audio { pb::TrackType::Audio } else { pb::TrackType::Video } as i32;
        let tracks = self.pending_tracks.iter().filter(|t| t.info.r#type == typ);
        let mut out: Vec<_> = tracks.map(|t| (Awaited::Track(t.info.sid.clone()), t.layers())).collect();
        if kind == MediaKind::Video {
            out.extend(self.pending_backups.iter().map(|(cid, key)| (Awaited::Backup(cid.clone(), *key), None)));
        }
        out
    }
}

/// Rules 2 to 4 on the layers the m-lines send and those announced for the
/// tracks (`None`: not known). Pairs of indexes, none when it is not clear.
fn pair(sent: &[usize], announced: &[Option<usize>], in_order: bool) -> Vec<(usize, usize)> {
    if sent.len() == 1 && announced.len() == 1 {
        return vec![(0, 0)];
    }
    let fits = |line: usize, track: usize| announced[track].is_none_or(|n| n == sent[line]);
    let by_layers = if sent.len() <= announced.len() {
        only_assignment(sent.len(), announced.len(), fits)
    } else {
        let swapped = only_assignment(announced.len(), sent.len(), |track, line| fits(line, track));
        swapped.map(|pairs| pairs.into_iter().map(|(track, line)| (line, track)).collect())
    };
    by_layers.unwrap_or_else(|| {
        let in_order = in_order && sent.len() == announced.len() && (0..sent.len()).all(|i| fits(i, i));
        if in_order { (0..sent.len()).map(|i| (i, i)).collect() } else { Vec::new() }
    })
}

/// The one way to give each of `few` a partner of its own among `many`; `None`
/// when there is no way or a second one. Where everybody left has two partners
/// or more, one way can always be turned into another.
fn only_assignment(few: usize, many: usize, fits: impl Fn(usize, usize) -> bool) -> Option<Vec<(usize, usize)>> {
    let (mut few, mut many): (Vec<usize>, Vec<usize>) = ((0..few).collect(), (0..many).collect());
    let mut out = Vec::new();
    while !few.is_empty() {
        let (at, partner) = few.iter().enumerate().find_map(|(at, f)| {
            let mut partners = many.iter().copied().filter(|m| fits(*f, *m));
            let first = partners.next()?;
            partners.next().is_none().then_some((at, first))
        })?;
        many.retain(|m| *m != partner);
        out.push((few.remove(at), partner));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::pair;

    #[test]
    fn layers_count_when_they_leave_one_way() {
        let known = |n: &[usize]| n.iter().copied().map(Some).collect::<Vec<_>>();
        type Case<'a> = (&'a [usize], Vec<Option<usize>>, &'a [(usize, usize)]);
        let cases: [Case; 13] = [
            // alone, whatever the layers
            (&[1], known(&[3]), &[(0, 0)]),
            // as many of both: the layers, else the order that fits them
            (&[1, 3], known(&[3, 1]), &[(0, 1), (1, 0)]),
            (&[1, 2, 3], known(&[3, 2, 1]), &[(0, 2), (1, 1), (2, 0)]),
            (&[3, 1, 1], known(&[3, 1, 1]), &[(0, 0), (1, 1), (2, 2)]),
            (&[1, 3, 1], known(&[3, 1, 1]), &[]),
            (&[1, 1], known(&[3, 1]), &[]),
            // one side has more: only the layers
            (&[1], known(&[3, 1]), &[(0, 1)]),
            (&[1], known(&[1, 1]), &[]),
            (&[1, 3], known(&[3]), &[(1, 0)]),
            (&[1, 1], known(&[1]), &[]),
            // a track whose layers are not known fits every m-line
            (&[1, 3], vec![None, Some(1)], &[(0, 1), (1, 0)]),
            (&[1, 3], vec![None, None], &[(0, 0), (1, 1)]),
            (&[1, 3], vec![None], &[]),
        ];
        for (sent, announced, want) in cases {
            let mut pairs = pair(sent, &announced, true);
            pairs.sort_unstable();
            assert_eq!(pairs, want, "{sent:?} {announced:?}");
        }
        assert!(pair(&[1, 1], &known(&[1, 1]), false).is_empty(), "the order is not known");
    }
}
