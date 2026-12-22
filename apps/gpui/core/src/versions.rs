//! Strict SemVer comparison and how an update reads.

use std::cmp::Ordering;

use serde::Serialize;

use crate::{
    model::{CheckStatus, Dependency, literals},
    text::Tone,
};

/// Strict SemVer 2.0.0 without its build metadata. Anything else is not classified or compared.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Semver {
    pub core: [u64; 3],
    pub pre: Vec<String>,
}

fn numeric(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
}
fn identifier(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
fn no_leading_zero(part: &str) -> bool {
    part == "0" || !part.starts_with('0')
}

pub fn parse_semver(value: Option<&str>) -> Option<Semver> {
    /// JavaScript's largest safe integer; a larger number is not compared.
    const MAX: u64 = (1 << 53) - 1;
    let value = value?;
    let (value, build) = value.split_once('+').map_or((value, None), |(value, build)| (value, Some(build)));
    if build.is_some_and(|build| !build.split('.').all(identifier)) {
        return None;
    }
    let (core, pre) = value.split_once('-').map_or((value, None), |(core, pre)| (core, Some(pre)));
    let mut parts = core.split('.').map(|part| {
        let number = numeric(part) && no_leading_zero(part);
        number.then(|| part.parse().ok()).flatten().filter(|&number: &u64| number <= MAX)
    });
    let core = [parts.next()??, parts.next()??, parts.next()??];
    if parts.next().is_some() {
        return None;
    }
    let pre: Vec<String> = pre.map(|pre| pre.split('.').map(str::to_owned).collect()).unwrap_or_default();
    pre.iter()
        .all(|part| identifier(part) && (!numeric(part) || no_leading_zero(part)))
        .then_some(Semver { core, pre })
}

/// SemVer precedence: build metadata is ignored and a release outranks its own prereleases.
pub fn compare_semver(a: &Semver, b: &Semver) -> Ordering {
    a.core.cmp(&b.core).then_with(|| match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, _) | (_, true) => a.pre.is_empty().cmp(&b.pre.is_empty()),
        _ => a
            .pre
            .iter()
            .zip(&b.pre)
            .map(|(x, y)| match (numeric(x), numeric(y)) {
                // Without leading zeros, the longer number is the larger one.
                (true, true) => x.len().cmp(&y.len()).then_with(|| x.cmp(y)),
                (x_numeric, y_numeric) => y_numeric.cmp(&x_numeric).then_with(|| x.cmp(y)),
            })
            .find(|order| order.is_ne())
            .unwrap_or_else(|| a.pre.len().cmp(&b.pre.len())),
    })
}

/// Whether `version` is at least `minimum`; false when either is not SemVer.
pub fn version_at_least(version: Option<&str>, minimum: Option<&str>) -> bool {
    match (parse_semver(version), parse_semver(minimum)) {
        (Some(a), Some(b)) => compare_semver(&a, &b).is_ge(),
        _ => false,
    }
}

literals!(UpdateKind { Major = "major", Minor = "minor", Patch = "patch", Prerelease = "prerelease" });

/// How far an update moves, or `None` when either version is not SemVer or the candidate is not
/// newer. Caret semantics decide for 0.x (^0.2.3 stops at 0.3.0 and ^0.0.3 at 0.0.4, so those are
/// major). When only the prerelease tag differs, the target is another prerelease, or the stable
/// release of the same version, which is a patch.
pub fn update_kind(installed: Option<&str>, candidate: Option<&str>) -> Option<UpdateKind> {
    let (from, to) = (parse_semver(installed)?, parse_semver(candidate)?);
    if compare_semver(&to, &from).is_le() {
        return None;
    }
    let ([major, minor, _], [to_major, to_minor, _]) = (from.core, to.core);
    Some(if to.core == from.core {
        if to.pre.is_empty() { UpdateKind::Patch } else { UpdateKind::Prerelease }
    } else if to_major != major || (major == 0 && (to_minor != minor || minor == 0)) {
        UpdateKind::Major
    } else if to_minor != minor {
        UpdateKind::Minor
    } else {
        UpdateKind::Patch
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdateBadge {
    pub label: &'static str,
    pub tone: Tone,
    /// Why a "major" that only caret rules made major is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<&'static str>,
    /// The target is unstable; the "Prerelease" label already says so.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub prerelease: bool,
}

/// The badge for an update's kind.
pub fn update_badge(installed: Option<&str>, candidate: Option<&str>) -> Option<UpdateBadge> {
    let kind = update_kind(installed, candidate)?;
    let zero = |version: Option<&str>| version.is_some_and(|version| version.starts_with("0."));
    Some(UpdateBadge {
        label: match kind {
            UpdateKind::Major => "Major",
            UpdateKind::Minor => "Minor",
            UpdateKind::Patch => "Patch",
            UpdateKind::Prerelease => "Prerelease",
        },
        tone: if kind == UpdateKind::Major { Tone::Warning } else { Tone::Neutral },
        title: (kind == UpdateKind::Major && zero(installed) && zero(candidate))
            .then_some("0.x releases can include breaking changes"),
        prerelease: kind != UpdateKind::Prerelease
            && parse_semver(candidate).is_some_and(|version| !version.pre.is_empty()),
    })
}

literals!(CandidateKind { Any = "any", Compatible = "compatible", Latest = "latest" });

pub fn version_candidate(dependency: &Dependency, kind: CandidateKind) -> String {
    let (available, latest) = (dependency.available_version.as_deref(), dependency.latest_version.as_deref());
    let status = dependency.version_status;
    let version = match kind {
        CandidateKind::Compatible => available,
        CandidateKind::Latest => latest,
        CandidateKind::Any => available.or(latest),
    };
    if let Some(version) = version.filter(|version| !version.is_empty()) {
        let prefix = if kind == CandidateKind::Any && available.is_none() { "Latest " } else { "" };
        let suffix = match status {
            Some(CheckStatus::Checked) => "",
            Some(CheckStatus::Failed) => " · previous, unverified",
            _ => " · unverified",
        };
        return format!("{prefix}{version}{suffix}");
    }
    match status {
        Some(CheckStatus::Checked) if kind == CandidateKind::Compatible => "No compatible update found",
        Some(CheckStatus::Checked) => "No newer release found",
        Some(CheckStatus::Failed) => "Lookup failed",
        Some(CheckStatus::Unsupported) => "Not covered",
        _ => "Not checked",
    }
    .into()
}
