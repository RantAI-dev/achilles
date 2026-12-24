//! From the text a file has for a formula to the text a document stores. A document takes the
//! file's own text. Where it cannot, it takes what the importer's reading prints as, and only when
//! that is proven to say what the file says.

use std::collections::{HashMap, HashSet};

use ironcalc::base::expressions::lexer::LexerMode;
use ironcalc::base::expressions::parser::stringify::to_english_string;
use ironcalc::base::expressions::parser::{Node, Parser};
use ironcalc::base::expressions::types::CellReferenceRC;
use ironcalc::base::language::get_default_language;
use ironcalc::base::locale::get_default_locale;
use ironcalc::base::types::Table;

use crate::xlsx_tokens::{
    balanced, has_at, has_brackets, has_operator_mark, moved, without_prefixes,
};

/// A sheet no file has: from it, a table is printed with the name of its sheet.
const NOWHERE: &str = "\u{1}";

/// A formula as the file has it, for the cell or name that has it.
pub(crate) struct Written<'a> {
    pub(crate) text: &'a str,
    /// The cell the text is written for: that of the first cell, where cells share it.
    pub(crate) anchor: &'a CellReferenceRC,
    /// Which shared formula it is, by sheet and number.
    pub(crate) shared: Option<(usize, u32)>,
}

pub(crate) struct Converter<'a> {
    /// Reads a text as a person types it.
    typed: Parser<'a>,
    /// Reads what the importer made of a cell.
    imported: Parser<'a>,
    /// The defined names, in lower case.
    names: HashSet<String>,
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
            trees: HashMap::new(),
        }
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
        let tree = match written.shared {
            Some(shared) => match self.trees.get(&shared) {
                Some(tree) => tree.clone(),
                None => {
                    let tree = self.tree(&text, written.anchor);
                    self.trees.insert(shared, tree.clone());
                    tree
                }
            },
            None => self.tree(&text, written.anchor),
        }?;
        let here = if (at.row, at.column) == (written.anchor.row, written.anchor.column) {
            Some(text.clone())
        } else {
            let rows = i64::from(at.row) - i64::from(written.anchor.row);
            let cols = i64::from(at.column) - i64::from(written.anchor.column);
            moved(&text, rows, cols).filter(|here| self.tree(here, at).as_ref() == Some(&tree))
        };
        if !has_at(imported)
            && let Some(stored) = here.and_then(|here| file_text(&here, &store))
        {
            return Some(stored);
        }
        let theirs = self.imported.parse(imported, at);
        self.printed(theirs, &tree, at, store)
    }

    /// The same for a defined name, which the importer does not read.
    pub(crate) fn name(
        &mut self,
        text: &str,
        store: impl Fn(&str) -> Option<String>,
    ) -> Option<String> {
        let at = CellReferenceRC {
            sheet: NOWHERE.to_owned(),
            row: 1,
            column: 1,
        };
        let text = without_prefixes(text);
        let tree = self.tree(&text, &at)?;
        if let Some(stored) = file_text(&text, &store) {
            return Some(stored);
        }
        self.printed(tree.clone(), &tree, &at, store)
    }

    /// The tree of the whole of `text`, `None` when it says something a document cannot.
    fn tree(&mut self, text: &str, at: &CellReferenceRC) -> Option<Node> {
        if !balanced(text) {
            return None;
        }
        // The parser stops after one expression without a word. A parenthesis around the text
        // makes what is left over an error, and leaves no mark of its own.
        let tree = self.typed.parse(&format!("({text})"), at);
        let mut bound = Bound::default();
        bound.collect(&tree);
        let more = self.says_more_than_a_document(&tree, &bound);
        (!more).then_some(tree)
    }

    fn says_more_than_a_document(&self, node: &Node, bound: &Bound) -> bool {
        match node {
            Node::ParseErrorKind { .. }
            | Node::WrongReferenceKind { .. }
            | Node::WrongRangeKind { .. }
            | Node::TableNameKind(_) => true,
            Node::NamedFunctionKind { name, .. }
                if !bound.0.contains(&name.to_lowercase())
                    && !self.names.contains(&name.to_lowercase()) =>
            {
                true
            }
            _ => children(node)
                .into_iter()
                .any(|child| self.says_more_than_a_document(child, bound)),
        }
    }

    /// What the importer's reading `theirs` prints as, if that is proven to say what `tree` says.
    fn printed(
        &mut self,
        theirs: Node,
        tree: &Node,
        at: &CellReferenceRC,
        store: impl Fn(&str) -> Option<String>,
    ) -> Option<String> {
        let mut bare = theirs.clone();
        take_added(&mut bare, tree);
        if bare != *tree {
            return None;
        }
        let printed = to_english_string(&theirs, at);
        if self.typed.parse(&printed, at) != theirs {
            return None;
        }
        store(&format!("={printed}"))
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
            // The engine does not name its functions outside itself.
            Node::FunctionKind { kind, args } if format!("{kind:?}") == "Let" => {
                for arg in args.iter().step_by(2) {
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

    use ironcalc::base::expressions::parser::static_analysis::add_implicit_intersection;
    use ironcalc::base::expressions::parser::stringify::to_rc_format;

    use super::*;

    fn at(row: i32, column: i32) -> CellReferenceRC {
        let sheet = "Sheet1".to_owned();
        CellReferenceRC { sheet, row, column }
    }

    fn converter() -> Converter<'static> {
        let sheets = vec!["Sheet1".to_owned(), "Other".to_owned()];
        let names = HashSet::from(["rate".to_owned(), "double".to_owned()]);
        Converter::new(sheets, &HashMap::new(), names)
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
            shared: None,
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
            ("Double(A1)+1", "=Double(A1)+1"),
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
