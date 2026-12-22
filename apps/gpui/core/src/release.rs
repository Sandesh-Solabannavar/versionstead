//! What is known about a candidate release, and release notes as plain parts.

use std::collections::HashMap;

use serde::Serialize;

use crate::{
    model::{Finding, FindingKind, Project},
    text::{month_day, time_ms},
    view::{concerns_dependency, relative_ms},
};

/// How an update's install-script evidence reads: it adds one, it does not, or it was not checked.
pub fn install_script_text(value: Option<bool>) -> &'static str {
    match value {
        Some(true) => "Adds an install script",
        Some(false) => "No new install script",
        None => "Not checked",
    }
}
/// How the candidate version's own deprecation reads: its message, not deprecated, or not checked.
pub fn candidate_deprecation_text(value: Option<Option<&str>>) -> String {
    match value {
        None => "Not checked".into(),
        Some(None) => "Not deprecated".into(),
        Some(Some(message)) => format!("Deprecated: {message}"),
    }
}
/// How the candidate's declared license reads. A missing one is unknown, not a negative signal.
pub fn license_text(value: Option<&str>) -> &str {
    value.filter(|value| !value.is_empty()).unwrap_or("Unknown")
}
/// How provenance reads: attested when deps.dev verified it. Absence is unknown, not "unattested".
pub fn provenance_text(value: Option<bool>) -> &'static str {
    if value == Some(true) { "Provenance attested" } else { "Unknown" }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReleaseAgeKind {
    TooNew,
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAge {
    pub kind: ReleaseAgeKind,
    pub label: String,
    /// The day a release that is too new is old enough.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until_label: Option<String>,
}
/// Where a candidate stands against the cooldown. `None` when the cooldown is off or the release is old
/// enough. An unknown age is never treated as too new.
pub fn release_age(published_at: Option<&str>, cooldown_days: u32, now: i64) -> Option<ReleaseAge> {
    if cooldown_days == 0 {
        return None;
    }
    let Some(published) = published_at.and_then(time_ms) else {
        return Some(ReleaseAge {
            kind: ReleaseAgeKind::Unknown,
            label: "Release age unknown".into(),
            until_label: None,
        });
    };
    // A publisher clock ahead of ours is not a release in the future: it was released just now.
    let released = published.min(now);
    let until = released + i64::from(cooldown_days) * 86_400_000;
    (until > now).then(|| {
        let until = month_day(until);
        ReleaseAge {
            kind: ReleaseAgeKind::TooNew,
            label: format!("Released {} — wait until {until}", relative_ms(released, now)),
            until_label: Some(until),
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateWarningKind {
    InstallScript,
    TooNew,
    DeprecatedCandidate,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdateWarning {
    pub kind: UpdateWarningKind,
    pub text: String,
}
/// Why an update deserves a question before it runs. An unknown release age is not a warning.
pub fn update_warnings(finding: Option<&Finding>, cooldown_days: u32, now: i64) -> Vec<UpdateWarning> {
    let Some(finding) = finding else { return Vec::new() };
    let script = (finding.install_script == Some(true)).then(|| UpdateWarning {
        kind: UpdateWarningKind::InstallScript,
        text: "This update adds an install script, which runs during installation.".into(),
    });
    let young = release_age(finding.published_at.as_deref(), cooldown_days, now)
        .filter(|age| age.kind == ReleaseAgeKind::TooNew)
        .map(|age| UpdateWarning { kind: UpdateWarningKind::TooNew, text: format!("{}.", age.label) });
    let deprecated = finding.candidate_deprecated.iter().flatten().next().map(|message| UpdateWarning {
        kind: UpdateWarningKind::DeprecatedCandidate,
        text: format!(
            "Version {} is deprecated by its publisher: {message}",
            finding.available_version.as_deref().unwrap_or("null")
        ),
    });
    script.into_iter().chain(young).chain(deprecated).collect()
}

/// Direct dependencies whose update candidate was released inside the cooldown, by dependency id with
/// that candidate, so a bulk command leaves out exactly that release.
// ponytail: only the release an update finding describes has a known age, so a newer latest release under
// "Include major updates" is not held back; carry each candidate's publish time if that matters.
pub fn young_dependencies(
    project: &Project,
    findings: &[Finding],
    cooldown_days: u32,
    now: i64,
) -> HashMap<String, String> {
    // Few releases are this young, so only those findings are matched against each dependency.
    let fresh: Vec<_> = findings
        .iter()
        .filter(|finding| {
            finding.kind == FindingKind::Update
                && release_age(finding.published_at.as_deref(), cooldown_days, now)
                    .is_some_and(|age| age.kind == ReleaseAgeKind::TooNew)
        })
        .collect();
    project
        .dependencies
        .iter()
        .filter_map(|dependency| {
            let finding = fresh.iter().find(|finding| concerns_dependency(finding, dependency))?;
            let candidate = finding.available_version.clone().filter(|version| !version.is_empty())?;
            Some((dependency.id.clone(), candidate))
        })
        .collect()
}

// Release notes come from GitHub as Markdown. This reads the subset GitHub's generated notes and the
// release workflow use (headings, bullet lists, paragraphs, **bold** and `code`) into plain parts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteTextKind {
    Text,
    Strong,
    Code,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct NoteText {
    pub kind: NoteTextKind,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NoteBlock {
    Heading { text: Vec<NoteText> },
    Paragraph { text: Vec<NoteText> },
    List { items: Vec<Vec<NoteText>> },
}

/// This repository's pull links read as `#N`: the app opens no pull-request pages.
fn shorten_pull_links(line: &str) -> String {
    const PULL: &str = "https://github.com/Sandesh-Solabannavar/versionstead/pull/";
    let mut parts = line.split(PULL);
    let mut short = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        short += if part.starts_with(|c: char| c.is_ascii_digit()) { "#" } else { PULL };
        short += part;
    }
    short
}

pub fn note_text(line: &str) -> Vec<NoteText> {
    /// The marked text at the start of `rest`, which holds none of its mark's character.
    fn marked<'a>(rest: &'a str, mark: &str) -> Option<&'a str> {
        let inner = rest.strip_prefix(mark)?;
        let (text, after) = inner.split_at(inner.find(&mark[..1])?);
        (!text.is_empty() && after.starts_with(mark)).then_some(text)
    }
    let line = shorten_pull_links(line);
    let mut parts = Vec::new();
    let mut push = |kind, text: &str| {
        if !text.is_empty() {
            parts.push(NoteText { kind, text: text.into() });
        }
    };
    let (mut plain, mut at) = (0, 0);
    while let Some(next) = line[at..].find(['*', '`']) {
        at += next;
        let rest = &line[at..];
        let strong = marked(rest, "**").map(|text| (NoteTextKind::Strong, text, 4));
        match strong.or_else(|| marked(rest, "`").map(|text| (NoteTextKind::Code, text, 2))) {
            Some((kind, text, marks)) => {
                push(NoteTextKind::Text, &line[plain..at]);
                push(kind, text);
                at += text.len() + marks;
                plain = at;
            }
            None => at += 1,
        }
    }
    push(NoteTextKind::Text, &line[plain..]);
    parts
}

fn without_comments(markdown: &str) -> String {
    let mut text = String::with_capacity(markdown.len());
    let mut rest = markdown;
    while let Some(start) = rest.find("<!--") {
        let Some(end) = rest[start + 4..].find("-->") else { break };
        text += &rest[..start];
        rest = &rest[start + 4 + end + 3..];
    }
    text + rest
}
/// The text after `marks` and the blanks that must follow them.
fn after_marks(line: &str, marks: usize) -> Option<&str> {
    let rest = line.get(marks..)?;
    let text = rest.trim_start();
    (marks > 0 && text.len() < rest.len()).then_some(text)
}
fn heading(line: &str) -> Option<&str> {
    let marks = line.bytes().take_while(|b| *b == b'#').count();
    after_marks(line, marks).filter(|_| marks <= 6)
}
fn bullet(line: &str) -> Option<&str> {
    after_marks(line, usize::from(line.starts_with(['*', '-'])))
}

pub fn release_note_blocks(markdown: &str) -> Vec<NoteBlock> {
    fn flush(blocks: &mut Vec<NoteBlock>, paragraph: &mut Vec<String>) {
        if !paragraph.is_empty() {
            blocks.push(NoteBlock::Paragraph { text: note_text(&paragraph.join(" ")) });
            paragraph.clear();
        }
    }
    let mut blocks = Vec::new();
    let mut paragraph = Vec::new();
    for line in without_comments(markdown).split('\n').map(str::trim) {
        let heading = heading(line);
        let item = bullet(line);
        if heading.is_none() && item.is_none() && !line.is_empty() {
            paragraph.push(line.to_owned());
            continue;
        }
        flush(&mut blocks, &mut paragraph);
        if let Some(text) = heading {
            blocks.push(NoteBlock::Heading { text: note_text(text) });
        } else if let Some(item) = item {
            match blocks.last_mut() {
                Some(NoteBlock::List { items }) => items.push(note_text(item)),
                _ => blocks.push(NoteBlock::List { items: vec![note_text(item)] }),
            }
        }
    }
    flush(&mut blocks, &mut paragraph);
    blocks
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct NoteGroup {
    pub title: &'static str,
    pub items: Vec<Vec<NoteText>>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ReleaseSummary {
    /// What changed for someone who uses the app, from GitHub's generated pull-request list.
    pub groups: Vec<NoteGroup>,
    /// Sections written by hand, as written.
    pub written: Vec<NoteBlock>,
    /// "Installing on Windows": only for someone who downloads the installer by hand.
    pub install: Vec<NoteBlock>,
}

/// A generated entry without the " by @author in https://…" GitHub ends it with.
fn entry_title(entry: &str) -> &str {
    let link = entry.rfind(char::is_whitespace).map(|at| entry.split_at(at + 1));
    let Some((before, url)) = link else { return entry };
    // Each word is dropped only with the blanks before it.
    let without = |text: &str, word: &str| {
        let rest = text.strip_suffix(word)?;
        let trimmed = rest.trim_end();
        (trimmed.len() < rest.len()).then_some(trimmed.len())
    };
    let title = url
        .strip_prefix("https://")
        .filter(|rest| !rest.is_empty())
        .and_then(|_| without(before, "in "))
        .map(|end| &entry[..end]);
    let Some(title) = title else { return entry };
    let author = title.rfind(char::is_whitespace).map(|at| title.split_at(at + 1));
    match author {
        Some((before, name)) if name.len() > 1 && name.starts_with('@') => {
            without(before, "by ").map_or(title, |end| &title[..end])
        }
        _ => title,
    }
}
/// The type, whether it breaks, and the text of a "type(scope)!: text" title.
fn commit_prefix(title: &str) -> Option<(&str, bool, &str)> {
    let (kind, rest) = title.split_at(title.bytes().take_while(u8::is_ascii_lowercase).count());
    let rest = match rest.strip_prefix('(') {
        Some(scope) => scope.split_once(')')?.1,
        None => rest,
    };
    let (breaking, rest) = rest.strip_prefix('!').map_or((false, rest), |rest| (true, rest));
    let rest = rest.strip_prefix(':')?;
    let text = rest.trim_start();
    (!kind.is_empty() && text.len() < rest.len() && !text.is_empty()).then_some((kind, breaking, text))
}

/// The release notes as the update drawer shows them. Pull-request titles lose their commit prefix, author
/// and link, and maintenance work is left to the full notes on GitHub.
pub fn release_summary(markdown: &str) -> ReleaseSummary {
    const TITLES: [&str; 5] = ["Breaking changes", "New", "Improved", "Fixed", "Other changes"];
    const MAINTENANCE: [&str; 7] = ["build", "chore", "ci", "docs", "refactor", "style", "test"];
    fn starts(text: &str, prefix: &str) -> bool {
        text.get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix))
    }
    let blank = [' ', '\t'];
    let markdown = without_comments(markdown);
    let mut sections = vec![String::new()];
    for line in markdown.split_inclusive('\n') {
        let start = line.trim_start_matches(blank);
        let marks = start.bytes().take_while(|b| *b == b'#').count();
        let text = start[marks..].trim_start_matches(blank);
        if (1..=6).contains(&marks) && marks + text.len() < start.len() {
            sections.push(text.into());
        } else if let Some(section) = sections.last_mut() {
            section.push_str(line);
        }
    }
    let mut summary = ReleaseSummary::default();
    let mut groups: [Vec<Vec<NoteText>>; 5] = Default::default();
    for (index, section) in sections.iter().enumerate() {
        // "What's changed", with either apostrophe.
        let mut apostrophe = section.chars();
        let changed = starts(section, "what")
            && apostrophe.nth(4).is_some()
            && starts(apostrophe.as_str(), "s changed");
        if index == 0 {
            summary.written.extend(release_note_blocks(section));
        } else if starts(section, "installing on windows") {
            summary.install = release_note_blocks(&format!("## {section}"));
        } else if changed {
            for line in section.lines() {
                let Some(entry) = bullet(line.trim_start_matches(blank)).filter(|entry| !entry.is_empty())
                else {
                    continue;
                };
                let title = entry_title(entry.trim_end_matches(blank));
                let (group, text) = match commit_prefix(title) {
                    Some((_, true, text)) => (0, text),
                    Some((kind, ..)) if MAINTENANCE.contains(&kind) => continue,
                    Some(("feat", _, text)) => (1, text),
                    Some(("perf", _, text)) => (2, text),
                    Some(("fix", _, text)) => (3, text),
                    _ => (4, title),
                };
                let mut rest = text.chars();
                let first: String = rest.next().into_iter().flat_map(char::to_uppercase).collect();
                groups[group].push(note_text(&(first + rest.as_str())));
            }
        } else if !starts(section, "new contributors") {
            summary.written.extend(release_note_blocks(&format!("## {section}")));
        }
    }
    summary.groups = TITLES
        .into_iter()
        .zip(groups)
        .filter(|(_, items)| !items.is_empty())
        .map(|(title, items)| NoteGroup { title, items })
        .collect();
    summary
}
