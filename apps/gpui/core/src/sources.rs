//! Where projects come from (`project-sources.ts`, `source-control-status.ts`), and the only web pages
//! the desktop app opens (`apps/desktop/src/navigation.ts`).

use serde::Serialize;

use crate::{
    model::{ApplicationSnapshot, ProviderConnection, ProviderKind, Repository, ToolStatus, literals},
    web::HttpsUrl,
};

/// An example folder in the path style of a platform. It is absolute, as the folder field requires: the
/// field does not expand `~`.
pub fn folder_placeholder(platform: &str) -> &'static str {
    let platform = platform.to_ascii_lowercase();
    if platform.starts_with("win") {
        "D:\\projects\\my-app"
    } else if platform.contains("mac") || platform.contains("darwin") {
        "/Users/you/projects/my-app"
    } else {
        "/home/you/projects/my-app"
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RepositoryLocation {
    pub kind: ProviderKind,
    pub name: String,
}
fn name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"_.-".contains(&byte)
}
/// The repository a pasted github.com or gitlab.com address names, in its https or `git@` form.
pub fn repository_location(input: &str) -> Option<RepositoryLocation> {
    let text = input.trim();
    let (host, path) = match text.strip_prefix("git@").and_then(|rest| rest.split_once(':')) {
        Some((host, path)) if ["github.com", "gitlab.com"].contains(&host) => {
            (host.to_owned(), path.to_owned())
        }
        _ => {
            let url = HttpsUrl::parse(text)?;
            if !url.credentials.is_empty() || url.port.is_some() || url.has_query() || url.has_fragment() {
                return None;
            }
            (url.host, url.path[1..].to_owned())
        }
    };
    let kind = match host.as_str() {
        "github.com" => ProviderKind::Github,
        "gitlab.com" => ProviderKind::Gitlab,
        _ => return None,
    };
    let name = path.strip_suffix('/').unwrap_or(&path);
    let name = name.strip_suffix(".git").unwrap_or(name);
    let parts: Vec<&str> = name.split('/').collect();
    let valid = |part: &&str| !["", ".", ".."].contains(part) && part.bytes().all(name_char);
    let depth = if kind == ProviderKind::Github { parts.len() == 2 } else { parts.len() >= 2 };
    (depth && parts.iter().all(valid)).then(|| RepositoryLocation { kind, name: name.into() })
}
pub fn repository_matches(repository: &Repository, query: &str) -> bool {
    let wanted = repository_location(query).map_or_else(|| query.trim().to_owned(), |location| location.name);
    repository.name.to_lowercase().contains(&wanted.to_lowercase())
}

literals!(ProviderStatus { Attention = "attention", Available = "available", Inactive = "inactive" });
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProviderPresentation {
    pub status: ProviderStatus,
    pub badge: Option<&'static str>,
    /// Shown concealed, followed by `description`.
    pub account: Option<String>,
    pub description: String,
}
/// CLI discovery and a validated provider account are separate capabilities.
pub fn provider_presentation(provider: &ProviderConnection, tool: &ToolStatus) -> ProviderPresentation {
    let shown =
        |status, badge, account, description| ProviderPresentation { status, badge, account, description };
    let set = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    if let Some(error) = set(&provider.error) {
        return shown(ProviderStatus::Attention, Some("Needs attention"), None, error);
    }
    if let Some(account) = set(&provider.account) {
        return if provider.enabled {
            shown(ProviderStatus::Available, None, Some(account), String::new())
        } else {
            let paused = " · Repository scans paused".into();
            shown(ProviderStatus::Inactive, Some("Paused"), Some(account), paused)
        };
    }
    let cli = if provider.kind == ProviderKind::Github { "gh" } else { "glab" };
    // Signed in through the CLI: nothing is wrong, the owner just has not turned scans on yet.
    if tool.available && tool.signed_in == Some(true) {
        let how = if tool.account.is_some() { " with" } else { "Signed in with" };
        let description = format!("{how} the {cli} CLI · Turn on to scan repositories");
        return shown(ProviderStatus::Available, None, tool.account.clone(), description);
    }
    let description = match tool.signed_in {
        _ if !tool.available => format!(
            "{cli} CLI is not installed on this PC. Connect with a read-only token to scan selected repositories."
        ),
        Some(false) => format!(
            "{cli} CLI is not signed in on this PC. Run {cli} auth login, or connect with a read-only token."
        ),
        _ => format!("Available. Connect with a read-only token or your signed-in {cli} CLI."),
    };
    shown(ProviderStatus::Attention, Some("Not connected"), None, description)
}

