//! A [`Deck`] from its stored parts: the parents of each page (R2), the order of pages and
//! elements (R3), and what names another thing (R9).

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::Plain;
use crate::deck::{
    Content, Deck, Element, Layout, Master, Page, Picture, Slide, Source, Sourced, Transition,
};
use crate::defaults;
use crate::grid;
use crate::inherit::{Chain, Counterparts, TextChain, family, linked, theme_color};
use crate::keys::{Kind, PageType};
use crate::paint::Fill;
use crate::parse::{Parser, StoredElement, StoredPage};
use crate::raw::RawDeck;

impl<'a, V: Plain<'a>> RawDeck<'a, V> {
    /// The deck these parts read as, by the reading rules.
    #[must_use]
    pub fn assemble(&self) -> Deck {
        let mut parser = Parser::default();
        let size = parser.size(&self.settings);
        let size = size.unwrap_or_else(|| defaults::SLIDE_SIZE.map(|side| side as u32));
        let images = self.images.iter().filter_map(|(id, value)| {
            let entry = parser.image(id, *value)?;
            Some(((*id).to_owned(), entry))
        });
        let images: BTreeMap<_, _> = images.collect();
        let mut pages: Vec<StoredPage<'a>> = self
            .pages
            .iter()
            .filter_map(|raw| parser.page(raw))
            .collect();
        // Equal positions sort by id: this is the order of pages and of the elements of each.
        pages.sort_unstable_by_key(|page| (page.pos, page.id));
        for page in &mut pages {
            page.elements.sort_unstable_by_key(|e| (e.pos, e.id));
        }
        let mut deck = deck(&pages, size);
        deck.images = images;
        deck.skipped = parser.skipped;
        deck
    }
}

/// The first that is not deleted, else the first.
fn first(pages: &[&StoredPage<'_>], among: impl Fn(usize) -> bool) -> Option<usize> {
    let among = || (0..pages.len()).filter(|&at| among(at));
    let live = among().find(|&at| pages.get(at).is_some_and(|page| !page.deleted));
    live.or_else(|| among().next())
}

fn by_id<'a>(pages: &[&StoredPage<'a>]) -> HashMap<&'a str, usize> {
    let ids = pages.iter().enumerate();
    ids.map(|(at, page)| (page.id, at)).collect()
}

