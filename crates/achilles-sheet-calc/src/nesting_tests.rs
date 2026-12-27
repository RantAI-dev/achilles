//! The bound on the depth of a formula, held against the tree the engine's own parser builds.

#![allow(clippy::unwrap_used, clippy::panic, reason = "tests")]

use std::collections::HashMap;

use ironcalc_base::expressions::parser::{Node, new_parser_english};
use ironcalc_base::expressions::types::CellReferenceRC;

use crate::engine_text::nesting;
use crate::lex::lex;

fn depth(node: &Node) -> usize {
    let deepest = |all: &[Node]| all.iter().map(depth).max().unwrap_or(0);
    match node {
        Node::BooleanKind(_)
        | Node::NumberKind(_)
        | Node::StringKind(_)
        | Node::ErrorKind(_)
        | Node::ReferenceKind { .. }
        | Node::RangeKind { .. }
        | Node::WrongReferenceKind { .. }
        | Node::WrongRangeKind { .. }
        | Node::DefinedNameKind(_)
        | Node::NamedVariableKind { .. }
        | Node::EmptyArgKind => 0,
        Node::ArrayKind(_) => 1,
        Node::OpRangeKind { left, right }
        | Node::OpConcatenateKind { left, right }
        | Node::OpPowerKind { left, right } => 1 + depth(left).max(depth(right)),
        Node::OpSumKind { left, right, .. }
        | Node::OpProductKind { left, right, .. }
        | Node::CompareKind { left, right, .. } => 1 + depth(left).max(depth(right)),
        Node::UnaryKind { right, .. } => 1 + depth(right),
        Node::ImplicitIntersection { child, .. } | Node::SpillRangeOperator { child } => {
            1 + depth(child)
        }
        Node::FunctionKind { args, .. } | Node::NamedFunctionKind { args, .. } => 1 + deepest(args),
        other => panic!("a node the test does not measure: {other:?}"),
    }
}

/// A fixed sequence, so that a failure can be run again.
struct Numbers(u64);

impl Numbers {
    fn below(&mut self, bound: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) % bound
    }

    fn pick<'a>(&mut self, all: &[&'a str]) -> &'a str {
        let at = usize::try_from(self.below(all.len() as u64)).unwrap();
        all.get(at).copied().unwrap()
    }
}

fn expression(random: &mut Numbers, deeper: u32) -> String {
    let mut out = operand(random, deeper);
    for _ in 0..random.below(5) {
        out += random.pick(&["=", "<>", "<=", "&", "+", "-", " - ", "*", "/", "^"]);
        out += &operand(random, deeper);
    }
    out
}

fn operand(random: &mut Numbers, deeper: u32) -> String {
    let mut out = String::new();
    for _ in 0..random.below(8).saturating_sub(5) {
        out += random.pick(&["-", "+"]);
    }
    match random.below(if deeper == 0 { 4 } else { 9 }) {
        4 => out += &format!("({})", expression(random, deeper - 1)),
        5 | 6 => {
            let name = random.pick(&["SUM", "IF", "ABS", "MAX", "nothing"]);
            let arguments: Vec<String> = (0..=random.below(3))
                .map(|_| expression(random, deeper - 1))
                .collect();
            out += &format!("{name}({})", arguments.join(","));
        }
        7 => out += &format!("({}):B2", expression(random, deeper - 1)),
        8 => out += random.pick(&["{1,2;3,4}", "@A1:B2", "@SUM(A1)", "A1#"]),
        _ => {
            out += random.pick(&[
                "1", "2.5e+3", "\"a-b\"", "TRUE", "A1", "A1:B2", "#REF!", "tax",
            ])
        }
    }
    for _ in 0..random.below(8).saturating_sub(6) {
        out += "%";
    }
    out
}

fn bound(body: &str) -> usize {
    nesting(&lex(&format!("={body}")).unwrap())
}

#[test]
fn no_tree_of_the_engine_is_deeper_than_the_bound() {
    let mut parser = new_parser_english(vec!["Sheet1".to_owned()], Vec::new(), HashMap::new());
    let context = CellReferenceRC {
        sheet: "Sheet1".to_owned(),
        row: 1,
        column: 1,
    };
    let mut random = Numbers(1);
    let mut parsed = 0;
    for _ in 0..20_000 {
        let body = expression(&mut random, 3);
        let tree = parser.parse(&body, &context);
        if matches!(tree, Node::ParseErrorKind { .. }) {
            continue;
        }
        parsed += 1;
        assert!(depth(&tree) <= bound(&body), "{body}: {tree:?}");
    }
    assert!(parsed > 15_000, "{parsed}");
}

#[test]
fn the_bound_is_as_deep_as_the_tree_where_precedence_decides() {
    let terms = |term: &str, count: usize| vec![term; count].join("+");
    assert_eq!(bound(&terms("A1*B1", 200)), 200);
    assert_eq!(bound(&terms("2^3*4", 100)), 101);
    assert_eq!(bound(&format!("{}={}", terms("1", 50), terms("1", 80))), 80);
    assert_eq!(bound(&format!("{}&{}", terms("1", 50), "1*1*1")), 50);
    assert_eq!(bound(&format!("SUM(-A1*B1,{})", terms("1", 9))), 9);
}