/// Why protected connections are off on this monitoring host, or `None` when they are available. An
/// older coordinator sends no reason, so it gets a generic one.
pub fn credential_storage_message(app: &ApplicationSnapshot) -> Option<&str> {
    (!app.credential_storage_available).then(|| {
        app.credential_storage_issue.as_deref().unwrap_or(
            "This monitoring host cannot store protected connection credentials. Restart monitoring to load the current build.",
        )
    })
}
/// Where a connection token is kept, for the coordinator's platform.
pub fn credential_storage_location(platform: &str) -> &'static str {
    match platform {
        "win32" => "Stored with Windows DPAPI on this monitoring host.",
        "darwin" => "Stored in the macOS login keychain of this monitoring host.",
        "linux" => "Stored in the login keyring (Secret Service) of this monitoring host.",
        _ => "Stored in this monitoring host's protected credential storage.",
    }
}

/// Any https address, normalized, or `None`: for a link that is shown or exported, not opened.
pub fn safe_external_url(value: &str) -> Option<String> {
    Some(HttpsUrl::parse(value)?.href())
}
/// An https URL on one of these hosts without port, credentials, query or fragment.
fn on_host(value: &str, hosts: &[&str]) -> Option<HttpsUrl> {
    let url = HttpsUrl::parse(value)?;
    (hosts.contains(&url.host.as_str())
        && url.port.is_none()
        && url.credentials.is_empty()
        && !url.has_query()
        && !url.has_fragment())
    .then_some(url)
}
/// The same, and without a trailing "?" or "#" either.
fn plain_path(value: &str, hosts: &[&str]) -> Option<HttpsUrl> {
    on_host(value, hosts).filter(|url| url.query.is_none() && url.fragment.is_none())
}
fn starts_alphanumeric(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphanumeric())
}
pub fn external_advisory_url(value: &str) -> Option<String> {
    let url = plain_path(value, &["osv.dev"])?;
    let id = url.path.strip_prefix("/vulnerability/")?;
    let valid = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    ((1..=150).contains(&id.len()) && id.bytes().all(valid)).then(|| url.href())
}
/// A package page on npmjs.com; the name is checked like the coordinator checks package names.
pub fn external_package_url(value: &str) -> Option<String> {
    let url = plain_path(value, &["www.npmjs.com"])?;
    let name = url.path.strip_prefix("/package/")?;
    let part = |part: &str| starts_alphanumeric(part) && part.bytes().all(name_char);
    let valid = match name.strip_prefix('@') {
        Some(scoped) => scoped.split_once('/').is_some_and(|(scope, name)| part(scope) && part(name)),
        None => part(name),
    };
    (valid && name.len() <= 214).then(|| url.href())
}
/// A GitHub (owner/repo) or GitLab (group[/subgroup]/project) repository page. Every segment starts with
/// a letter or digit, which leaves out GitLab's "/-/" routes and dot or underscore pages.
pub fn external_repository_url(value: &str) -> Option<String> {
    let url = plain_path(value, &["github.com", "gitlab.com"])?;
    let parts: Vec<&str> = url.path[1..].split('/').collect();
    let depth = if url.host == "github.com" { parts.len() == 2 } else { parts.len() >= 2 };
    let valid = |part: &&str| starts_alphanumeric(part) && part.bytes().all(name_char);
    (depth && parts.iter().all(valid)).then(|| url.href())
}
/// The address to open in the owner's browser, or `None` for anything but an advisory, a package, a
/// repository, or a Versionstead release.
pub fn external_application_url(value: &str) -> Option<String> {
    let release = || {
        let url = on_host(value, &["github.com"])?;
        let tag = url.path.strip_prefix("/Sandesh-Solabannavar/versionstead/releases/tag/")?;
        ((1..=100).contains(&tag.len()) && tag.bytes().all(name_char)).then(|| url.href())
    };
    external_advisory_url(value)
        .or_else(|| external_package_url(value))
        .or_else(|| external_repository_url(value))
        .or_else(release)
}
