//! What a page being written refers to: pictures, links and the numbers of its objects.

use std::collections::BTreeMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::address::{Address, address};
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
    /// An image id that has a file, by its `src`: all entries of one blob share that file.
    held: BTreeMap<&'a str, &'a str>,
    /// The part of each picture in use, by the image id whose file it is.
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
        let images = deck.images.iter();
        let held = images
            .filter(|(id, _)| pictures.contains_key(*id))
            .map(|(id, entry)| (entry.src.as_str(), id.as_str()));
        Self {
            deck,
            package: PackageWriter::new(),
            pictures,
            held: held.collect(),
            media: BTreeMap::new(),
            slides: slides
                .map(|(at, slide)| (slide.page.id.as_str(), slide_part(at)))
                .collect(),
            missing: 0,
            ungrouped: 0,
        }
    }

    /// The image id whose file shows this one: its own, else that of an entry with its `src`.
    fn holder(&self, image: &str) -> Option<&'a str> {
        let (id, entry) = self.deck.images.get_key_value(image)?;
        if self.pictures.contains_key(image) {
            return Some(id);
        }
        self.held.get(entry.src.as_str()).copied()
    }

    /// Whether there is a file for this image.
    pub fn has_picture(&self, image: &str) -> bool {
        self.holder(image).is_some()
    }

    /// The part of a picture that has a file.
    fn media_part(&mut self, image: &str) -> Option<String> {
        let image = self.holder(image)?;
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
    /// The relationship of each target already linked: a part starts with `/`, an address with a
    /// scheme.
    linked: BTreeMap<String, String>,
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
            Link::Href(href) => match address(href) {
                Address::External(address) => ("hyperlink", address, None),
                // A path of this application means nothing outside it.
                Address::Internal | Address::Refused => return Ok(None),
            },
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
    fn related(&mut self, name: &str, target: String) -> Result<String, OfficeError> {
        if let Some(id) = self.linked.get(&target) {
            return Ok(id.clone());
        }
        let id = if name == "hyperlink" {
            let package = &mut self.shared.package;
            package.relate_external(Some(&self.part), &kind(name), &target)?
        } else {
            self.relate(name, &target)?
        };
        self.linked.insert(target, id.clone());
        Ok(id)
    }
}
