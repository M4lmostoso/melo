//! Which `Authentication-Results` header of a message may be believed.
//!
//! Anyone can write that header (RFC 8601 §1.6): only the one added by the
//! server that received the mail for this account says anything about the
//! sender. Header lines are prepended in transit, so ours sits above whatever
//! arrived with the message — but `mail_parser::Message::header()` returns the
//! LAST occurrence, i.e. the one a sender is most likely to have written.
//!
//! A line counts when its authserv-id belongs to the account's own mail
//! service, or when it stands above every `Received` line (only the last
//! server can write there). With no such line there is no verdict: an unknown
//! badge is honest, a green one copied from the sender is not.
//!
//! Known limit: a server that neither writes the header nor strips forged ones
//! (RFC 8601 §5 requires the latter) lets a sender who uses its name through.

use super::types::ImapConfig;

/// Services whose servers sign with another domain than the one in the
/// account's address or IMAP host: (domains of the account, domains they sign with).
const SERVICE_DOMAINS: &[(&[&str], &[&str])] = &[
    (
        &["outlook.com", "hotmail.com", "live.com", "msn.com", "office365.com", "office.com"],
        &["microsoft.com", "outlook.com"],
    ),
    (&["gmail.com", "googlemail.com"], &["google.com"]),
    (&["icloud.com", "me.com", "mac.com"], &["icloud.com", "apple.com"]),
    (&["ionos.it", "ionos.com", "ionos.de", "1and1.com", "1und1.de"], &["kundenserver.de"]),
    (&["yahoo.com", "yahoo.it", "ymail.com", "aol.com"], &["yahoo.com", "aol.com"]),
    (&["fastmail.com", "fastmail.fm"], &["messagingengine.com"]),
];

/// The domains an account's own receiving servers sign with.
#[derive(Debug, Clone, Default)]
pub struct AuthTrust {
    domains: Vec<String>,
}

impl AuthTrust {
    pub fn from_config(config: &ImapConfig) -> Self {
        let address_domain = |s: &str| s.rsplit_once('@').and_then(|(_, d)| organisation_domain(d));
        let own: Vec<String> = [
            organisation_domain(&config.host),
            address_domain(&config.username),
            config.account_email.as_deref().and_then(address_domain),
        ]
        .into_iter()
        .flatten()
        .collect();

        let mut domains = own.clone();
        for (accounts, signers) in SERVICE_DOMAINS {
            if own.iter().any(|d| accounts.contains(&d.as_str())) {
                domains.extend(signers.iter().map(|s| s.to_string()));
            }
        }
        domains.sort();
        domains.dedup();
        Self { domains }
    }

    fn covers(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        self.domains.iter().any(|d| {
            host == *d || host.strip_suffix(d.as_str()).is_some_and(|rest| rest.ends_with('.'))
        })
    }
}

/// `imaps.aruba.it` → `aruba.it`, `mail.example.co.uk` → `example.co.uk`.
/// None for `localhost`, bare names and IP addresses (a local DavMail bridge).
fn organisation_domain(host: &str) -> Option<String> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|l| l.is_empty()) {
        return None;
    }
    let second = labels[labels.len() - 2];
    let country_second_level = labels[labels.len() - 1].len() == 2
        && matches!(second, "co" | "com" | "org" | "net" | "gov" | "edu" | "ac" | "gob" | "or" | "ne");
    let keep = if country_second_level { 3 } else { 2 };
    if labels.len() < keep {
        return None;
    }
    Some(labels[labels.len() - keep..].join("."))
}

enum Line {
    Received { by_own: bool },
    Results { value: String, id: Option<String> },
}

/// The value of the header(s) to believe, unfolded; several lines our server
/// wrote together (iCloud writes one per check) are joined with `; `.
pub fn trusted_results(
    raw: &[u8],
    message: &mail_parser::Message,
    trust: &AuthTrust,
) -> Option<String> {
    let lines: Vec<Line> = message
        .headers()
        .iter()
        .filter_map(|h| {
            let value = || super::client::raw_header_value(raw, h);
            if h.name().eq_ignore_ascii_case("Received") {
                let by_own = value()
                    .and_then(|v| received_by(&v))
                    .is_some_and(|host| trust.covers(&host));
                Some(Line::Received { by_own })
            } else if h.name().eq_ignore_ascii_case("Authentication-Results") {
                let value = value()?;
                let id = authserv_id(&value);
                Some(Line::Results { value, id })
            } else {
                None
            }
        })
        .collect();

    let first_received = lines.iter().position(|l| matches!(l, Line::Received { .. }))?;

    for (i, line) in lines.iter().enumerate() {
        let Line::Results { value, id } = line else { continue };
        // The next Received below: when our own server wrote it, everything
        // between here and there was added after the mail reached us.
        let above_own_hop = lines[i..]
            .iter()
            .find_map(|l| match l {
                Line::Received { by_own } => Some(*by_own),
                _ => None,
            })
            .unwrap_or(false);
        let believed = match id {
            Some(id) => trust.covers(id) || i < first_received,
            // Exchange Online writes no id for consumer mailboxes.
            None => above_own_hop || i < first_received,
        };
        if !believed {
            continue;
        }
        if !above_own_hop {
            return Some(value.clone());
        }
        let block: Vec<&str> = lines[i..]
            .iter()
            .map_while(|l| match l {
                Line::Results { value, .. } => Some(value.as_str()),
                Line::Received { .. } => None,
            })
            .collect();
        return Some(block.join("; "));
    }
    None
}

