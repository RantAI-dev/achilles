//! From the text a file has for a formula to the text a document stores. A document takes the
//! file's own text. Where it cannot, it takes what the importer's reading prints as, and only when
//! that is proven to say what the file says.

use std::collections::{HashMap, HashSet};

use ironcalc::base::expressions::lexer::LexerMode;
use ironcalc::base::expressions::parser::static_analysis::add_implicit_intersection;
use ironcalc::base::expressions::parser::stringify::to_english_string;
use ironcalc::base::expressions::parser::{Node, Parser};
use ironcalc::base::expressions::types::CellReferenceRC;
use ironcalc::base::language::get_default_language;
use ironcalc::base::locale::get_default_locale;
use ironcalc::base::types::Table;

use crate::xlsx_tokens::{
    balanced, fixed_reference, has_at, has_brackets, has_operator_mark, has_this_row, moved,
    plain_range, without_prefixes,
};

/// A sheet no file has: from it, a table is printed with the name of its sheet.
const NOWHERE: &str = "\u{1}";

/// A formula as the file has it, for the cell or name that has it.
pub(crate) struct Written<'a> {
    pub(crate) text: &'a str,
    /// The cell the text is written for: that of the first cell, where cells share it.
    pub(crate) anchor: &'a CellReferenceRC,
    /// The sheet of the cell, by its place among the sheets.
    pub(crate) sheet: usize,
    /// The number of a shared formula.
    pub(crate) shared: Option<u32>,
    /// Whether it gives more than one value without an `@`, as an array formula does.
    pub(crate) array: bool,
}

/// Which cells get a value from a defined name.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Use {
    Every,
    /// A range the importer does not know for one, so it puts no `@` before it.
    Arrays,
    None,
}

pub(crate) struct Converter<'a> {
    /// Reads a text as a person types it.
    typed: Parser<'a>,
    /// Reads what the importer made of a cell.
    imported: Parser<'a>,
    /// The defined names, in lower case.
    names: HashSet<String>,
    /// What the cells get of each name, by the sheet it is for.
    values: HashMap<(Option<usize>, String), Use>,
    /// The tree of each shared formula.
    trees: HashMap<(usize, u32), Option<Node>>,
}

impl<'a> Converter<'a> {
    pub(crate) fn new(
        mut sheets: Vec<String>,
        tables: &HashMap<String, Table>,
        names: HashSet<String>,
    ) -> Self {
        sheets.push(NOWHERE.to_owned());
        // Without the defined names: a name is printed as it stands, known or not.
        let parser = || {
            Parser::new(
                sheets.clone(),
                Vec::new(),
                tables.clone(),
                get_default_locale(),
                get_default_language(),
            )
        };
        let mut imported = parser();
        imported.set_lexer_mode(LexerMode::R1C1);
        Self {
            typed: parser(),
            imported,
            names,
            values: HashMap::new(),
            trees: HashMap::new(),
        }
    }

    /// Takes down what the cells get of the name `name` for the sheet `tab`, or for the workbook.
    /// A name defined twice gives nothing.
    pub(crate) fn define(&mut self, tab: Option<usize>, name: &str, gives: Use) {
        self.values
            .entry((tab, name.to_lowercase()))
            .and_modify(|one| *one = Use::None)
            .or_insert(gives);
    }

    /// The stored form of the formula of the cell `at`, `None` for one a document does not hold.
    /// `imported` is what the importer made of it, and `store` writes a typed formula as it is
    /// stored.
    pub(crate) fn cell(
        &mut self,
        written: &Written<'_>,
        at: &CellReferenceRC,
        imported: &str,
        store: impl Fn(&str) -> Option<String>,
    ) -> Option<String> {
        let text = without_prefixes(written.text);
        let asks = Some((written.sheet, written.array));
        let tree = match written.shared.map(|number| (written.sheet, number)) {
            Some(shared) => match self.trees.get(&shared) {
                Some(tree) => tree.clone(),
                None => {
                    let tree = self.tree(&text, written.anchor, asks);
                    self.trees.insert(shared, tree.clone());
                    tree
                }
            },
            None => self.tree(&text, written.anchor, asks),
        }?;
        let first = (at.row, at.column) == (written.anchor.row, written.anchor.column);
        // A table's part is read for the first cell, `[#This Row]` as its row.
        if !first && written.shared.is_some() && has_brackets(&text) {
            return None;
        }
        let here = if first {
            Some(text.clone())
        } else {
            let rows = i64::from(at.row) - i64::from(written.anchor.row);
            let cols = i64::from(at.column) - i64::from(written.anchor.column);
            moved(&text, rows, cols)
                .filter(|here| self.tree(here, at, asks).as_ref() == Some(&tree))
        };
        if !has_at(imported)
            && let Some(stored) = here.and_then(|here| file_text(&here, &store))
        {
            return Some(stored);
        }
        let theirs = self.imported.parse(imported, at);
        store(&self.printed(theirs, &tree, at)?)
    }

