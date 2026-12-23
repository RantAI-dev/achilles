//! The shape names of OOXML `prstGeom`, in the same spelling, and the names of lines.

use crate::value::{Plain, RuleError, one_of};

/// All 177 names of the standard that are not lines: the `geom` of a shape and of an image.
#[rustfmt::skip]
pub const SHAPES: [&str; 177] = [
    "lineInv", "triangle", "rtTriangle", "rect", "diamond", "parallelogram", "trapezoid",
    "nonIsoscelesTrapezoid", "pentagon", "hexagon", "heptagon", "octagon", "decagon", "dodecagon",
    "star4", "star5", "star6", "star7", "star8", "star10", "star12", "star16", "star24", "star32",
    "roundRect", "round1Rect", "round2SameRect", "round2DiagRect", "snipRoundRect", "snip1Rect",
    "snip2SameRect", "snip2DiagRect", "plaque", "ellipse", "teardrop", "homePlate", "chevron",
    "pieWedge", "pie", "blockArc", "donut", "noSmoking", "rightArrow", "leftArrow", "upArrow",
    "downArrow", "stripedRightArrow", "notchedRightArrow", "bentUpArrow", "leftRightArrow",
    "upDownArrow", "leftUpArrow", "leftRightUpArrow", "quadArrow", "leftArrowCallout",
    "rightArrowCallout", "upArrowCallout", "downArrowCallout", "leftRightArrowCallout",
    "upDownArrowCallout", "quadArrowCallout", "bentArrow", "uturnArrow", "circularArrow",
    "leftCircularArrow", "leftRightCircularArrow", "curvedRightArrow", "curvedLeftArrow",
    "curvedUpArrow", "curvedDownArrow", "swooshArrow", "cube", "can", "lightningBolt", "heart",
    "sun", "moon", "smileyFace", "irregularSeal1", "irregularSeal2", "foldedCorner", "bevel",
    "frame", "halfFrame", "corner", "diagStripe", "chord", "arc", "leftBracket", "rightBracket",
    "leftBrace", "rightBrace", "bracketPair", "bracePair", "callout1", "callout2", "callout3",
    "accentCallout1", "accentCallout2", "accentCallout3", "borderCallout1", "borderCallout2",
    "borderCallout3", "accentBorderCallout1", "accentBorderCallout2", "accentBorderCallout3",
    "wedgeRectCallout", "wedgeRoundRectCallout", "wedgeEllipseCallout", "cloudCallout", "cloud",
    "ribbon", "ribbon2", "ellipseRibbon", "ellipseRibbon2", "leftRightRibbon", "verticalScroll",
    "horizontalScroll", "wave", "doubleWave", "plus", "flowChartProcess", "flowChartDecision",
    "flowChartInputOutput", "flowChartPredefinedProcess", "flowChartInternalStorage",
    "flowChartDocument", "flowChartMultidocument", "flowChartTerminator", "flowChartPreparation",
    "flowChartManualInput", "flowChartManualOperation", "flowChartConnector",
    "flowChartPunchedCard", "flowChartPunchedTape", "flowChartSummingJunction", "flowChartOr",
    "flowChartCollate", "flowChartSort", "flowChartExtract", "flowChartMerge",
    "flowChartOfflineStorage", "flowChartOnlineStorage", "flowChartMagneticTape",
    "flowChartMagneticDisk", "flowChartMagneticDrum", "flowChartDisplay", "flowChartDelay",
    "flowChartAlternateProcess", "flowChartOffpageConnector", "actionButtonBlank",
    "actionButtonHome", "actionButtonHelp", "actionButtonInformation", "actionButtonForwardNext",
    "actionButtonBackPrevious", "actionButtonEnd", "actionButtonBeginning", "actionButtonReturn",
    "actionButtonDocument", "actionButtonSound", "actionButtonMovie", "gear6", "gear9", "funnel",
    "mathPlus", "mathMinus", "mathMultiply", "mathDivide", "mathEqual", "mathNotEqual",
    "cornerTabs", "squareTabs", "plaqueTabs", "chartX", "chartStar", "chartPlus",
];

/// The `geom` of a line. `straight` is OOXML `line` or `straightConnector1`.
#[rustfmt::skip]
pub const LINES: [&str; 9] = [
    "straight", "bentConnector2", "bentConnector3", "bentConnector4", "bentConnector5",
    "curvedConnector2", "curvedConnector3", "curvedConnector4", "curvedConnector5",
];

/// The `geom` of a shape or an image.
pub fn shape<'a>(value: impl Plain<'a>) -> Result<&'static str, RuleError> {
    one_of(value, &SHAPES)
}

/// The `geom` of a line.
pub fn line_shape<'a>(value: impl Plain<'a>) -> Result<&'static str, RuleError> {
    one_of(value, &LINES)
}
