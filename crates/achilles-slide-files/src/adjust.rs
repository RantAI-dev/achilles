//! The names of the adjust values of each preset shape, in the order in which a deck stores them
//! (the standard's order).

const ONE: [&str; 1] = ["adj"];
const NUMBERED: [&str; 8] = [
    "adj1", "adj2", "adj3", "adj4", "adj5", "adj6", "adj7", "adj8",
];

fn numbered(count: usize) -> &'static [&'static str] {
    NUMBERED.get(..count).unwrap_or(&NUMBERED)
}

/// The names for the shape or line `geom`; none for a shape that has no adjust value.
#[must_use]
pub fn names(geom: &str) -> &'static [&'static str] {
    match geom {
        "triangle" | "parallelogram" | "trapezoid" | "plaque" | "roundRect" | "round1Rect"
        | "snip1Rect" | "donut" | "noSmoking" | "cube" | "can" | "bevel" | "foldedCorner"
        | "sun" | "moon" | "smileyFace" | "bracketPair" | "bracePair" | "leftBracket"
        | "rightBracket" | "chevron" | "homePlate" | "diagStripe" | "octagon" | "plus"
        | "teardrop" | "horizontalScroll" | "verticalScroll" | "star4" | "star8" | "star12"
        | "star16" | "star24" | "star32" => &ONE,
        "pentagon" | "heptagon" => &["hf", "vf"],
        "hexagon" => &["adj", "vf"],
        "decagon" => &["vf"],
        "star5" | "star7" => &["adj", "hf", "vf"],
        "star6" | "star10" => &["adj", "hf"],
        "frame" | "mathPlus" | "mathMinus" | "mathMultiply" | "bentConnector3"
        | "curvedConnector3" => numbered(1),
        "nonIsoscelesTrapezoid"
        | "round2SameRect"
        | "round2DiagRect"
        | "snip2SameRect"
        | "snip2DiagRect"
        | "snipRoundRect"
        | "pie"
        | "chord"
        | "arc"
        | "rightArrow"
        | "leftArrow"
        | "upArrow"
        | "downArrow"
        | "leftRightArrow"
        | "upDownArrow"
        | "stripedRightArrow"
        | "notchedRightArrow"
        | "swooshArrow"
        | "halfFrame"
        | "corner"
        | "leftBrace"
        | "rightBrace"
        | "wedgeRectCallout"
        | "wedgeEllipseCallout"
        | "cloudCallout"
        | "ribbon"
        | "ribbon2"
        | "wave"
        | "doubleWave"
        | "mathEqual"
        | "gear6"
        | "gear9"
        | "bentConnector4"
        | "curvedConnector4" => numbered(2),
        "blockArc"
        | "bentUpArrow"
        | "leftUpArrow"
        | "leftRightUpArrow"
        | "quadArrow"
        | "curvedRightArrow"
        | "curvedLeftArrow"
        | "curvedUpArrow"
        | "curvedDownArrow"
        | "wedgeRoundRectCallout"
        | "ellipseRibbon"
        | "ellipseRibbon2"
        | "leftRightRibbon"
        | "mathDivide"
        | "mathNotEqual"
        | "bentConnector5"
        | "curvedConnector5" => numbered(3),
        "leftArrowCallout"
        | "rightArrowCallout"
        | "upArrowCallout"
        | "downArrowCallout"
        | "leftRightArrowCallout"
        | "upDownArrowCallout"
        | "quadArrowCallout"
        | "bentArrow"
        | "callout1"
        | "accentCallout1"
        | "borderCallout1"
        | "accentBorderCallout1" => numbered(4),
        "uturnArrow" | "circularArrow" | "leftCircularArrow" | "leftRightCircularArrow" => {
            numbered(5)
        }
        "callout2" | "accentCallout2" | "borderCallout2" | "accentBorderCallout2" => numbered(6),
        "callout3" | "accentCallout3" | "borderCallout3" | "accentBorderCallout3" => numbered(8),
        _ => &[],
    }
}