    /// The stored form of a defined name, which the importer does not read, and what the cells get
    /// of it. `scoped` is whether it is for one sheet.
    pub(crate) fn name(
        &mut self,
        text: &str,
        scoped: bool,
        store: impl Fn(&str) -> Option<String>,
    ) -> Option<(String, Use)> {
        // Another row for each cell that uses the name, and a name is stored for no cell.
        if has_this_row(text) {
            return None;
        }
        let at = CellReferenceRC {
            sheet: NOWHERE.to_owned(),
            row: 1,
            column: 1,
        };
        let text = without_prefixes(text);
        let tree = self.tree(&text, &at, None)?;
        let (typed, stored) = match file_text(&text, &store) {
            Some(stored) => (format!("={text}"), stored),
            None => {
                let typed = self.printed(tree.clone(), &tree, &at)?;
                let stored = store(&typed)?;
                (typed, stored)
            }
        };
        let reference = typed.strip_prefix('=').and_then(fixed_reference);
        // The engine reads a name of the whole workbook only with a sheet.
        let gives = match reference {
            Some((range, sheet)) if sheet || scoped => {
                if range && plain_range(&text).is_none() {
                    Use::Arrays
                } else {
                    Use::Every
                }
            }
            _ => Use::None,
        };
        Some((stored, gives))
    }

    /// The tree of the whole of `text`, `None` when it says something a document cannot. `cell` is
    /// the sheet and the kind of the cell it is for, `None` for a name.
    fn tree(
        &mut self,
        text: &str,
        at: &CellReferenceRC,
        cell: Option<(usize, bool)>,
    ) -> Option<Node> {
        if !balanced(text) {
            return None;
        }
        // The parser stops after one expression without a word. A parenthesis around the text
        // makes what is left over an error, and leaves no mark of its own.
        let tree = self.typed.parse(&format!("({text})"), at);
        let mut bound = Bound::default();
        bound.collect(&tree);
        let more = self.says_more_than_a_document(&tree, &bound, cell)
            || matches!(cell, Some((sheet, _)) if self.binds_a_defined_name(&bound, sheet))
            || matches!(cell, Some((sheet, false)) if self.takes_one_value(&tree, &bound, sheet));
        (!more).then_some(tree)
    }

    fn says_more_than_a_document(
        &self,
        node: &Node,
        bound: &Bound,
        cell: Option<(usize, bool)>,
    ) -> bool {
        let found = match node {
            Node::ParseErrorKind { .. }
            | Node::WrongReferenceKind { .. }
            | Node::WrongRangeKind { .. }
            | Node::TableNameKind(_) => true,
            // In a name, a name may stand for another one: it keeps its text.
            Node::NamedVariableKind { name, .. } => {
                let name = name.to_lowercase();
                !bound.0.contains(&name)
                    && cell.is_some_and(|(sheet, _)| self.found(sheet, name) == Use::None)
            }
            Node::NamedFunctionKind { name, .. } => {
                let name = name.to_lowercase();
                !bound.0.contains(&name)
                    && match cell {
                        Some((sheet, array)) => match self.found(sheet, name) {
                            Use::Every => false,
                            Use::Arrays => !array,
                            Use::None => true,
                        },
                        None => !self.names.contains(&name),
                    }
            }
            _ => false,
        };
        found
            || children(node)
                .into_iter()
                .any(|child| self.says_more_than_a_document(child, bound, cell))
    }

