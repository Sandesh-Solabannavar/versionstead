//! The two browser parsers the rules rely on: `new URL` for https addresses, and `atob`.

/// An https address as `new URL` normalizes it.
// ponytail: an IPv6 or non-ASCII host is refused; add the `url` crate when a real address needs one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HttpsUrl {
    /// `user:password`, encoded; empty without credentials.
    pub credentials: String,
    pub host: String,
    /// Absent for 443, the default.
    pub port: Option<u16>,
    /// Always starts with "/".
    pub path: String,
    pub query: Option<String>,
    pub fragment: Option<String>,
}
impl HttpsUrl {
    pub fn parse(value: &str) -> Option<Self> {
        let text: String =
            value.trim_matches(|c| c <= ' ').chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
        let (scheme, rest) = text.split_once(':')?;
        if !scheme.eq_ignore_ascii_case("https") {
            return None;
        }
        let (rest, fragment) = split_at(rest.trim_start_matches(['/', '\\']), '#');
        let (rest, query) = split_at(rest, '?');
        let (authority, path) = rest.split_at(rest.find(['/', '\\']).unwrap_or(rest.len()));
        let (credentials, address) = authority.rsplit_once('@').unwrap_or(("", authority));
        let (host, port) = address.split_once(':').unwrap_or((address, ""));
        let port = match port {
            "" => None,
            digits if digits.bytes().all(|b| b.is_ascii_digit()) => {
                Some(digits.parse().ok()?).filter(|port| *port != 443)
            }
            _ => return None,
        };
        let (user, password) = credentials.split_once(':').unwrap_or((credentials, ""));
        let userinfo = |text| encode(text, " \"#<>?^`{}/:;=@[\\]|");
        let credentials = match (userinfo(user), userinfo(password)) {
            (user, password) if password.is_empty() => user,
            (user, password) => format!("{user}:{password}"),
        };
        Some(Self {
            credentials,
            host: parse_host(host)?,
            port,
            path: resolve_path(path),
            query: query.map(|query| encode(query, " \"#<>'")),
            fragment: fragment.map(|fragment| encode(fragment, " \"<>`")),
        })
    }
    pub fn origin(&self) -> String {
        let port = self.port.map(|port| format!(":{port}")).unwrap_or_default();
        format!("https://{}{port}", self.host)
    }
    pub fn href(&self) -> String {
        let mut href = self.origin();
        if !self.credentials.is_empty() {
            href.insert_str("https://".len(), &format!("{}@", self.credentials));
        }
        href.push_str(&self.path);
        for (mark, part) in [('?', &self.query), ('#', &self.fragment)] {
            if let Some(part) = part {
                href.push(mark);
                href.push_str(part);
            }
        }
        href
    }
    pub fn has_query(&self) -> bool {
        self.query.as_deref().is_some_and(|query| !query.is_empty())
    }
    pub fn has_fragment(&self) -> bool {
        self.fragment.as_deref().is_some_and(|fragment| !fragment.is_empty())
    }
}
fn split_at(text: &str, mark: char) -> (&str, Option<&str>) {
    text.split_once(mark).map_or((text, None), |(before, after)| (before, Some(after)))
}
fn encode(text: &str, reserved: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for char in text.chars() {
        if char.is_ascii() && !char.is_ascii_control() && !reserved.contains(char) {
            encoded.push(char);
        } else {
            let mut utf8 = [0; 4];
            for byte in char.encode_utf8(&mut utf8).bytes() {
                encoded.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    encoded
}
fn resolve_path(path: &str) -> String {
    let mut segments: Vec<String> = Vec::new();
    let mut parts = path.get(1..).unwrap_or_default().split(['/', '\\']).peekable();
    while let Some(part) = parts.next() {
        let last = parts.peek().is_none();
        match part.to_ascii_lowercase().replace("%2e", ".").as_str() {
            ".." => {
                segments.pop();
            }
            "." => {}
            _ => {
                segments.push(encode(part, " \"#<>?^`{}"));
                continue;
            }
        }
        if last {
            segments.push(String::new());
        }
    }
    format!("/{}", segments.join("/"))
}
fn parse_host(host: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(host.len());
    let mut bytes = host.bytes();
    while let Some(byte) = bytes.next() {
        decoded.push(if byte == b'%' {
            let digit = |byte: Option<u8>| char::from(byte?).to_digit(16);
            (digit(bytes.next())? * 16 + digit(bytes.next())?) as u8
        } else {
            byte.to_ascii_lowercase()
        });
    }
    let host = String::from_utf8(decoded).ok()?.to_ascii_lowercase();
    let forbidden = |c: char| !c.is_ascii() || c <= ' ' || c == '\x7f' || "#%/:<>?@[\\]^|".contains(c);
    if host.is_empty() || host.contains(forbidden) {
        return None;
    }
    let labels = host.strip_suffix('.').unwrap_or(&host);
    let last = labels.rsplit('.').next().unwrap_or_default();
    let numeric = !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()) || number(last).is_some();
    if numeric { ipv4(labels) } else { Some(host) }
}
/// An IPv4 part: decimal, `0x` hexadecimal, or octal after a leading zero.
fn number(text: &str) -> Option<u64> {
    let (digits, radix) = match text.strip_prefix("0x") {
        Some(hex) => (hex, 16),
        None if text.len() > 1 && text.starts_with('0') => (&text[1..], 8),
        None => (text, 10),
    };
    match digits {
        "" => (radix != 10).then_some(0),
        _ if digits.starts_with('+') => None,
        _ => u64::from_str_radix(digits, radix).ok(),
    }
}
fn ipv4(labels: &str) -> Option<String> {
    let parts: Vec<u64> = labels.split('.').map(number).collect::<Option<_>>()?;
    let (last, first) = parts.split_last()?;
    if first.len() > 3 || first.iter().any(|part| *part > 255) || *last >= 256_u64.pow(4 - first.len() as u32)
    {
        return None;
    }
    let high = first.iter().zip([24, 16, 8]).fold(0, |all, (part, shift)| all | part << shift);
    Some(std::net::Ipv4Addr::from((high | last) as u32).to_string())
}

pub fn atob(text: &str) -> Option<Vec<u8>> {
    let mut data: Vec<u8> =
        text.bytes().filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c')).collect();
    if data.len().is_multiple_of(4) {
        for _ in 0..2 {
            if data.last() == Some(&b'=') {
                data.pop();
            }
        }
    }
    if data.len() % 4 == 1 {
        return None;
    }
    let (mut bits, mut held) = (0_u32, 0);
    let mut bytes = Vec::with_capacity(data.len() * 3 / 4);
    for char in data {
        let value = match char {
            b'A'..=b'Z' => char - b'A',
            b'a'..=b'z' => char - b'a' + 26,
            b'0'..=b'9' => char - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bits = bits << 6 | u32::from(value);
        held += 6;
        if held >= 8 {
            held -= 8;
            bytes.push((bits >> held) as u8);
        }
    }
    Some(bytes)
}