/// The page that `page` names as parent, when it is there and not deleted.
fn parent(
    page: &StoredPage<'_>,
    ids: &HashMap<&str, usize>,
    pages: &[&StoredPage<'_>],
) -> Option<usize> {
    let at = *ids.get(page.parent?)?;
    pages.get(at).filter(|found| !found.deleted).map(|_| at)
}

/// The places of the kept ones among `count`, after the others are gone.
fn places(count: usize, kept: impl Fn(usize) -> bool) -> Vec<Option<usize>> {
    let mut next = 0;
    let place = |at| {
        kept(at).then(|| {
            next += 1;
            next - 1
        })
    };
    (0..count).map(place).collect()
}

fn deck(pages: &[StoredPage<'_>], size: [u32; 2]) -> Deck {
    let of =
        |kind| -> Vec<&StoredPage<'_>> { pages.iter().filter(|page| page.kind == kind).collect() };
    let masters = of(PageType::Master);
    let mut layouts = of(PageType::Layout);
    let slides = of(PageType::Slide);

    // R2: the parents every other rule means.
    let master_ids = by_id(&masters);
    let first_master = first(&masters, |_| true);
    let master_of =
        |layout: &StoredPage<'_>| parent(layout, &master_ids, &masters).or(first_master);
    // By the order of their masters; the sort keeps `pos` then id within one.
    layouts.sort_by_key(|layout| master_of(layout));
    let layout_masters: Vec<Option<usize>> = layouts.iter().map(|l| master_of(l)).collect();
    let layout_ids = by_id(&layouts);
    let first_layout = first(&layouts, |at| {
        layout_masters.get(at).copied().flatten() == first_master
    });
    let shown: Vec<(&StoredPage<'_>, Option<usize>, Option<usize>)> = slides
        .iter()
        .filter(|slide| !slide.deleted)
        .map(|slide| {
            let layout = parent(slide, &layout_ids, &layouts).or(first_layout);
            let master =
                layout.map_or(first_master, |at| layout_masters.get(at).copied().flatten());
            (*slide, layout, master)
        })
        .collect();

    // A deleted layout or master stays only when a page has it for a parent.
    let used: HashSet<usize> = shown.iter().filter_map(|slide| slide.1).collect();
    let layout_places = places(layouts.len(), |at| {
        used.contains(&at) || layouts.get(at).is_some_and(|l| !l.deleted)
    });
    let kept = layout_places.iter().zip(&layout_masters);
    let used: HashSet<usize> = kept
        .filter_map(|(place, master)| place.and(*master))
        .chain(shown.iter().filter_map(|slide| slide.2))
        .collect();
    let master_places = places(masters.len(), |at| {
        used.contains(&at) || masters.get(at).is_some_and(|m| !m.deleted)
    });
    let master_place = |at: Option<usize>| master_places.get(at?).copied().flatten();

    let links: HashSet<&str> = shown.iter().map(|slide| slide.0.id).collect();
    let reader = Pages { size, links };
    let master_holders: Vec<Counterparts<'_, '_>> =
        masters.iter().map(|page| Counterparts::new(page)).collect();
    let layout_holders: Vec<Counterparts<'_, '_>> =
        layouts.iter().map(|page| Counterparts::new(page)).collect();

    let read_masters = masters.iter().zip(&master_places);
    let read_masters = read_masters
        .filter(|(_, place)| place.is_some())
        .map(|(stored, _)| {
            let bg = background([(*stored, Source::Own)]);
            Master {
                page: reader.page(stored, bg, (None, None), Some(stored)),
                colors: stored.colors.clone(),
                fonts: stored.fonts.clone(),
                title_style: stored.title_style.clone(),
                body_style: stored.body_style.clone(),
                other_style: stored.other_style.clone(),
            }
        })
        .collect();

    let read_layouts = layouts.iter().enumerate().filter_map(|(at, stored)| {
        (*layout_places.get(at)?)?;
        let master = *layout_masters.get(at)?;
        let behind = master.and_then(|at| masters.get(at)).copied();
        let from = behind.map(|page| (page, Source::Master));
        let bg = background([(*stored, Source::Own)].into_iter().chain(from));
        let holders = master.and_then(|at| master_holders.get(at));
        Some(Layout {
            page: reader.page(stored, bg, (None, holders), behind),
            master: master_place(master),
            hide_parent: stored.hide_parent,
        })
    });
    let read_layouts = read_layouts.collect();

    let read_slides = shown.iter().map(|&(stored, layout, master)| {
        let on = layout.and_then(|at| layouts.get(at)).copied();
        let of = master.and_then(|at| masters.get(at)).copied();
        let behind = on.map(|page| (page, Source::Layout));
        let behind = behind
            .into_iter()
            .chain(of.map(|page| (page, Source::Master)));
        let bg = background([(stored, Source::Own)].into_iter().chain(behind));
        let holders = (
            layout.and_then(|at| layout_holders.get(at)),
            master.and_then(|at| master_holders.get(at)),
        );
        let (kind, ms) = stored.transition.unwrap_or((defaults::TRANSITION, None));
        Slide {
            page: reader.page(stored, bg, holders, of),
            layout: layout.and_then(|at| layout_places.get(at).copied().flatten()),
            master: master_place(master),
            hidden: stored.hidden,
            hide_parent: stored.hide_parent,
            transition: Transition {
                kind,
                ms: ms.unwrap_or(defaults::TRANSITION_MS),
            },
            notes: TextChain::notes().body(&stored.notes, &reader.links),
        }
    });

    Deck {
        size,
        slides: read_slides.collect(),
        masters: read_masters,
        layouts: read_layouts,
        ..Deck::default()
    }
}

/// `bg` of the nearest page that has one, else a solid `bg1`.
fn background<'s, 'a: 's>(
    pages: impl IntoIterator<Item = (&'s StoredPage<'a>, Source)>,
) -> Sourced<Fill> {
    let found = pages.into_iter().find_map(|(page, from)| {
        let bg = page.bg.clone()?;
        Some(Sourced::new(bg, from))
    });
    found.unwrap_or_else(|| {
        Sourced::new(
            Fill::Solid(theme_color(defaults::BACKGROUND)),
            Source::Default,
        )
    })
}

/// What every page of a deck is read with.
struct Pages<'a> {
    size: [u32; 2],
    /// The ids of the slides a link can go to.
    links: HashSet<&'a str>,
}

impl Pages<'_> {
    /// `behind`: the placeholders of the layout and of the master behind the page. `master`: the
    /// page whose styles the text takes.
    fn page(
        &self,
        stored: &StoredPage<'_>,
        bg: Sourced<Fill>,
        behind: (Option<&Counterparts<'_, '_>>, Option<&Counterparts<'_, '_>>),
        master: Option<&StoredPage<'_>>,
    ) -> Page {
        let live = || stored.elements.iter().filter(|element| !element.deleted);
        let mut groups: HashMap<&str, usize> = HashMap::new();
        for group in live().filter_map(|element| element.group.as_deref()) {
            *groups.entry(group).or_default() += 1;
        }
        let elements = live().map(|element| {
            let chain = Chain::new(element, behind.0, behind.1);
            let mut read = self.element(chain, master);
            let group = element.group.as_ref();
            read.group = group
                .filter(|group| groups.get(group.as_str()).is_some_and(|&n| n > 1))
                .cloned();
            read
        });
        Page {
            id: stored.id.to_owned(),
            name: stored.name.clone(),
            deleted: stored.deleted,
            bg,
            color_map: stored.color_map.clone(),
            elements: elements.collect(),
        }
    }

    /// An element without its group, which the page decides.
    fn element(&self, chain: Chain<'_, '_>, master: Option<&StoredPage<'_>>) -> Element {
        let own: &StoredElement<'_> = chain.own;
        let (frame, rot, flip) = chain.placed(self.size);
        let (geom, adjust) = chain.shaped();
        // R5: the styles of the master by the family of the element.
        let style = master.map(|master| match own.ph.map(|ph| family(ph.0)) {
            Some("title") => &master.title_style,
            Some("body") => &master.body_style,
            _ => &master.other_style,
        });
        let content = match own.kind {
            Kind::Text | Kind::Shape => {
                let style = style.map(|style| (style.as_slice(), Source::Master));
                let body = TextChain::new(chain.levels().chain(style)).body(&own.body, &self.links);
                if own.kind == Kind::Text {
                    Content::Text(body)
                } else {
                    Content::Shape(body)
                }
            }
            Kind::Line => Content::Line {
                ends: own.ends.unwrap_or(defaults::ENDS),
            },
            Kind::Image => Content::Image(Picture {
                image: own.image.clone(),
                crop: own.crop.unwrap_or_default(),
                alpha: own.alpha.unwrap_or(crate::limits::ALL_PERMILLE as u32),
            }),
            Kind::Table => {
                // A table has no counterparts for its text: `otherStyle`, else the defaults.
                let other = master.map(|m| (m.other_style.as_slice(), Source::Master));
                let table = grid::table(own, &TextChain::new(other), &self.links);
                Content::Table(Box::new(table))
            }
        };
        Element {
            id: own.id.to_owned(),
            placeholder: own.ph,
            group: None,
            name: own.name.clone(),
            alt: own.alt.clone(),
            link: own.link.as_ref().and_then(|l| linked(l, &self.links)),
            frame,
            rot,
            flip,
            fill: chain.fill(),
            stroke: chain.stroke(),
            geom,
            adjust,
            inset: chain.inset(),
            v_align: chain.v_align(),
            fit: chain.fit(),
            levels: own.levels.clone(),
            content,
        }
    }
}