    /// Whether `LET` or `LAMBDA` binds a word that is a defined name the sheet sees. The engine
    /// takes the word for the name even there.
    fn binds_a_defined_name(&self, bound: &Bound, sheet: usize) -> bool {
        bound.0.iter().any(|name| {
            [Some(sheet), None]
                .iter()
                .any(|tab| self.values.contains_key(&(*tab, name.clone())))
        })
    }

    /// What a cell of the sheet `sheet` gets of the name, looked up as the engine does.
    fn found(&self, sheet: usize, name: String) -> Use {
        let mut key = (Some(sheet), name);
        let own = self.values.get(&key).copied();
        let found = own.or_else(|| {
            key.0 = None;
            self.values.get(&key).copied()
        });
        found.unwrap_or(Use::None)
    }

    /// Whether a name the importer does not know for a range stands where one value is taken, so
    /// that a plain cell would need an `@` the file does not write. Where the engine puts one on an
    /// argument of a function that takes a range, the formula is its value too, which is the same.
    fn takes_one_value(&self, tree: &Node, bound: &Bound, sheet: usize) -> bool {
        if !self.names_a_range(tree, bound, sheet) {
            return false;
        }
        // The engine puts no `@` inside `LET` or `LAMBDA`.
        if has_a_scope(tree) {
            return true;
        }
        let mut probe = tree.clone();
        self.put_ranges(&mut probe, bound, sheet);
        add_implicit_intersection(&mut probe, true);
        adds_to_range(&probe, tree)
    }

    fn is_range_name(&self, node: &Node, bound: &Bound, sheet: usize) -> bool {
        let Node::NamedVariableKind { name, .. } = node else {
            return false;
        };
        let name = name.to_lowercase();
        !bound.0.contains(&name) && self.found(sheet, name) == Use::Arrays
    }

    fn names_a_range(&self, node: &Node, bound: &Bound, sheet: usize) -> bool {
        self.is_range_name(node, bound, sheet)
            || children(node)
                .into_iter()
                .any(|child| self.names_a_range(child, bound, sheet))
    }

    /// Writes a range for each such name, as the engine asks no name what it stands for.
    fn put_ranges(&self, node: &mut Node, bound: &Bound, sheet: usize) {
        if self.is_range_name(node, bound, sheet) {
            *node = Node::RangeKind {
                sheet_name: None,
                sheet_index: 0,
                absolute_row1: true,
                absolute_column1: true,
                row1: 1,
                column1: 1,
                absolute_row2: true,
                absolute_column2: true,
                row2: 2,
                column2: 1,
            };
        }
        for child in children_mut(node) {
            self.put_ranges(child, bound, sheet);
        }
    }

    /// What the importer's reading `theirs` prints as, if that is proven to say what `tree` says.
    fn printed(&mut self, theirs: Node, tree: &Node, at: &CellReferenceRC) -> Option<String> {
        let mut bare = theirs.clone();
        take_added(&mut bare, tree);
        if bare != *tree {
            return None;
        }
        let printed = to_english_string(&theirs, at);
        (self.typed.parse(&printed, at) == theirs).then(|| format!("={printed}"))
    }
}

/// The file's own text, where a document can hold it as it stands.
fn file_text(text: &str, store: impl Fn(&str) -> Option<String>) -> Option<String> {
    let as_it_stands = !has_brackets(text) && !has_operator_mark(text);
    as_it_stands.then(|| store(&format!("={text}"))).flatten()
}

/// What `LET` and `LAMBDA` bind in one formula, in lower case.
#[derive(Default)]
struct Bound(HashSet<String>);

impl Bound {
    fn collect(&mut self, node: &Node) {
        match node {
            Node::FunctionKind { kind, args } if is_let(kind) => {
                // The last one is what is calculated, and binds nothing.
                let pairs = args.len().saturating_sub(1);
                for arg in args.iter().take(pairs).step_by(2) {
                    if let Node::NamedVariableKind { name, .. } = arg {
                        self.0.insert(name.to_lowercase());
                    }
                }
            }
            Node::LambdaDefKind { parameters, .. } => {
                // The engine keeps a parameter's name to itself.
                let names = parameters.iter().filter_map(|one| {
                    let shown = format!("{one:?}");
                    shown.split('"').nth(1).map(str::to_lowercase)
                });
                self.0.extend(names);
            }
            _ => {}
        }
        children(node)
            .into_iter()
            .for_each(|child| self.collect(child));
    }
}

