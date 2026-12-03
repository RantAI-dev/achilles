//! Validated permission vocabulary. Every constructor fails closed; no type derives `Deserialize`,
//! so nothing reaches the engine without passing a constructor.

use std::fmt;

use uuid::Uuid;

use crate::error::PermError;

/// The longest type or relation name, matching the `{0,62}` in the migration's CHECKs.
const MAX_NAME_LEN: usize = 63;

/// The tenant every check and every tuple belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct OrgId(Uuid);

impl OrgId {
    pub fn new(id: Uuid) -> Result<Self, PermError> {
        non_nil(id, "org id is nil").map(Self)
    }

    #[must_use]
    pub const fn as_uuid(&self) -> Uuid {
        self.0
    }
}

/// The kinds of principal that can act. Part of a subject's identity: `user:X` and `guest:X` are
/// different subjects.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SubjectType {
    User,
    Guest,
    Bot,
    Agent,
}

impl SubjectType {
    pub const ALL: [Self; 4] = [Self::User, Self::Guest, Self::Bot, Self::Agent];

    /// The value stored in `permission_tuples.subject_type`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Guest => "guest",
            Self::Bot => "bot",
            Self::Agent => "agent",
        }
    }

    /// Parses a stored value; anything else is `None`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == value)
    }
}

/// A principal: who is asking.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Subject {
    kind: SubjectType,
    id: Uuid,
}

impl Subject {
    pub fn new(kind: SubjectType, id: Uuid) -> Result<Self, PermError> {
        non_nil(id, "subject id is nil").map(|id| Self { kind, id })
    }

    #[must_use]
    pub const fn kind(&self) -> SubjectType {
        self.kind
    }

    #[must_use]
    pub const fn id(&self) -> Uuid {
        self.id
    }

    #[must_use]
    pub const fn is_guest(&self) -> bool {
        matches!(self.kind, SubjectType::Guest)
    }
}

impl fmt::Display for Subject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.kind.as_str(), self.id)
    }
}

/// An object type such as `channel`, `team` or `doc`: `^[a-z][a-z0-9_]{0,62}$` and never a
/// subject type name.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectType(String);

impl ObjectType {
    pub fn new(name: &str) -> Result<Self, PermError> {
        if !is_name(name) {
            return Err(PermError::InvalidInput(
                "object type must match ^[a-z][a-z0-9_]{0,62}$",
            ));
        }
        if SubjectType::parse(name).is_some() {
            return Err(PermError::InvalidInput(
                "object type cannot be a subject type name",
            ));
        }
        Ok(Self(name.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A relation such as `member`, `viewer` or `parent`: `^[a-z][a-z0-9_]{0,62}$`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Relation(String);

impl Relation {
    pub fn new(name: &str) -> Result<Self, PermError> {
        if is_name(name) {
            Ok(Self(name.to_owned()))
        } else {
            Err(PermError::InvalidInput(
                "relation must match ^[a-z][a-z0-9_]{0,62}$",
            ))
        }
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// One object: its type and its id.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectRef {
    object_type: ObjectType,
    id: Uuid,
}

impl ObjectRef {
    pub fn new(object_type: ObjectType, id: Uuid) -> Result<Self, PermError> {
        non_nil(id, "object id is nil").map(|id| Self { object_type, id })
    }

    #[must_use]
    pub const fn object_type(&self) -> &ObjectType {
        &self.object_type
    }

    #[must_use]
    pub const fn id(&self) -> Uuid {
        self.id
    }
}

impl fmt::Display for ObjectRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.object_type.as_str(), self.id)
    }
}

/// Everyone who has `relation` on `object`, for example `team:T#member`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Userset {
    pub object: ObjectRef,
    pub relation: Relation,
}

impl fmt::Display for Userset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}#{}", self.object, self.relation.as_str())
    }
}

/// The subject side of a stored tuple.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum TupleSubject {
    /// A principal, for example `user:U`.
    Subject(Subject),
    /// A userset, for example `team:T#member`.
    Userset(Userset),
    /// An object, for example `space:S` in a `parent` tuple. The W1 evaluator grants nothing
    /// through it; W3's hierarchical evaluator reads it.
    Object(ObjectRef),
}

impl fmt::Display for TupleSubject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Subject(subject) => subject.fmt(f),
            Self::Userset(userset) => userset.fmt(f),
            Self::Object(object) => object.fmt(f),
        }
    }
}

/// "`subject` has `relation` on `object`". The org is given beside it on every write.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Tuple {
    pub object: ObjectRef,
    pub relation: Relation,
    pub subject: TupleSubject,
}

fn non_nil(id: Uuid, rule: &'static str) -> Result<Uuid, PermError> {
    if id.is_nil() {
        Err(PermError::InvalidInput(rule))
    } else {
        Ok(id)
    }
}

/// `^[a-z][a-z0-9_]{0,62}$`, the same pattern as the migration's CHECKs.
fn is_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    name.len() <= MAX_NAME_LEN
        && first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}
