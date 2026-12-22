//! Paired PCs: the state of their evidence and connection (`computer-evidence.ts`), when their tools may
//! be updated (`remote-updates.ts`), and pairing links and update requests (`packages/contracts`).

use std::net::Ipv4Addr;

use serde::{Deserialize, Serialize};

use crate::{
    model::{
        ApplicationSnapshot, ConnectedComputer, GlobalToolUpdateRequest, MonitoringSnapshot,
        RemoteUpdateDelivery, RemoteUpdateStatus, literals,
    },
    view::pc_update_hold,
    web::{HttpsUrl, atob},
};

literals!(ConnectionTone { Connected = "connected", Warning = "warning", Idle = "idle" });
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ComputerStatus {
    pub label: &'static str,
    pub tone: ConnectionTone,
}
fn failed(computer: &ConnectedComputer) -> bool {
    computer.error.as_deref().is_some_and(|error| !error.is_empty())
}
/// How a paired PC's connection stands, in words and as the tone of its dot.
pub fn computer_status(computer: &ConnectedComputer) -> ComputerStatus {
    let (label, tone) = if computer.enabled == Some(false) {
        ("Disabled", ConnectionTone::Idle)
    } else if failed(computer) {
        ("Disconnected", ConnectionTone::Warning)
    } else if computer.snapshot_digest.as_deref().is_some_and(|digest| !digest.is_empty()) {
        ("Connected", ConnectionTone::Connected)
    } else {
        ("Connecting…", ConnectionTone::Idle)
    };
    ComputerStatus { label, tone }
}

literals!(LatestEvidence { None = "none", Current = "current", Loading = "loading", Failed = "failed" });
/// Where the page stands with the evidence a paired PC last sent: it sent none, the page holds it, it is
/// being read, or reading it failed. `held` and `unreadable` are the digests the page holds, and last
/// failed to read, for this PC; evidence held from another digest is superseded unless this is `Current`.
pub fn latest_evidence(
    computer: &ConnectedComputer,
    held: Option<&str>,
    unreadable: Option<&str>,
) -> LatestEvidence {
    match computer.snapshot_digest.as_deref() {
        None => LatestEvidence::None,
        digest if held == digest => LatestEvidence::Current,
        digest if unreadable == digest => LatestEvidence::Failed,
        _ => LatestEvidence::Loading,
    }
}
/// The paired PCs whose evidence the page has to fetch: those whose digest it does not hold. A digest
/// whose read failed waits for Retry or newer evidence.
pub fn stale_evidence<'a>(
    computers: &'a [ConnectedComputer],
    held: impl Fn(&str) -> Option<&'a str>,
    unreadable: impl Fn(&str) -> Option<&'a str>,
) -> Vec<&'a ConnectedComputer> {
    computers
        .iter()
        .filter(|computer| {
            latest_evidence(computer, held(&computer.id), unreadable(&computer.id)) == LatestEvidence::Loading
        })
        .collect()
}

/// What the last read of `/api/application` left for the next one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ApplicationPoll {
    /// Sent as `If-None-Match`.
    pub etag: Option<String>,
    polled_text: Option<String>,
}
impl ApplicationPoll {
    /// Takes a response's ETag and body, and returns the snapshot when the body changed. The ETag is kept
    /// only once the body decoded, so a failed decode cannot leave the next poll stuck on HTTP 304.
    pub fn receive(
        &mut self,
        etag: Option<String>,
        text: String,
    ) -> Result<Option<ApplicationSnapshot>, serde_json::Error> {
        let changed = self.polled_text.as_ref() != Some(&text);
        let snapshot = changed.then(|| serde_json::from_str(&text)).transpose()?;
        *self = Self { etag, polled_text: Some(text) };
        Ok(snapshot)
    }
}

