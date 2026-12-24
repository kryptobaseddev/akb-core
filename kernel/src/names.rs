//! What may be used as a name. A name says what something is; revisions and dates are kept elsewhere.

#[derive(Debug)]
struct Token {
    text: String,
    /// Characters between the previous token and this one.
    gap: String,
    number: bool,
}

fn tokens(s: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let (mut text, mut gap) = (String::new(), String::new());
    for c in s.chars() {
        if c.is_alphanumeric() {
            text.extend(c.to_lowercase());
        } else {
            if !text.is_empty() {
                out.push(Token { number: digits(&text), text: std::mem::take(&mut text), gap: std::mem::take(&mut gap) });
            }
            gap.push(c);
        }
    }
    if !text.is_empty() {
        out.push(Token { number: digits(&text), text, gap });
    }
    out
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

const COUNTED: &[&str] = &["version", "versions", "ver", "vers", "rev", "revision", "release", "edition", "iteration", "draft"];
const ENDINGS: &[&str] = &["latest", "final", "obsolete", "deprecated", "outdated", "superseded"];
const BRACKETED: &[&str] = &["new", "old", "copy", "current", "updated", "draft", "previous", "legacy"];
const ORDINALS: &[&str] = &["first", "second", "third", "fourth", "fifth"];

fn year(s: &str) -> bool {
    s.len() == 4 && digits(s) && ("1990"..="2099").contains(&s)
}
fn ordinal(s: &str) -> bool {
    ORDINALS.contains(&s) || ["st", "nd", "rd", "th"].iter().any(|x| s.strip_suffix(x).is_some_and(digits))
}

/// The part of `name` that is a version, or None. `key` is true for dotted keys, false for titles.
pub fn versioned(name: &str, key: bool, dates: bool, allowed: &[&str]) -> Option<String> {
    let mut t = tokens(name);
    for phrase in allowed {
        let p = tokens(phrase);
        if p.is_empty() {
            continue;
        }
        let mut i = 0;
        while i + p.len() <= t.len() {
            if p.iter().enumerate().all(|(j, x)| x.text == t[i + j].text) {
                t.splice(i..i + p.len(), [Token { text: "\u{1}".into(), gap: " ".into(), number: false }]);
            }
            i += 1;
        }
    }
    let joined = |a: usize, b: usize| {
        let mut s = t[a].text.clone();
        for x in &t[a + 1..=b] {
            s.push_str(&x.gap);
            s.push_str(&x.text);
        }
        Some(s)
    };
    for i in 0..t.len() {
        let w = t[i].text.as_str();
        let next = t.get(i + 1);
        // v2, v10b, "v 2", version3, "rev. 4", "2nd edition"
        let after_v = w.strip_prefix('v').is_some_and(|r| {
            let r = r.strip_suffix(|c: char| c.is_ascii_lowercase()).unwrap_or(r);
            digits(r)
        });
        let glued = COUNTED.iter().any(|c| w.strip_prefix(c).is_some_and(digits));
        if after_v || glued {
            return Some(w.to_string());
        }
        if (w == "v" || COUNTED.contains(&w)) && next.is_some_and(|n| n.number) {
            return joined(i, i + 1);
        }
        if ordinal(w) && next.is_some_and(|n| COUNTED.contains(&n.text.as_str())) {
            return joined(i, i + 1);
        }
        // 2026-12-23, 2026, fy26
        if t[i].number && year(w) {
            let date = t.get(i + 2).is_some_and(|c| c.number && c.text.len() == 2) && next.is_some_and(|n| n.number && n.text.len() == 2);
            if date || !t.get(i + 1).is_some_and(|n| n.number && n.gap == ".") {
                if dates {
                    return if date { joined(i, i + 2) } else { Some(w.to_string()) };
                }
                continue;
            }
        }
        if dates && w.strip_prefix("fy").is_some_and(|r| digits(r) && (r.len() == 2 || r.len() == 4)) {
            return Some(w.to_string());
        }
        // 1.2.3 anywhere; 1.2 in a key, or closing off a title such as "Node 22.18"
        if t[i].number && next.is_some_and(|n| n.number && n.gap == ".") {
            let three = t.get(i + 2).is_some_and(|n| n.number && n.gap == ".");
            let measured = t.get(i + 2).is_some_and(|n| n.gap.trim().is_empty() || n.gap.contains('%'));
            let after_word = i > 0 && !t[i - 1].number && t[i].gap == " ";
            if three || key || (after_word && !measured && !name.trim_end().ends_with('%')) {
                return joined(i, if three { i + 2 } else { i + 1 });
            }
        }
        if i > 0 && next.is_none() {
            let closed = t[i].gap.contains(['(', '[', '-', '_']);
            if (ENDINGS.contains(&w) && (key || closed)) || (BRACKETED.contains(&w) && t[i].gap.contains(['(', '['])) {
                return Some(w.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_found() {
        for (n, key) in [
            ("returns.window.v2", true), ("returns-v2", true), ("api_v10b", true), ("policy.version-3", true),
            ("policy.rev4", true), ("iso.1.2.3", true), ("python.3.12", true), ("returns.policy-final", true),
            ("returns.2026", true), ("holiday.2026-12-01", true), ("tax.fy26", true),
            ("Return window v2", false), ("Return window (v 2)", false), ("Policy, version 3", false),
            ("Handbook 2nd edition", false), ("Second draft", false), ("Node 22.18", false), ("App 1.4.0", false),
            ("Returns (old)", false), ("Returns - final", false), ("Returns 2026", false), ("Rev. 7 of the form", false),
        ] {
            assert!(versioned(n, key, true, &[]).is_some(), "{n}");
        }
    }
    #[test]
    fn ordinary_names_pass() {
        for (n, key) in [
            ("returns.window", true), ("ipv4.range", true), ("oauth2.scopes", true), ("http2", true), ("iso.27001", true),
            ("assay.b157", true), ("customer.how-old", true), ("final", true), ("vat.rate", true), ("w2", true), ("n.38", true),
            ("Are all sales final", false), ("Return window (days)", false), ("Bag of 2.5 kg", false), ("Fee is 2.5%", false),
            ("COVID19 rules", false), ("New customers", false), ("Order version control", false), ("Level 3 support", false),
        ] {
            assert_eq!(versioned(n, key, true, &[]), None, "{n}");
        }
    }
    #[test]
    fn dates_and_proper_names_can_be_allowed() {
        assert_eq!(versioned("tax.2026", true, false, &[]), None);
        assert_eq!(versioned("Call on 2026-12-03", false, false, &[]), None);
        assert!(versioned("tax.2026.v2", true, false, &[]).is_some());
        assert_eq!(versioned("engine.v8.flags", true, true, &["V8"]), None);
        assert!(versioned("engine.v8.v2", true, true, &["V8"]).is_some());
    }
}
