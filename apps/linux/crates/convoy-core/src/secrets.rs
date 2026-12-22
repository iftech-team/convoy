//! Secrets kept out of Convoy's own files and out of what agents are sent.
//!
//! A token field may hold a 1Password reference (`op://vault/item/field`)
//! in place of the token: it is read with the `op` command line each time
//! it is needed (kept in memory a few minutes), so the token itself is
//! never written to disk by Convoy. And text about to go to an agent is
//! checked for API keys pasted into it, which the window warns about.

use crate::process::{ProcessRunner, StdRunner};
use crate::{ensure, ConvoyError, Result};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const KEEP: Duration = Duration::from_secs(300);

static READ: Mutex<Option<HashMap<String, (Instant, String)>>> = Mutex::new(None);

/// Whether a value is a 1Password reference.
pub fn is_reference(value: &str) -> bool {
    value.trim().starts_with("op://")
}

fn valid_reference(value: &str) -> bool {
    let rest = &value["op://".len()..];
    rest.split('/').filter(|part| !part.is_empty()).count() >= 3
        && rest
            .chars()
            .all(|c| !c.is_control() && !matches!(c, '\'' | '"' | '`' | '\\' | '$'))
}

/// The secret a value stands for: a reference read from 1Password, else
/// the value itself.
pub fn resolve(value: &str) -> Result<String> {
    resolve_with(value, &StdRunner)
}

pub fn resolve_with(value: &str, runner: &dyn ProcessRunner) -> Result<String> {
    let value = value.trim();
    if !is_reference(value) {
        return Ok(value.to_string());
    }
    ensure!(
        valid_reference(value),
        "A 1Password reference looks like op://vault/item/field."
    );
    {
        let cache = READ.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, secret)) = cache.as_ref().and_then(|cache| cache.get(value)) {
            if at.elapsed() < KEEP {
                return Ok(secret.clone());
            }
        }
    }
    let args = vec![
        "op".to_string(),
        "read".into(),
        "--no-newline".into(),
        value.to_string(),
    ];
    let spec = crate::publish::tool(&std::env::temp_dir(), &args).timeout(Duration::from_secs(60));
    let output = runner
        .run(&spec)
        .map_err(|_| ConvoyError::message("1Password's command line (op) did not answer."))?;
    if !output.ok() {
        let said = output.stderr.trim();
        return Err(ConvoyError::message(
            if said.contains("not found") && said.contains("op") {
                "Install 1Password's command line (op) and sign in to read op:// references."
                    .to_string()
            } else {
                format!(
                    "1Password could not read {value}: {}",
                    crate::json::head(said, 300)
                )
            },
        ));
    }
    let secret = output.stdout.trim().to_string();
    ensure!(
        !secret.is_empty(),
        "1Password returned nothing for {value}."
    );
    READ.lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(value.to_string(), (Instant::now(), secret.clone()));
    Ok(secret)
}

/// A key found in text: what kind, and where.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Found {
    pub kind: &'static str,
    pub start: usize,
    pub end: usize,
}

/// Known key shapes: a prefix and the least number of key characters after it.
const SHAPES: &[(&str, &str, usize)] = &[
    ("Anthropic API key", "sk-ant-", 30),
    ("OpenAI API key", "sk-proj-", 30),
    ("OpenAI API key", "sk-", 40),
    ("GitHub token", "ghp_", 30),
    ("GitHub token", "github_pat_", 40),
    ("GitHub token", "gho_", 30),
    ("GitLab token", "glpat-", 20),
    ("Slack token", "xoxb-", 20),
    ("Slack token", "xoxp-", 20),
    ("AWS access key", "AKIA", 16),
    ("Google API key", "AIza", 35),
    ("Stripe key", "sk_live_", 20),
    ("Linear API key", "lin_api_", 30),
    ("npm token", "npm_", 30),
];

fn key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

/// API keys in text, by their shape. Byte offsets.
pub fn find_keys(text: &str) -> Vec<Found> {
    let mut found: Vec<Found> = Vec::new();
    for (kind, prefix, least) in SHAPES {
        let mut from = 0;
        while let Some(at) = text[from..].find(prefix) {
            let start = from + at;
            // A word boundary before it: not the middle of another word.
            let boundary = text[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !key_char(c));
            let body: usize = text[start + prefix.len()..]
                .chars()
                .take_while(|c| key_char(*c))
                .map(char::len_utf8)
                .sum();
            let end = start + prefix.len() + body;
            let overlaps = found.iter().any(|f| start < f.end && f.start < end);
            if boundary && body >= *least && !overlaps {
                found.push(Found { kind, start, end });
            }
            from = end.max(start + prefix.len());
        }
    }
    found.sort_by_key(|f| f.start);
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::{Output, ProcessSpec};

    struct Op(Mutex<u32>);

    impl ProcessRunner for Op {
        fn run(&self, spec: &ProcessSpec) -> Result<Output> {
            *self.0.lock().unwrap() += 1;
            let said = spec.args.join(" ");
            Ok(if said.contains("op://Work/Linear/credential") {
                Output {
                    status: Some(0),
                    stdout: "lin_api_secret\n".into(),
                    stderr: String::new(),
                }
            } else {
                Output {
                    status: Some(1),
                    stdout: String::new(),
                    stderr: "[ERROR] could not find item".into(),
                }
            })
        }
    }

    #[test]
    fn reads_a_reference_once_and_keeps_plain_values() {
        let op = Op(Mutex::new(0));
        assert_eq!(resolve_with("lin_api_plain", &op).unwrap(), "lin_api_plain");
        assert_eq!(*op.0.lock().unwrap(), 0);
        assert_eq!(
            resolve_with("op://Work/Linear/credential", &op).unwrap(),
            "lin_api_secret"
        );
        assert_eq!(
            resolve_with("op://Work/Linear/credential", &op).unwrap(),
            "lin_api_secret"
        );
        assert_eq!(*op.0.lock().unwrap(), 1, "kept in memory");
        assert!(resolve_with("op://Work/Missing/credential", &op)
            .unwrap_err()
            .to_string()
            .contains("could not read"));
        assert!(resolve_with("op://only-vault", &op).is_err());
        assert!(resolve_with("op://a/b/c'; rm -rf ~", &op).is_err());
    }

    #[test]
    fn finds_pasted_keys_by_shape() {
        let text = "use sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 and ghp_0123456789abcdefghijABCDEFGHIJ12 please";
        let found = find_keys(text);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].kind, "Anthropic API key");
        assert!(text[found[0].start..found[0].end].starts_with("sk-ant-api03"));
        assert_eq!(found[1].kind, "GitHub token");
        assert!(find_keys(
            "the task-ant-farm and sk-short and mask-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
        )
        .is_empty());
    }
}
