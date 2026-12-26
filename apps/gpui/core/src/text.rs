//! Small text, time and ordering primitives that JavaScript supplies to the web interface.

use std::{cmp::Ordering, collections::HashMap, hash::Hash};

use jiff::{Timestamp, tz::TimeZone};
use serde::Serialize;

/// How a badge, notice or count is coloured.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Neutral,
    Success,
    Info,
    Warning,
    Error,
}
impl Tone {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Neutral => "neutral",
            Self::Success => "success",
            Self::Info => "info",
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

/// `one` for exactly one, else `one` with an "s".
pub fn plural(count: usize, one: &str) -> String {
    if count == 1 { format!("1 {one}") } else { format!("{count} {one}s") }
}
/// A count with its noun, for a plural that is not `one` + "s".
pub fn plural_of(count: usize, one: &str, many: &str) -> String {
    format!("{count} {}", noun(count, one, many))
}
pub fn noun<'a>(count: usize, one: &'a str, many: &'a str) -> &'a str {
    if count == 1 { one } else { many }
}

/// `Date.parse` for the coordinator's ISO timestamps and bare UTC days, in milliseconds.
pub fn time_ms(value: &str) -> Option<i64> {
    if let Ok(time) = value.parse::<Timestamp>() {
        return Some(time.as_millisecond());
    }
    let day: jiff::civil::Date = value.parse().ok().filter(|_| value.len() == 10)?;
    i64::try_from(day.duration_since(jiff::civil::date(1970, 1, 1)).as_millis()).ok()
}
pub fn now_ms() -> i64 {
    Timestamp::now().as_millisecond()
}

/// `toISOString()`: how the coordinator writes times.
pub fn iso(ms: i64) -> String {
    Timestamp::from_millisecond(ms)
        .map(|time| time.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

/// A local-time date in one of `jiff`'s strftime patterns, or an empty string for an impossible time.
pub fn local_format(ms: i64, pattern: &str) -> String {
    Timestamp::from_millisecond(ms)
        .map(|time| time.to_zoned_datetime(TimeZone::system()).strftime(pattern).to_string())
        .unwrap_or_default()
}
/// `toLocaleString()` in English: "12/22/2026, 3:04:05 PM".
pub fn local_date_time(ms: i64) -> String {
    local_format(ms, "%-m/%-d/%Y, %-I:%M:%S %p")
}
/// The first and last day findings can be snoozed until: tomorrow, and a year from today.
pub fn snooze_days(now: i64) -> (jiff::civil::Date, jiff::civil::Date) {
    let today =
        Timestamp::from_millisecond(now).unwrap_or_default().to_zoned_datetime(TimeZone::system()).date();
    let add = |span: jiff::Span| today.checked_add(span).unwrap_or(today);
    (add(jiff::Span::new().days(1)), add(jiff::Span::new().years(1)))
}
/// The day a key moves to in a calendar, between the first and last that can be chosen: arrows go by a day
/// or a week, and Page Up and Page Down by a month. Without a day yet, any of them chooses the first.
pub fn moved_day(
    key: &str,
    day: Option<jiff::civil::Date>,
    (first, last): (jiff::civil::Date, jiff::civil::Date),
) -> Option<jiff::civil::Date> {
    let span = match key {
        "left" => jiff::Span::new().days(-1),
        "right" => jiff::Span::new().days(1),
        "up" => jiff::Span::new().weeks(-1),
        "down" => jiff::Span::new().weeks(1),
        "pageup" => jiff::Span::new().months(-1),
        "pagedown" => jiff::Span::new().months(1),
        _ => return None,
    };
    let Some(day) = day else { return Some(first) };
    Some(day.checked_add(span).unwrap_or(day).clamp(first, last))
}
/// The moment a day starts here, as the coordinator writes times.
pub fn day_start(day: jiff::civil::Date) -> Option<String> {
    Some(iso(day.to_zoned_datetime(TimeZone::system()).ok()?.timestamp().as_millisecond()))
}
/// "Dec 22".
pub fn month_day(ms: i64) -> String {
    local_format(ms, "%b %-d")
}

/// `localeCompare` in English for the names the interface sorts: punctuation, then digits, then
/// letters without regard to case or accents-as-written, lowercase first where nothing else differs.
// ponytail: only ASCII follows the ICU root order; other characters sort by code point after "z". Add
// icu_collator if names in other scripts must interleave as they do in Chromium.
pub fn compare(a: &str, b: &str) -> Ordering {
    const MARKS: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let primary = |c: char| match c {
        _ if c.is_whitespace() => 0,
        _ if c.is_ascii_digit() || c.is_ascii_alphabetic() => 100 + c.to_ascii_lowercase() as u32,
        _ => MARKS.find(c).map_or(1_000 + c as u32, |index| 1 + index as u32),
    };
    a.chars().map(primary).cmp(b.chars().map(primary)).then_with(|| {
        // Lowercase sorts before uppercase.
        a.chars().map(|c| c.is_uppercase()).cmp(b.chars().map(|c| c.is_uppercase()))
    })
}

/// The items under each key, both in the order they first appeared.
pub(crate) fn grouped<K: Clone + Eq + Hash, T>(
    items: impl IntoIterator<Item = T>,
    key: impl Fn(&T) -> K,
) -> Vec<(K, Vec<T>)> {
    let mut places = HashMap::new();
    let mut groups: Vec<(K, Vec<T>)> = Vec::new();
    for item in items {
        let key = key(&item);
        let place = *places.entry(key.clone()).or_insert(groups.len());
        match groups.get_mut(place) {
            Some((_, group)) => group.push(item),
            None => groups.push((key, vec![item])),
        }
    }
    groups
}

/// Stable filler with the shape of a secret, so hiding it does not move the page.
pub fn redacted_placeholder(value: &str) -> String {
    const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut state = 0x811c_9dc5_u32 as i32;
    for unit in value.encode_utf16() {
        state = (state ^ i32::from(unit)).wrapping_mul(0x0100_0193);
    }
    let shift = |value: i32, by: u32| ((value as u32) >> by) as i32;
    value
        .chars()
        .map(|char| {
            if matches!(char, '@' | '.' | '-' | '_') {
                return char;
            }
            state = (state ^ shift(state, 13)).wrapping_mul(0x85eb_ca6b_u32 as i32);
            state = (state ^ shift(state, 16)).wrapping_mul(0xc2b2_ae35_u32 as i32);
            ALPHABET[state.unsigned_abs() as usize % ALPHABET.len()] as char
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_names_like_an_english_collator() {
        // Order produced by Node's `Intl.Collator("en")`.
        let sorted =
            ["_a", "@acme/ui", "7zip", "eslint", "Eslint", "eslint-plugin", "eslint2", "React", "zod"];
        let mut names = sorted.to_vec();
        names.reverse();
        names.sort_by(|a, b| compare(a, b));
        assert_eq!(names, sorted);
    }

    #[test]
    fn reads_times_and_days() {
        assert_eq!(time_ms("2026-01-02"), time_ms("2026-01-02T00:00:00.000Z"));
        assert_eq!(time_ms("nonsense"), None);
        assert_eq!(time_ms("2026-02-31"), None);
    }

    #[test]
    fn a_snooze_ends_when_its_day_starts_here() {
        let now = time_ms("2026-12-22T12:00:00Z").unwrap();
        let (first, last) = snooze_days(now);
        let start = |day| local_format(time_ms(&day_start(day).unwrap()).unwrap(), "%Y-%m-%d %H:%M");
        assert_eq!(start(first), "2026-12-23 00:00");
        assert_eq!(start(last), "2027-12-22 00:00");
        let to = |key, day| moved_day(key, day, (first, last)).map(|day| day.to_string());
        assert_eq!(to("down", None).as_deref(), Some("2026-12-23"));
        assert_eq!(to("down", Some(first)).as_deref(), Some("2026-12-30"));
        assert_eq!(to("pagedown", Some(first)).as_deref(), Some("2027-01-23"));
        assert_eq!(to("left", Some(first)).as_deref(), Some("2026-12-23"));
        assert_eq!(to("right", Some(last)).as_deref(), Some("2027-12-22"));
        assert_eq!(to("tab", Some(first)), None);
    }

    #[test]
    fn placeholder_matches_the_web_interface() {
        // From `redactedPlaceholder` in apps/web/src/redacted-text.ts.
        assert_eq!(redacted_placeholder("dev@example.com"), PLACEHOLDER);
    }
    const PLACEHOLDER: &str = "bcz@x7f9r39.des";
}
