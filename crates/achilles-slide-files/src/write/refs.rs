//! What a page being written refers to: pictures, links and the numbers of its objects.

use std::collections::BTreeMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::package_write::PackageWriter;
use achilles_office::ooxml::relationship::kind;
use achilles_slide_codec::deck::Deck;
use achilles_slide_codec::paint::Link;

use crate::{PictureFile, PictureKind};

/// What all pages of one file share.
pub(super) struct Shared<'a> {
    pub deck: &'a Deck,
    pub package: PackageWriter,
    pictures: &'a BTreeMap<String, PictureFile>,
    /// The part of each picture in use, by image id.
    pub media: BTreeMap<String, String>,
    /// The part of each slide, by page id.
    slides: BTreeMap<&'a str, String>,
    /// Objects and fills left out for want of a file.
    pub missing: u64,
    pub ungrouped: u64,
}

impl<'a> Shared<'a> {
    pub fn new(deck: &'a Deck, pictures: &'a BTreeMap<String, PictureFile>) -> Self {
        let slides = deck.slides.iter().enumerate();
        Self {
            deck,
            package: PackageWriter::new(),
            pictures,
            media: BTreeMap::new(),
            slides: slides
                .map(|(at, slide)| (slide.page.id.as_str(), slide_part(at)))
                .collect(),
            missing: 0,
            ungrouped: 0,
        }
    }

    /// Whether there is a file for this image.
    pub fn has_picture(&self, image: &str) -> bool {
        self.pictures.contains_key(image) && self.deck.images.contains_key(image)
    }

    /// The part of a picture that has a file.
    fn media_part(&mut self, image: &str) -> Option<String> {
        let kind = self.pictures.get(image)?.kind;
        let next = self.media.len() + 1;
        let extension = match kind {
            PictureKind::Png => "png",
            PictureKind::Jpeg => "jpeg",
            PictureKind::Gif => "gif",
        };
        let part = self.media.entry(image.to_owned());
        Some(
            part.or_insert_with(|| format!("/ppt/media/image{next}.{extension}"))
                .clone(),
        )
    }
}

pub(super) fn slide_part(at: usize) -> String {
    format!("/ppt/slides/slide{}.xml", at + 1)
}

/// One part that shows a page.
pub(super) struct PageRefs<'a, 'd> {
    pub shared: &'a mut Shared<'d>,
    pub part: String,
    /// What a slide number reads as on this page.
    pub number: String,
    /// Whether a link may go to a slide. Notes have one relationship to a slide, their own.
    pub jumps: bool,
    /// The last object id given; 1 is the root group.
    pub objects: u32,
    /// The relationship of each thing already linked, by its type and target. The type is part of
    /// the key because a relative address can be spelled like a part.
    linked: BTreeMap<(&'static str, String), String>,
}

impl<'a, 'd> PageRefs<'a, 'd> {
    pub fn new(shared: &'a mut Shared<'d>, part: String, number: String) -> Self {
        Self {
            shared,
            part,
            number,
            jumps: true,
            objects: 1,
            linked: BTreeMap::new(),
        }
    }

    pub fn next_object(&mut self) -> u32 {
        self.objects += 1;
        self.objects
    }

    /// The relationship to another part, of the type `name`.
    pub fn relate(&mut self, name: &str, target: &str) -> Result<String, OfficeError> {
        let package = &mut self.shared.package;
        package.relate(Some(&self.part), &kind(name), target)
    }

    /// The relationship to the picture `image`, or nothing and one more left out.
    pub fn picture(&mut self, image: &str) -> Result<Option<String>, OfficeError> {
        let found = self.shared.has_picture(image);
        let Some(part) = found.then(|| self.shared.media_part(image)).flatten() else {
            self.shared.missing += 1;
            return Ok(None);
        };
        self.related("image", part).map(Some)
    }

    /// The relationship and the action of a link; nothing for one that leads nowhere.
    pub fn hyperlink(
        &mut self,
        link: &Link,
    ) -> Result<Option<(String, Option<&'static str>)>, OfficeError> {
        let (name, target, action) = match link {
            Link::Href(href) => ("hyperlink", address(href), None),
            Link::Page(page) => match self.shared.slides.get(page.as_str()) {
                Some(part) if self.jumps => {
                    ("slide", part.clone(), Some("ppaction://hlinksldjump"))
                }
                _ => return Ok(None),
            },
        };
        Ok(Some((self.related(name, target)?, action)))
    }

    /// The one relationship of this page to `target`. An address is external, a part is not.
    fn related(&mut self, name: &'static str, target: String) -> Result<String, OfficeError> {
        let key = (name, target);
        if let Some(id) = self.linked.get(&key) {
            return Ok(id.clone());
        }
        let id = if name == "hyperlink" {
            let package = &mut self.shared.package;
            package.relate_external(Some(&self.part), &kind(name), &key.1)?
        } else {
            self.relate(name, &key.1)?
        };
        self.linked.insert(key, id.clone());
        Ok(id)
    }
}

/// A URL that passed the codec's rule, cleaned as that rule cleans it and written as a URI
/// reference. In a web address a `\` before the query is a `/`, as a browser reads it: encoded as
/// it stands, the link could lead to another host.
fn address(href: &str) -> String {
    let cleaned: String = href
        .trim_matches(|ch: char| ch <= ' ')
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect();
    let scheme = cleaned.split_once(':').map(|(scheme, _)| scheme);
    let web = scheme.is_some_and(|scheme| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    });
    let path_end = cleaned.find(['?', '#']).unwrap_or(cleaned.len());
    let mut written = String::with_capacity(cleaned.len());
    for (at, ch) in cleaned.char_indices() {
        match ch {
            '\\' if web && at < path_end => written.push('/'),
            ' ' | '"' | '<' | '>' | '\\' | '^' | '`' | '{' | '|' | '}' => {
                written.push_str(&format!("%{:02X}", u32::from(ch)));
            }
            other => written.push(other),
        }
    }
    written
}
