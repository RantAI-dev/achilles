//! Internal owned attribute values shared by the ProseMirror (JSON) and
//! Y-tree validators/repairers. Integers stay distinct from floats so `Full`
//! can reject `2.0` while `Local` accepts integral floats.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::url::{is_language_tag, is_lowercase_uuid, parse_blob_ref, validate_url};
use crate::{AttrSpec, AttrType, Strictness, ViolationKind, YAny};

#[derive(Debug, Clone, PartialEq)]
pub enum Cv {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Arr(Vec<Cv>),
    Map(BTreeMap<String, Cv>),
}

impl Cv {
    pub fn from_value(v: &Value) -> Cv {
        match v {
            Value::Null => Cv::Null,
            Value::Bool(b) => Cv::Bool(*b),
            Value::Number(n) => match n.as_i64() {
                Some(i) => Cv::Int(i),
                None => Cv::Float(n.as_f64().unwrap_or(f64::NAN)),
            },
            Value::String(s) => Cv::Str(s.clone()),
            Value::Array(items) => Cv::Arr(items.iter().map(Cv::from_value).collect()),
            Value::Object(map) => Cv::Map(
                map.iter()
                    .map(|(k, val)| (k.clone(), Cv::from_value(val)))
                    .collect(),
            ),
        }
    }

    pub fn from_yany(v: &YAny) -> Cv {
        Self::from_yany_depth(v, 0)
    }

    fn from_yany_depth(v: &YAny, depth: usize) -> Cv {
        if depth > 32 {
            return Cv::Null;
        }
        match v {
            YAny::Null => Cv::Null,
            YAny::Bool(b) => Cv::Bool(*b),
            YAny::BigInt(i) => Cv::Int(*i),
            YAny::Number(f) => Cv::Float(*f),
            YAny::String(s) => Cv::Str(s.clone()),
            YAny::Array(items) => Cv::Arr(
                items
                    .iter()
                    .map(|i| Cv::from_yany_depth(i, depth + 1))
                    .collect(),
            ),
            YAny::Map(map) => Cv::Map(
                map.iter()
                    .map(|(k, val)| (k.clone(), Cv::from_yany_depth(val, depth + 1)))
                    .collect(),
            ),
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Cv::Null => Value::Null,
            Cv::Bool(b) => Value::Bool(*b),
            Cv::Int(i) => Value::from(*i),
            Cv::Float(f) => serde_json::Number::from_f64(*f).map_or(Value::Null, Value::Number),
            Cv::Str(s) => Value::String(s.clone()),
            Cv::Arr(items) => Value::Array(items.iter().map(Cv::to_value).collect()),
            Cv::Map(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| (k.clone(), v.to_value()))
                    .collect::<serde_json::Map<String, Value>>(),
            ),
        }
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Cv::Null)
    }

    /// Integer value under `Local` rules (BigInt or integral finite float).
    pub fn as_int_local(&self) -> Option<i64> {
        match self {
            Cv::Int(i) => Some(*i),
            Cv::Float(f) => float_to_int(*f),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Cv::Int(i) => Some(*i as f64),
            Cv::Float(f) => Some(*f),
            _ => None,
        }
    }
}

pub fn float_to_int(f: f64) -> Option<i64> {
    if f.is_finite()
        && f.trunc() == f
        && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&f)
    {
        Some(f as i64)
    } else {
        None
    }
}

/// Truncates to at most `max` UTF-8 bytes on a char boundary.
pub fn truncate_bytes(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.get(..end).unwrap_or("").to_string()
}

fn bad(name: &str) -> Option<ViolationKind> {
    Some(ViolationKind::BadAttr {
        attr: name.to_string(),
    })
}

fn enum_ints(spec: &AttrSpec) -> Option<Vec<i64>> {
    spec.allowed_values.as_ref().map(|vals| {
        vals.iter()
            .filter_map(|v| Cv::from_value(v).as_int_local())
            .collect()
    })
}

fn enum_strings(spec: &AttrSpec) -> Option<Vec<String>> {
    spec.allowed_values.as_ref().map(|vals| {
        vals.iter()
            .filter_map(|v| v.as_str().map(ToString::to_string))
            .collect()
    })
}

/// Checks one attribute value. `None` means valid. `siblings` holds the
/// other attribute values of the same node/mark (for `lengthEqualsAttr`).
pub fn check_attr(
    spec: &AttrSpec,
    name: &str,
    value: &Cv,
    siblings: &BTreeMap<String, Cv>,
    mode: Strictness,
) -> Option<ViolationKind> {
    if value.is_null() {
        return if spec.nullable { None } else { bad(name) };
    }
    match spec.attr_type {
        AttrType::Int => check_int(spec, name, value, mode),
        AttrType::String => check_string(spec, name, value),
        AttrType::Bool => {
            if matches!(value, Cv::Bool(_)) {
                None
            } else {
                bad(name)
            }
        }
        AttrType::IntArray => check_int_array(spec, name, value, siblings, mode),
    }
}