/// Why a paired PC's Update now and Update all are held back, as the start of a sentence: the first
/// reason that applies, from this PC's link to it through that PC's own results. `own_label` names this
/// PC: on the paired PC's page, "this PC" means the paired PC.
pub fn remote_update_hold(
    computer: &ConnectedComputer,
    status: Option<&RemoteUpdateStatus>,
    snapshot: Option<&MonitoringSnapshot>,
    own_label: Option<&str>,
) -> Option<String> {
    if computer.enabled == Some(false) {
        return Some("Turn this environment on".into());
    }
    if failed(computer) {
        return Some("Reconnect to this PC".into());
    }
    let Some(status) = status else { return Some("Wait for this PC's update status".into()) };
    if !status.allowed {
        return Some(format!(
            "On {}, allow updates from {} in Connections › Authorized clients",
            computer.label,
            own_label.unwrap_or("this computer")
        ));
    }
    if !status.app_running {
        return Some(format!("Open Versionstead on {}", computer.label));
    }
    pc_update_hold(true, snapshot).map(Into::into)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingIdentity {
    pub version: u32,
    pub origin: String,
    pub fingerprint: String,
    pub device_id: String,
    pub label: String,
    pub code: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvitation {
    pub identity: PairingIdentity,
    pub host: String,
    pub pairing_code: String,
    pub url: String,
}
fn hex(text: &str) -> bool {
    text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn base64url(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn is_uuid(text: &str) -> bool {
    text.split('-').map(str::len).eq([8, 4, 4, 4, 12]) && text.split('-').all(hex)
}
/// Reads a pairing link or its code. The opaque code includes the certificate pin.
pub fn parse_pairing_invitation(value: &str) -> Result<PairingInvitation, String> {
    read_invitation(value)
        .ok_or_else(|| "Paste a valid Versionstead pairing link or code from the other PC.".into())
}
fn read_invitation(value: &str) -> Option<PairingInvitation> {
    let units = |text: &str| text.encode_utf16().count();
    if units(value) > 4096 {
        return None;
    }
    let value = value.trim();
    let (host, code) = if value.starts_with("https://") {
        let url = HttpsUrl::parse(value).filter(|url| url.path == "/" && !url.has_query())?;
        (Some(url.origin()), url.fragment?.strip_prefix("pair=")?.to_owned())
    } else {
        (None, value.to_owned())
    };
    if !(1..=2048).contains(&code.len()) || !base64url(&code) {
        return None;
    }
    let json = String::from_utf8(atob(&code.replace('-', "+").replace('_', "/"))?).ok()?;
    let mut identity: PairingIdentity =
        serde_json::from_str(json.strip_prefix('\u{feff}').unwrap_or(&json)).ok()?;
    let origin = normalize_peer_origin(&identity.origin).ok()?;
    let valid = identity.version == 1
        && host.is_none_or(|host| host == origin)
        && identity.fingerprint.len() == 64
        && hex(&identity.fingerprint)
        && is_uuid(&identity.device_id)
        && identity.code.len() == 43
        && base64url(&identity.code)
        && (1..=100).contains(&units(&identity.label))
        && !identity.label.contains(|c: char| c < ' ');
    identity.origin.clone_from(&origin);
    valid.then(|| PairingInvitation {
        identity,
        url: format!("{origin}/#pair={code}"),
        host: origin,
        pairing_code: code,
    })
}
/// The dotted form only: no leading zeros, hexadecimal, or short forms.
fn ipv4(value: &str) -> Option<[u8; 4]> {
    value.parse::<Ipv4Addr>().ok().map(|address| address.octets())
}
pub fn is_tailscale_peer_address(value: &str) -> bool {
    matches!(ipv4(value), Some([100, 64..=127, ..]))
}
/// A loopback, LAN, or Tailscale address: the only hosts a paired PC may have.
pub fn private_peer_address(value: &str) -> bool {
    matches!(ipv4(value), Some([10 | 127, ..] | [192, 168, ..] | [172, 16..=31, ..] | [100, 64..=127, ..]))
}
pub fn normalize_peer_origin(value: &str) -> Result<String, String> {
    let address = if value.contains("://") { value.to_owned() } else { format!("https://{value}") };
    let https = address.trim_start().get(..6).is_some_and(|scheme| scheme.eq_ignore_ascii_case("https:"));
    let url = match HttpsUrl::parse(&address) {
        // Chromium's own words for an address that is none.
        None if https => return Err("Failed to construct 'URL': Invalid URL".into()),
        url => url,
    };
    url.filter(|url| {
        private_peer_address(&url.host)
            && url.credentials.is_empty()
            && url.path == "/"
            && !url.has_query()
            && !url.has_fragment()
    })
    .map(|url| url.origin())
    .ok_or_else(|| "Use an HTTPS address on your LAN or Tailscale network.".into())
}
/// The invitation to send for a typed host and pairing code.
pub fn remote_pairing_fields(host: &str, pairing_code: &str) -> Result<String, String> {
    let parsed = parse_pairing_invitation(pairing_code)?;
    if normalize_peer_origin(host.trim())? != parsed.host {
        return Err("The host does not match this pairing code. Paste a new link from that PC.".into());
    }
    Ok(parsed.url)
}

/// Whether an update request may reach a package manager's command line. `model.rs` accepts any text; the
/// contract, and this, take a 32-digit id and a plain release version.
pub fn valid_update_request(request: &GlobalToolUpdateRequest) -> bool {
    request.installation_id.len() == 32
        && hex(&request.installation_id)
        && (1..=100).contains(&request.expected_version.encode_utf16().count())
        && valid_target_version(&request.target_version)
}
/// `1.2.3`, with build metadata at most: never a prerelease, range, tag, or option.
pub fn valid_target_version(version: &str) -> bool {
    let (release, build) = version.split_once('+').map_or((version, None), |(a, b)| (a, Some(b)));
    let mut parts = release.split('.');
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let meta = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'-';
    version.len() <= 100
        && parts.clone().count() == 3
        && parts.all(digits)
        && build.is_none_or(|build| !build.is_empty() && build.bytes().all(meta))
}
/// The same for a paired PC's request: check it before anything runs.
pub fn valid_remote_delivery(delivery: &RemoteUpdateDelivery) -> bool {
    let from = |id: &str, label: &str| {
        id.len() == 36
            && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
            && label.encode_utf16().count() <= 100
    };
    delivery.start.as_ref().is_none_or(|start| {
        from(&start.request_id, &start.client_label) && valid_update_requests(&start.items)
    }) && delivery.app.as_ref().is_none_or(|app| from(&app.request_id, &app.client_label))
}
/// One Update all: 1 to 1000 valid requests. The runner still refuses a repeated installation.
pub fn valid_update_requests(items: &[GlobalToolUpdateRequest]) -> bool {
    (1..=1000).contains(&items.len()) && items.iter().all(valid_update_request)
}
