//! Query string parsing for Work roster routes without requiring the `axum/query` feature.
use achilles_tasks::{
    PageQuery, Result, invalid,
    rosters::{ExpectedVersionQuery, TeamRosterQuery, WorkTeamsQuery},
};

fn pairs(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(query) = raw else {
        return Vec::new();
    };
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (decode(k), decode(v)),
            None => (decode(pair), String::new()),
        })
        .collect()
}

fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%'
            && let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2))
            && let (Some(hi), Some(lo)) = (hex_val(hi), hex_val(lo))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn parse_u32(val: &str, field: &str) -> Result<u32> {
    val.parse::<u32>().map_err(|_| invalid(field))
}

fn parse_i64(val: &str, field: &str) -> Result<i64> {
    val.parse::<i64>().map_err(|_| invalid(field))
}

fn parse_bool(val: &str, field: &str) -> Result<bool> {
    match val {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(invalid(field)),
    }
}

fn set_once<T>(slot: &mut Option<T>, val: T, field: &str) -> Result<()> {
    if slot.is_some() {
        return Err(invalid(field));
    }
    *slot = Some(val);
    Ok(())
}

pub(super) fn page_query(raw: Option<&str>) -> Result<PageQuery> {
    let mut out = PageQuery::default();
    for (k, v) in pairs(raw) {
        match k.as_str() {
            "limit" => set_once(&mut out.limit, parse_u32(&v, "limit")?, "limit")?,
            "cursor" => set_once(&mut out.cursor, v, "cursor")?,
            _ => return Err(invalid(&k)),
        }
    }
    Ok(out)
}

pub(super) fn roster_query(raw: Option<&str>) -> Result<TeamRosterQuery> {
    let mut out = TeamRosterQuery::default();
    for (k, v) in pairs(raw) {
        match k.as_str() {
            "source" => set_once(&mut out.source, v, "source")?,
            "limit" => set_once(&mut out.limit, parse_u32(&v, "limit")?, "limit")?,
            "cursor" => set_once(&mut out.cursor, v, "cursor")?,
            _ => return Err(invalid(&k)),
        }
    }
    Ok(out)
}

pub(super) fn expected_version_query(raw: Option<&str>) -> Result<ExpectedVersionQuery> {
    let mut out = ExpectedVersionQuery::default();
    for (k, v) in pairs(raw) {
        match k.as_str() {
            "expectedVersion" => {
                set_once(
                    &mut out.expected_version,
                    parse_i64(&v, "expectedVersion")?,
                    "expectedVersion",
                )?;
            }
            _ => return Err(invalid(&k)),
        }
    }
    Ok(out)
}

pub(super) fn work_teams_query(raw: Option<&str>) -> Result<WorkTeamsQuery> {
    let mut out = WorkTeamsQuery::default();
    for (k, v) in pairs(raw) {
        match k.as_str() {
            "mine" => set_once(&mut out.mine, parse_bool(&v, "mine")?, "mine")?,
            "projectId" => set_once(&mut out.project_id, v, "projectId")?,
            "productId" => set_once(&mut out.product_id, v, "productId")?,
            "q" => set_once(&mut out.q, v, "q")?,
            "limit" => set_once(&mut out.limit, parse_u32(&v, "limit")?, "limit")?,
            "cursor" => set_once(&mut out.cursor, v, "cursor")?,
            _ => return Err(invalid(&k)),
        }
    }
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "unit tests")]
mod tests {
    use super::*;

    #[test]
    fn parses_work_teams_query_and_rejects_unknown_params() {
        let q = work_teams_query(Some("mine=true&q=launch+squad&limit=25")).unwrap();
        assert_eq!(q.mine, Some(true));
        assert_eq!(q.q.as_deref(), Some("launch squad"));
        assert_eq!(q.limit, Some(25));
        assert!(work_teams_query(Some("unknown=1")).is_err());
        assert!(work_teams_query(Some("mine=yes")).is_err());
    }

    #[test]
    fn parses_expected_version_and_roster_query() {
        let ev = expected_version_query(Some("expectedVersion=2")).unwrap();
        assert_eq!(ev.expected_version, Some(2));
        assert!(expected_version_query(Some("expectedVersion=abc")).is_err());

        let rq = roster_query(Some("source=workOnly&limit=10")).unwrap();
        assert_eq!(rq.source.as_deref(), Some("workOnly"));
        assert_eq!(rq.limit, Some(10));
    }
}
