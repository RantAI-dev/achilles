//! The fields of a style and of the props of a row or column, set one at a time, so a reader of
//! stored values builds them without a tree of the whole value.

use crate::ids::is_id;
use crate::limits::{MAX_FONT_LEN, MAX_FONT_SIZE, MAX_NUM_FMT_LEN, MIN_FONT_SIZE};
use crate::rules::{self, RuleError, require};
use crate::{Border, Edge, Props, SheetState, Style};

/// A stored value that is neither a list nor a map. A whole number is a `Number`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Scalar<'a> {
    Bool(bool),
    Number(f64),
    Text(&'a str),
}

impl<'a> Scalar<'a> {
    fn text(self) -> Result<&'a str, RuleError> {
        match self {
            Self::Text(text) => Ok(text),
            _ => Err(RuleError::Invalid),
        }
    }

    fn number(self) -> Result<f64, RuleError> {
        match self {
            Self::Number(number) => Ok(number),
            _ => Err(RuleError::Invalid),
        }
    }

    /// A flag is stored only when set.
    fn flag(self) -> Result<bool, RuleError> {
        require(self == Self::Bool(true))?;
        Ok(true)
    }

    fn one_of(self, allowed: &[&str]) -> Result<String, RuleError> {
        let text = self.text()?;
        require(allowed.contains(&text))?;
        Ok(text.to_owned())
    }

    fn color(self) -> Result<String, RuleError> {
        let text = self.text()?;
        rules::color(text)?;
        Ok(text.to_owned())
    }

    fn characters(self, max: usize) -> Result<String, RuleError> {
        let text = self.text()?;
        rules::characters(text, max)?;
        Ok(text.to_owned())
    }
}

impl Style {
    /// Sets the field `key`. `border` is a map of sides: see [`Border::set`].
    pub fn set(&mut self, key: &str, value: Scalar<'_>) -> Result<(), RuleError> {
        match key {
            "numFmt" => self.num_fmt = Some(value.characters(MAX_NUM_FMT_LEN)?),
            "bold" => self.bold = value.flag()?,
            "italic" => self.italic = value.flag()?,
            "underline" => self.underline = value.flag()?,
            "strike" => self.strike = value.flag()?,
            "wrap" => self.wrap = value.flag()?,
            "size" => {
                let size = value.number()?;
                require((MIN_FONT_SIZE..=MAX_FONT_SIZE).contains(&size))?;
                self.size = Some(size);
            }
            "font" => self.font = Some(value.characters(MAX_FONT_LEN)?),
            "color" => self.color = Some(value.color()?),
            "fill" => self.fill = Some(value.color()?),
            "align" => self.align = Some(value.one_of(&["left", "center", "right", "justify"])?),
            "vAlign" => self.v_align = Some(value.one_of(&["top", "middle", "bottom"])?),
            _ => return Err(RuleError::Invalid),
        }
        Ok(())
    }
}

impl Border {
    /// Sets the side `key`.
    pub fn set(&mut self, key: &str, edge: Edge) -> Result<(), RuleError> {
        let side = match key {
            "top" => &mut self.top,
            "right" => &mut self.right,
            "bottom" => &mut self.bottom,
            "left" => &mut self.left,
            _ => return Err(RuleError::Invalid),
        };
        *side = Some(edge);
        Ok(())
    }
}

impl Edge {
    /// An edge from its `style` and its optional `color`. It has no other key.
    pub fn new(style: Scalar<'_>, color: Option<Scalar<'_>>) -> Result<Self, RuleError> {
        Ok(Self {
            style: style.one_of(&["thin", "medium", "thick", "double", "dotted", "dashed"])?,
            color: color.map(Scalar::color).transpose()?,
        })
    }
}

impl Props {
    /// Sets the field `key`.
    pub fn set(&mut self, key: &str, value: Scalar<'_>) -> Result<(), RuleError> {
        match key {
            "size" => self.size = Some(rules::size_px(value.number()?)?),
            "hidden" => self.hidden = value.flag()?,
            "style" => {
                let style = value.text()?;
                require(is_id(style))?;
                self.style = Some(style.to_owned());
            }
            _ => return Err(RuleError::Invalid),
        }
        Ok(())
    }
}

impl SheetState {
    pub fn parse(text: &str) -> Result<Self, RuleError> {
        match text {
            "visible" => Ok(Self::Visible),
            "hidden" => Ok(Self::Hidden),
            _ => Err(RuleError::Invalid),
        }
    }
}