/// The server name a value starts with; None when it starts with a result
/// (`spf=pass …`) instead.
fn authserv_id(value: &str) -> Option<String> {
    let mut rest = value.trim_start();
    // A comment may come first.
    while rest.starts_with('(') {
        rest = rest.split_once(')')?.1.trim_start();
    }
    let id = rest
        .split(|c: char| c == ';' || c == '(' || c.is_whitespace())
        .next()?
        .trim_matches('"');
    (!id.is_empty() && !id.contains('=')).then(|| id.to_string())
}

/// The host after `by` in a `Received` value.
fn received_by(value: &str) -> Option<String> {
    let mut words = value.split_whitespace();
    words.find(|w| w.eq_ignore_ascii_case("by"))?;
    let host = words.next()?.trim_end_matches(';');
    (!host.is_empty()).then(|| host.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(host: &str, username: &str, email: Option<&str>) -> ImapConfig {
        ImapConfig {
            host: host.into(),
            port: 993,
            security: "tls".into(),
            username: username.into(),
            password: String::new(),
            auth_method: "password".into(),
            accept_invalid_certs: false,
            account_email: email.map(Into::into),
        }
    }

    fn pick(headers: &str, trust: &AuthTrust) -> Option<String> {
        let raw = format!("{headers}From: Bank <x@bank.example>\r\nSubject: t\r\n\r\nhi\r\n");
        let message = mail_parser::MessageParser::default().parse(raw.as_bytes()).unwrap();
        trusted_results(raw.as_bytes(), &message, trust)
    }

    fn aruba() -> AuthTrust {
        AuthTrust::from_config(&config("imaps.aruba.it", "me@mydomain.it", None))
    }

    const OWN_HOP: &str = "Received: from evil (1.2.3.4) by mx1.ad.aruba.it; Fri, 1 Jan 2027 10:00:00 +0000\r\n";

    #[test]
    fn our_servers_verdict_wins_over_one_the_sender_wrote() {
        let got = pick(
            &format!(
                "Authentication-Results: mx1.ad.aruba.it; dmarc=fail\r\n{OWN_HOP}\
                 Authentication-Results: mx1.ad.aruba.it; dmarc=pass\r\n"
            ),
            &aruba(),
        );
        assert_eq!(got.as_deref(), Some("mx1.ad.aruba.it; dmarc=fail"));
    }

    #[test]
    fn a_verdict_of_somebody_elses_server_is_no_verdict() {
        let got = pick(
            &format!("{OWN_HOP}Authentication-Results: mx.microsoft.com 1; dmarc=pass\r\n"),
            &aruba(),
        );
        assert_eq!(got, None);
    }

    #[test]
    fn our_line_is_found_below_our_received_and_past_foreign_ones() {
        let got = pick(
            &format!(
                "{OWN_HOP}Authentication-Results: ppops.net; spf=pass\r\n\
                 Authentication-Results: mx1.ad.aruba.it;\r\n\tdkim=pass header.d=bank.example\r\n"
            ),
            &aruba(),
        );
        assert_eq!(got.as_deref(), Some("mx1.ad.aruba.it; dkim=pass header.d=bank.example"));
    }

    #[test]
    fn a_line_above_every_received_is_the_last_servers_whatever_its_name() {
        let got = pick(
            &format!("Authentication-Results: unknown.example; spf=pass\r\n{OWN_HOP}"),
            &aruba(),
        );
        assert_eq!(got.as_deref(), Some("unknown.example; spf=pass"));
        // Without any Received nothing tells who wrote it.
        assert_eq!(pick("Authentication-Results: unknown.example; spf=pass\r\n", &aruba()), None);
    }

    #[test]
    fn lines_written_together_are_joined_only_above_our_own_hop() {
        let icloud = AuthTrust::from_config(&config("imap.mail.me.com", "me", Some("me@icloud.com")));
        let got = pick(
            "Received: by store.icloud.com; x\r\n\
             Authentication-Results: dmarc.icloud.com; dmarc=pass\r\n\
             Authentication-Results: spf.icloud.com; spf=pass\r\n\
             Received: from a by mx01.icloud.com; x\r\n\
             Authentication-Results: dkim.icloud.com; dkim=pass\r\n",
            &icloud,
        );
        assert_eq!(
            got.as_deref(),
            Some("dmarc.icloud.com; dmarc=pass; spf.icloud.com; spf=pass")
        );
    }

    #[test]
    fn a_bridge_on_localhost_trusts_the_address_domain() {
        let trust = AuthTrust::from_config(&config("localhost", "DOMAIN\\me", Some("me@mail.company.com")));
        assert!(trust.covers("mail.company.com"));
        assert!(!trust.covers("mx.microsoft.com"));
        assert!(!trust.covers("evilcompany.com"));
        assert!(!trust.covers("localhost"));
    }

    #[test]
    fn hosted_services_sign_with_their_own_domain() {
        let trust = AuthTrust::from_config(&config("outlook.office365.com", "me@firm.it", None));
        assert!(trust.covers("mx.microsoft.com"));
        let got = pick(
            "Received: from a by b.prod.outlook.com; x\r\n\
             Authentication-Results: spf=pass smtp.mailfrom=bank.example; dmarc=pass\r\n\
             Received: from c by d.mail.protection.outlook.com; x\r\n",
            &trust,
        );
        assert!(got.unwrap().starts_with("spf=pass"));
    }

    #[test]
    fn organisation_domains() {
        assert_eq!(organisation_domain("imap.x.co.uk").as_deref(), Some("x.co.uk"));
        assert_eq!(organisation_domain("co.uk"), None);
        assert_eq!(organisation_domain("127.0.0.1"), None);
        assert_eq!(organisation_domain("localhost"), None);
    }
}