// The engine does not name its functions outside itself.
fn is_let(kind: &impl std::fmt::Debug) -> bool {
    format!("{kind:?}") == "Let"
}

fn has_a_scope(node: &Node) -> bool {
    matches!(node, Node::LambdaDefKind { .. })
        || matches!(node, Node::FunctionKind { kind, .. } if is_let(kind))
        || children(node).into_iter().any(has_a_scope)
}

/// Takes out of `theirs` each `@` that `own` does not have there.
fn take_added(theirs: &mut Node, own: &Node) {
    while !matches!(own, Node::ImplicitIntersection { .. })
        && let Node::ImplicitIntersection { child, .. } = theirs
    {
        *theirs = std::mem::replace(child.as_mut(), Node::EmptyArgKind);
    }
    for (theirs, own) in children_mut(theirs).into_iter().zip(children(own)) {
        take_added(theirs, own);
    }
}

/// Whether `probe` has an `@` around a range where `own` has a name and no `@`.
fn adds_to_range(probe: &Node, own: &Node) -> bool {
    match (probe, own) {
        (
            Node::ImplicitIntersection { child, .. },
            Node::ImplicitIntersection { child: own, .. },
        ) => adds_to_range(child, own),
        (Node::ImplicitIntersection { child, .. }, own) => {
            matches!(
                (child.as_ref(), own),
                (Node::RangeKind { .. }, Node::NamedVariableKind { .. })
            ) || adds_to_range(child, own)
        }
        _ => children(probe)
            .into_iter()
            .zip(children(own))
            .any(|(probe, own)| adds_to_range(probe, own)),
    }
}

fn children(node: &Node) -> Vec<&Node> {
    match node {
        Node::OpRangeKind { left, right }
        | Node::OpConcatenateKind { left, right }
        | Node::OpSumKind { left, right, .. }
        | Node::OpProductKind { left, right, .. }
        | Node::OpPowerKind { left, right }
        | Node::CompareKind { left, right, .. } => vec![left, right],
        Node::FunctionKind { args, .. } | Node::NamedFunctionKind { args, .. } => {
            args.iter().collect()
        }
        Node::LambdaDefKind { body, .. } => vec![body],
        Node::LambdaCallKind { lambda, args } => {
            std::iter::once(lambda.as_ref()).chain(args).collect()
        }
        Node::ImplicitIntersection { child, .. }
        | Node::SpillRangeOperator { child }
        | Node::UnaryKind { right: child, .. } => vec![child],
        Node::BooleanKind(_)
        | Node::NumberKind(_)
        | Node::StringKind(_)
        | Node::ReferenceKind { .. }
        | Node::RangeKind { .. }
        | Node::WrongReferenceKind { .. }
        | Node::WrongRangeKind { .. }
        | Node::ArrayKind(_)
        | Node::DefinedNameKind(_)
        | Node::TableNameKind(_)
        | Node::NamedVariableKind { .. }
        | Node::ErrorKind(_)
        | Node::ParseErrorKind { .. }
        | Node::EmptyArgKind => Vec::new(),
    }
}

