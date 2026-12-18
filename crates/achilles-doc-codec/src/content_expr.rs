//! Compiled ProseMirror content expressions: `name`, groups, `|`, `()`, `+`, `*`, `?`.
//!
//! Matching uses an iterative reachable-state simulation so a 20,000-child
//! sequence never recurses per child.

use std::collections::{BTreeSet, HashSet};

use crate::Schema;

/// One quantified term: a set of alternative single names (a group flattens
/// to its member names) plus its cardinality.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Term {
    pub names: Vec<String>,
    pub min: u8,
    pub max: u8, // 0 = unbounded (only with min 0 for `*`)
}

/// Parsed content expression: a sequence of terms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentExpr {
    pub terms: Vec<Term>,
}

struct Parser<'a> {
    chars: std::iter::Peekable<std::str::Chars<'a>>,
}

impl<'a> Parser<'a> {
    fn skip_ws(&mut self) {
        while matches!(self.chars.peek(), Some(c) if c.is_whitespace()) {
            self.chars.next();
        }
    }

    fn parse_name(&mut self) -> Result<String, ()> {
        self.skip_ws();
        let mut name = String::new();
        while let Some(&c) = self.chars.peek() {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                name.push(c);
                self.chars.next();
            } else {
                break;
            }
        }
        if name.is_empty() { Err(()) } else { Ok(name) }
    }

    /// Parses one atom (name or parenthesised alternation), then its quantifier.
    fn parse_term(&mut self) -> Result<Term, ()> {
        self.skip_ws();
        let mut names: Vec<String> = Vec::new();
        if matches!(self.chars.peek(), Some('(')) {
            self.chars.next();
            loop {
                names.push(self.parse_name()?);
                self.skip_ws();
                match self.chars.next() {
                    Some('|') => {}
                    Some(')') => break,
                    _ => return Err(()),
                }
            }
        } else {
            names.push(self.parse_name()?);
        }
        self.skip_ws();
        let (min, max) = match self.chars.peek() {
            Some('+') => {
                self.chars.next();
                (1, 0)
            }
            Some('*') => {
                self.chars.next();
                (0, 0)
            }
            Some('?') => {
                self.chars.next();
                (0, 1)
            }
            _ => (1, 1),
        };
        Ok(Term { names, min, max })
    }

    fn parse_seq(&mut self) -> Result<Vec<Term>, ()> {
        let mut terms = Vec::new();
        loop {
            self.skip_ws();
            match self.chars.peek() {
                None | Some(')') | Some('|') => break,
                _ => terms.push(self.parse_term()?),
            }
        }
        Ok(terms)
    }
}

/// Parses and validates a content expression. Anything outside
/// `name`, `|`, `()`, `+`, `*`, `?` is an error.
pub fn parse_content_expr(expr: &str) -> Result<ContentExpr, ()> {
    let mut parser = Parser {
        chars: expr.chars().peekable(),
    };
    let terms = parser.parse_seq()?;
    parser.skip_ws();
    if terms.is_empty() || parser.chars.next().is_some() {
        return Err(());
    }
    Ok(ContentExpr { terms })
}

impl ContentExpr {
    /// All single names appearing in any alternation (before group expansion).
    pub fn atom_names(&self) -> BTreeSet<&str> {
        self.terms
            .iter()
            .flat_map(|t| t.names.iter().map(String::as_str))
            .collect()
    }
}

/// The set of node kinds permitted as children, with group names expanded
/// through each node's `group` field.
pub fn allowed_child_kinds(schema: &Schema, expr: &ContentExpr) -> BTreeSet<String> {
    let atoms = expr.atom_names();
    let mut allowed = BTreeSet::new();
    for (kind, spec) in &schema.nodes {
        if atoms.contains(kind.as_str()) {
            allowed.insert(kind.clone());
            continue;
        }
        if let Some(group) = &spec.group
            && group.split_whitespace().any(|g| atoms.contains(g))
        {
            allowed.insert(kind.clone());
        }
    }
    allowed
}

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static ALLOWED_MAP_BUILDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Allowed-map builds on this thread, for the cost tests: a caller that builds the map
/// once per check reads 1 here, one that rebuilds per item reads one per item.
#[cfg(any(test, feature = "test-support"))]
pub fn allowed_map_builds() -> usize {
    ALLOWED_MAP_BUILDS.with(std::cell::Cell::get)
}

/// Zeroes this thread's allowed-map build count. Test support only.
#[cfg(any(test, feature = "test-support"))]
pub fn reset_allowed_map_builds() {
    ALLOWED_MAP_BUILDS.with(|count| count.set(0));
}

fn count_allowed_map_build() {
    #[cfg(any(test, feature = "test-support"))]
    ALLOWED_MAP_BUILDS.with(|count| count.set(count.get() + 1));
}

/// Builds the allowed-child set for every node with a content expression.
pub fn allowed_map(schema: &Schema) -> std::collections::HashMap<String, BTreeSet<String>> {
    count_allowed_map_build();
    let mut map = std::collections::HashMap::new();
    for (kind, spec) in &schema.nodes {
        if let Some(expr) = &spec.content
            && let Ok(parsed) = parse_content_expr(expr)
        {
            map.insert(kind.clone(), allowed_child_kinds(schema, &parsed));
        }
    }
    map
}