fn check_int(spec: &AttrSpec, name: &str, value: &Cv, mode: Strictness) -> Option<ViolationKind> {
    let numeric: f64 = match mode {
        Strictness::Full => match value {
            Cv::Int(i) => *i as f64,
            _ => return bad(name),
        },
        Strictness::Local => match value {
            Cv::Int(i) => *i as f64,
            Cv::Float(f) if float_to_int(*f).is_some() => *f,
            Cv::Float(f) if spec.local_max_float.is_some() && f.is_finite() => *f,
            _ => return bad(name),
        },
    };
    if let Some(min) = spec.min
        && numeric < min as f64
    {
        return bad(name);
    }
    let mut max_f = spec.max.map(|m| m as f64);
    if mode == Strictness::Local
        && let Some(local_max) = spec.local_max_float
    {
        max_f = Some(max_f.map_or(local_max, |m: f64| m.max(local_max)));
    }
    if let Some(max) = max_f
        && numeric > max
    {
        return bad(name);
    }
    if let Some(enum_vals) = enum_ints(spec)
        && !enum_vals.iter().any(|e| *e as f64 == numeric)
    {
        return bad(name);
    }
    None
}

fn check_string(spec: &AttrSpec, name: &str, value: &Cv) -> Option<ViolationKind> {
    let Cv::Str(s) = value else {
        return bad(name);
    };
    if let Some(format) = &spec.format {
        match format.as_str() {
            "url" => {
                if validate_url(s).is_err() {
                    return Some(ViolationKind::UrlNotAllowed);
                }
            }
            "blobSrc" => {
                if parse_blob_ref(s).is_none() {
                    return Some(ViolationKind::BadBlobRef);
                }
            }
            "uuid" => {
                if !is_lowercase_uuid(s) {
                    return bad(name);
                }
            }
            "lang" if !is_language_tag(s) => {
                return bad(name);
            }
            _ => {}
        }
    }
    if let Some(enum_vals) = enum_strings(spec)
        && !enum_vals.contains(s)
    {
        return bad(name);
    }
    if let Some(max_len) = spec.max_len
        && s.len() > max_len
    {
        return bad(name);
    }
    None
}

fn check_int_array(
    spec: &AttrSpec,
    name: &str,
    value: &Cv,
    siblings: &BTreeMap<String, Cv>,
    mode: Strictness,
) -> Option<ViolationKind> {
    let Cv::Arr(items) = value else {
        return bad(name);
    };
    for item in items {
        match mode {
            Strictness::Full => {
                let Cv::Int(i) = item else {
                    return bad(name);
                };
                if spec.allow_zero && *i == 0 {
                    continue;
                }
                if let Some(min) = spec.min
                    && *i < min
                {
                    return bad(name);
                }
                if let Some(max) = spec.max
                    && *i > max
                {
                    return bad(name);
                }
            }
            Strictness::Local => {
                let Some(f) = item.as_f64() else {
                    return bad(name);
                };
                if !f.is_finite() {
                    return bad(name);
                }
                let low = if spec.allow_zero {
                    0.0
                } else {
                    spec.min.map_or(0.0, |m| m as f64)
                };
                let high = spec
                    .local_max_float
                    .or_else(|| spec.max.map(|m| m as f64))
                    .unwrap_or(f64::MAX);
                if !(low..=high).contains(&f) {
                    return bad(name);
                }
            }
        }
    }
    if mode == Strictness::Full
        && let Some(sibling_name) = &spec.length_equals_attr
        && let Some(Cv::Int(expected)) = siblings.get(sibling_name)
        && (*expected < 0 || items.len() != *expected as usize)
    {
        return bad(name);
    }
    None
}

/// Marker returned when an attribute cannot be repaired in place and the
/// owning node/mark must be dropped instead.
#[derive(Debug)]
pub struct Drop;

pub struct RepairOut {
    pub value: Cv,
    pub repaired: bool,
}

fn fallback(spec: &AttrSpec) -> Result<RepairOut, Drop> {
    let default = Cv::from_value(&spec.default);
    if spec.nullable {
        Ok(RepairOut {
            value: Cv::Null,
            repaired: true,
        })
    } else if !default.is_null() {
        Ok(RepairOut {
            value: default,
            repaired: true,
        })
    } else {
        Err(Drop)
    }
}

