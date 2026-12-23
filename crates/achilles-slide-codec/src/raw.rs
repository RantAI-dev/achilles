//! A deck as it is stored, as a caller hands it over: plain lists, without a CRDT type. A stored
//! value comes as a [`Plain`](crate::Plain) view into the caller's own store, so the rules read it
//! in place, and only what the deck keeps is copied, once.
//!
//! The ids of each map are unique, as those of a Yjs map are. The order of equal ids is otherwise
//! not defined.

/// The entries of a stored Map, or the attributes of a node: each key once, in any order.
pub type Entries<'a, V> = Vec<(&'a str, V)>;

/// The roots of a document.
#[derive(Debug, Clone)]
pub struct RawDeck<'a, V> {
    pub settings: Entries<'a, V>,
    pub images: Entries<'a, V>,
    pub pages: Vec<RawPage<'a, V>>,
}

/// A page: its plain keys, and apart from them its shared types.
#[derive(Debug, Clone)]
pub struct RawPage<'a, V> {
    pub id: &'a str,
    pub values: Entries<'a, V>,
    pub notes: RawBody<'a, V>,
    pub elements: Vec<RawElement<'a, V>>,
}

/// An element: its plain keys, and apart from them its shared types.
#[derive(Debug, Clone)]
pub struct RawElement<'a, V> {
    pub id: &'a str,
    pub values: Entries<'a, V>,
    pub body: RawBody<'a, V>,
    pub rows: Vec<RawTrack<'a, V>>,
    pub cols: Vec<RawTrack<'a, V>>,
    pub cells: Vec<RawCell<'a, V>>,
}

/// A row or a column.
#[derive(Debug, Clone)]
pub struct RawTrack<'a, V> {
    pub id: &'a str,
    pub values: Entries<'a, V>,
}

/// A cell under its `rowId:colId:nonce` key.
#[derive(Debug, Clone)]
pub struct RawCell<'a, V> {
    pub key: &'a str,
    pub values: Entries<'a, V>,
    pub body: RawBody<'a, V>,
}

/// A text body: the children of its fragment, in their order.
pub type RawBody<'a, V> = Vec<RawBlock<'a, V>>;

/// A child of a text body.
#[derive(Debug, Clone)]
pub struct RawBlock<'a, V> {
    /// The node name; a reader takes `paragraph`.
    pub name: &'a str,
    pub attrs: Entries<'a, V>,
    pub content: Vec<RawPiece<'a, V>>,
}

/// What a paragraph holds, in its order.
#[derive(Debug, Clone)]
pub enum RawPiece<'a, V> {
    /// A run of text with the formats on it.
    Text {
        text: &'a str,
        marks: Entries<'a, V>,
    },
    /// An element in the text, by its node name.
    Element { name: &'a str },
}