static ALLOWED_STATIC: std::sync::OnceLock<std::collections::HashMap<String, BTreeSet<String>>> =
    std::sync::OnceLock::new();

/// The allowed-child map of the one cached schema, built once for the process.
/// `schema` must be the `schema()` singleton: the map is cached per process, so a
/// different schema would silently get the singleton's map. The identity assert
/// makes that contract fail loudly instead of serving the wrong map.
///
/// # Panics
///
/// When `schema` is not the `schema()` singleton.
pub fn allowed_map_cached(
    schema: &'static Schema,
) -> &'static std::collections::HashMap<String, BTreeSet<String>> {
    assert!(
        crate::schema().is_ok_and(|one| std::ptr::eq(one, schema)),
        "allowed_map_cached takes the schema() singleton"
    );
    ALLOWED_STATIC.get_or_init(|| allowed_map(schema))
}

fn term_matches(schema: &Schema, term: &Term, child_kind: &str) -> bool {
    term.names.iter().any(|name| {
        name == child_kind
            || schema
                .nodes
                .get(child_kind)
                .and_then(|spec| spec.group.as_deref())
                .is_some_and(|groups| groups.split_whitespace().any(|g| g == name))
    })
}

/// Iterative sequence match of `child_kinds` against this expression.
pub fn matches(schema: &Schema, expr: &ContentExpr, child_kinds: &[&str]) -> bool {
    // State: (term index, reps of current term capped at its minimum).
    let mut current: HashSet<(usize, u8)> = HashSet::new();
    current.insert((0, 0));
    let closure = |set: &HashSet<(usize, u8)>| -> HashSet<(usize, u8)> {
        let mut out = set.clone();
        loop {
            let mut added = false;
            let snapshot: Vec<(usize, u8)> = out.iter().copied().collect();
            for (ti, reps) in snapshot {
                if let Some(term) = expr.terms.get(ti)
                    && reps >= term.min
                    && !out.contains(&(ti + 1, 0))
                {
                    out.insert((ti + 1, 0));
                    added = true;
                }
            }
            if !added {
                break;
            }
        }
        out
    };
    current = closure(&current);
    for kind in child_kinds {
        let mut next: HashSet<(usize, u8)> = HashSet::new();
        for &(ti, reps) in &current {
            let Some(term) = expr.terms.get(ti) else {
                continue;
            };
            if term.max == 1 && reps >= 1 {
                continue;
            }
            if term_matches(schema, term, kind) {
                // Quantifier minima are 0 or 1 in this grammar; capping at 1
                // also tracks the single allowed repetition of `?` and exact terms.
                let capped = (reps + 1).min(1);
                next.insert((ti, capped));
                if term.max == 1 || capped >= term.min {
                    next.insert((ti + 1, 0));
                }
            }
        }
        if next.is_empty() {
            return false;
        }
        current = closure(&next);
    }
    current.contains(&(expr.terms.len(), 0))
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{allowed_map_cached, matches, parse_content_expr};
    use crate::schema;

    #[test]
    fn manifest_expressions_compile_and_reject_braces() {
        let s = schema().unwrap_or_else(|_| panic!("schema"));
        for spec in s.nodes.values() {
            if let Some(expr) = &spec.content {
                assert!(parse_content_expr(expr).is_ok(), "expr {expr}");
            }
        }
        assert!(parse_content_expr("block{2,4}").is_err());
        assert!(parse_content_expr("block+").is_ok());
    }

    #[test]
    fn sequence_matching_follows_cardinality() {
        let s = schema().unwrap_or_else(|_| panic!("schema"));
        let expr = parse_content_expr("paragraph block*").unwrap_or_else(|_| panic!("expr"));
        assert!(matches(s, &expr, &["paragraph"]));
        assert!(matches(s, &expr, &["paragraph", "codeBlock"]));
        assert!(!matches(s, &expr, &["heading"]));
        assert!(!matches(s, &expr, &[]));
        let star =
            parse_content_expr("(tableCell | tableHeader)*").unwrap_or_else(|_| panic!("expr"));
        assert!(matches(s, &star, &[]));
        assert!(matches(s, &star, &["tableCell", "tableHeader"]));
        assert!(!matches(s, &star, &["paragraph"]));
    }

    #[test]
    fn allowed_map_cached_returns_one_shared_map_for_the_singleton() {
        let s = schema().unwrap_or_else(|_| panic!("schema"));
        let first = allowed_map_cached(s);
        let second = allowed_map_cached(s);
        assert!(std::ptr::eq(first, second));
    }

    #[test]
    #[should_panic(expected = "schema() singleton")]
    fn allowed_map_cached_refuses_a_schema_that_is_not_the_singleton() {
        // The cache is per-process, so a schema other than the singleton must fail
        // loudly instead of being served the singleton's map.
        let other: &'static crate::Schema = Box::leak(Box::new(
            crate::parse_schema_manifest(crate::SCHEMA_JSON).unwrap_or_else(|_| panic!("manifest")),
        ));
        let _ = allowed_map_cached(other);
    }
}
