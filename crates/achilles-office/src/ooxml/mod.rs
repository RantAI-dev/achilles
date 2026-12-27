//! What PowerPoint and Word files share (ECMA-376): the package of parts and relationships,
//! the XML in and out of those parts, and the units and colours of DrawingML.

pub mod address;
pub mod color;
mod color_math;
mod color_presets;
pub mod package_read;
pub mod package_write;
pub mod part_name;
pub mod relationship;
pub mod units;
pub mod xml_in;
pub mod xml_out;