fn children_mut(node: &mut Node) -> Vec<&mut Node> {
    match node {
        Node::OpRangeKind { left, right }
        | Node::OpConcatenateKind { left, right }
        | Node::OpSumKind { left, right, .. }
        | Node::OpProductKind { left, right, .. }
        | Node::OpPowerKind { left, right }
        | Node::CompareKind { left, right, .. } => vec![left, right],
        Node::FunctionKind { args, .. } | Node::NamedFunctionKind { args, .. } => {
            args.iter_mut().collect()
        }
        Node::LambdaDefKind { body, .. } => vec![body],
        Node::LambdaCallKind { lambda, args } => {
            std::iter::once(lambda.as_mut()).chain(args).collect()
        }
        Node::ImplicitIntersection { child, .. }
        | Node::SpillRangeOperator { child }
        | Node::UnaryKind { right: child, .. } => vec![child],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use ironcalc::base::expressions::parser::stringify::to_rc_format;

    use super::*;

    fn at(row: i32, column: i32) -> CellReferenceRC {
        let sheet = "Sheet1".to_owned();
        CellReferenceRC { sheet, row, column }
    }

    fn converter() -> Converter<'static> {
        let sheets = vec!["Sheet1".to_owned(), "Other".to_owned()];
        let names = HashSet::from(["rate".to_owned(), "double".to_owned()]);
        let mut converter = Converter::new(sheets, &HashMap::new(), names);
        converter.define(None, "Rate", Use::Every);
        converter.define(None, "Double", Use::None);
        converter
    }

    /// What the importer makes of the text of a plain cell.
    fn imported(text: &str, at: &CellReferenceRC) -> String {
        let mut parser = converter().typed;
        let mut tree = parser.parse(text, at);
        add_implicit_intersection(&mut tree, true);
        to_rc_format(&tree)
    }

    fn typed(text: &str, anchor: (i32, i32), cell: (i32, i32)) -> Option<String> {
        let (anchor, cell) = (at(anchor.0, anchor.1), at(cell.0, cell.1));
        let theirs = imported(text, &anchor);
        let written = Written {
            text,
            anchor: &anchor,
            sheet: 0,
            shared: None,
            array: false,
        };
        converter().cell(&written, &cell, &theirs, |typed| Some(typed.to_owned()))
    }

    #[test]
    fn a_text_is_taken_as_it_stands() {
        for (text, stored) in [
            ("(A1&B1)*1", "=(A1&B1)*1"),
            ("(A1+B1)%", "=(A1+B1)%"),
            ("-((A1>5)&\" ok\")", "=-((A1>5)&\" ok\")"),
            (
                "SUMPRODUCT((A1:A3=\"x\")*(B1:B3))",
                "=SUMPRODUCT((A1:A3=\"x\")*(B1:B3))",
            ),
            ("A1+\n B1", "=A1+\n B1"),
            ("_xlfn.XLOOKUP(1,A1:A3,B1:B3)", "=XLOOKUP(1,A1:A3,B1:B3)"),
            (
                "_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.x,_xlpm.x),_xlpm.f(1))",
                "=LET(f,LAMBDA(x,x),f(1))",
            ),
            (
                "_xlfn.LAMBDA(_xlpm.g,_xlpm.g(1))(_xlfn.LAMBDA(_xlop.x,_xlpm.x))",
                "=LAMBDA(g,g(1))(LAMBDA(x,x))",
            ),
        ] {
            assert_eq!(
                typed(text, (1, 3), (1, 3)).as_deref(),
                Some(stored),
                "{text}"
            );
        }
    }

    #[test]
    fn a_shared_text_moves_with_its_cell() {
        let stored = typed("(A1&$B$1)*C$2", (1, 4), (3, 5));
        assert_eq!(stored.as_deref(), Some("=(B3&$B$1)*D$2"));
        assert_eq!(typed("A1*2", (2, 2), (1, 2)), None);
    }

    #[test]
    fn what_a_document_cannot_say() {
        for text in [
            "A1,B1",
            "B:B 3:3",
            "Sheet1!A1 Other!B2",
            "\"a\" \"b\"",
            "(A1) (B1)",
            "A1)+(B1",
            "SUM((A1,B1))",
            "SUM(Jan:Dec!B5)",
            "[1]Sheet1!A1",
            "'[2]Old rates'!A1",
            "Gone!A1*2",
            "Other!Rate*2",
            "BDP(A1)",
            "Rate(1)+nobody(2)",
            "Double(A1)+1",
            "Sheet1:Other!A1",
            "_xlfn.LET(x,1,Double)",
            "_xleta.SUM",
            "",
        ] {
            assert_eq!(typed(text, (1, 3), (1, 3)), None, "{text}");
        }
    }

    #[test]
    fn the_printed_form_where_the_importer_added_to_it() {
        // One value of a range, as a formula of one cell takes it.
        assert_eq!(
            typed("A1:A3*2", (2, 3), (2, 3)).as_deref(),
            Some("=@A1:A3*2")
        );
        // The printer would forget these parentheses.
        assert_eq!(typed("(A1:A3&B1)*1", (2, 3), (2, 3)), None);
    }
}