/// Repairs one attribute toward `Full` validity. `siblings` holds the
/// already-repaired attributes of the same node/mark.
pub fn repair_attr(
    spec: &AttrSpec,
    value: &Cv,
    siblings: &BTreeMap<String, Cv>,
) -> Result<RepairOut, Drop> {
    if value.is_null() {
        if spec.nullable {
            return Ok(RepairOut {
                value: Cv::Null,
                repaired: false,
            });
        }
        let out = fallback(spec)?;
        return Ok(out);
    }
    match spec.attr_type {
        AttrType::Int => repair_int(spec, value),
        AttrType::String => repair_string(spec, value),
        AttrType::Bool => {
            if matches!(value, Cv::Bool(_)) {
                Ok(RepairOut {
                    value: value.clone(),
                    repaired: false,
                })
            } else {
                fallback(spec)
            }
        }
        AttrType::IntArray => repair_int_array(spec, value, siblings),
    }
}

fn repair_int(spec: &AttrSpec, value: &Cv) -> Result<RepairOut, Drop> {
    let (mut iv, mut repaired) = match value {
        Cv::Int(i) => (*i, false),
        Cv::Float(f) if f.is_finite() => {
            let rounded = f.round().clamp(i64::MIN as f64, i64::MAX as f64);
            (rounded as i64, *f != rounded)
        }
        _ => return fallback(spec),
    };
    if let Some(min) = spec.min
        && iv < min
    {
        iv = min;
        repaired = true;
    }
    if let Some(max) = spec.max
        && iv > max
    {
        iv = max;
        repaired = true;
    }
    if let Some(enum_vals) = enum_ints(spec)
        && !enum_vals.contains(&iv)
    {
        let default = Cv::from_value(&spec.default);
        return match default.as_int_local() {
            Some(d) => Ok(RepairOut {
                value: Cv::Int(d),
                repaired: true,
            }),
            None => fallback(spec),
        };
    }
    Ok(RepairOut {
        value: Cv::Int(iv),
        repaired,
    })
}

fn repair_string(spec: &AttrSpec, value: &Cv) -> Result<RepairOut, Drop> {
    let Cv::Str(s) = value else {
        return fallback(spec);
    };
    if let Some(format) = &spec.format {
        let invalid = match format.as_str() {
            "url" => validate_url(s).is_err(),
            "blobSrc" => parse_blob_ref(s).is_none(),
            "uuid" => !is_lowercase_uuid(s),
            "lang" => !is_language_tag(s),
            _ => false,
        };
        if invalid {
            return fallback(spec);
        }
    }
    if let Some(enum_vals) = enum_strings(spec)
        && !enum_vals.contains(s)
    {
        return fallback(spec);
    }
    if let Some(max_len) = spec.max_len
        && s.len() > max_len
    {
        return Ok(RepairOut {
            value: Cv::Str(truncate_bytes(s, max_len)),
            repaired: true,
        });
    }
    Ok(RepairOut {
        value: Cv::Str(s.clone()),
        repaired: false,
    })
}

fn repair_int_array(
    spec: &AttrSpec,
    value: &Cv,
    siblings: &BTreeMap<String, Cv>,
) -> Result<RepairOut, Drop> {
    let Cv::Arr(items) = value else {
        return fallback(spec);
    };
    let mut repaired = false;
    let mut out: Vec<Cv> = Vec::with_capacity(items.len());
    for item in items {
        let (mut iv, item_repaired) = match item {
            Cv::Int(i) => (*i, false),
            Cv::Float(f) if f.is_finite() => {
                let rounded = f.round().clamp(i64::MIN as f64, i64::MAX as f64);
                (rounded as i64, *f != rounded)
            }
            _ => return fallback(spec),
        };
        repaired = repaired || item_repaired;
        if iv == 0 && spec.allow_zero {
            // 0 means unset column width.
        } else {
            if let Some(min) = spec.min
                && iv < min
            {
                iv = min;
                repaired = true;
            }
            if let Some(max) = spec.max
                && iv > max
            {
                iv = max;
                repaired = true;
            }
        }
        out.push(Cv::Int(iv));
    }
    if let Some(sibling_name) = &spec.length_equals_attr
        && let Some(sibling) = siblings.get(sibling_name)
        && let Some(expected) = sibling.as_int_local()
        && (expected < 0 || out.len() != expected as usize)
    {
        return fallback(spec);
    }
    Ok(RepairOut {
        value: Cv::Arr(out),
        repaired,
    })
}
