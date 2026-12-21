//! Asking the forge: `gh` for GitHub, `glab` for GitLab, both from the
//! user's login shell, where they are on PATH and signed in. Nothing here
//! decides anything; the answers go to the parsers.

use super::{github, gitlab, Check, Forge, PrRef, PullRequest};
use crate::process::ProcessRunner;
use crate::{bail, Result};
use serde_json::Value;
use std::path::Path;

/// How many lines of a failed job's log are kept.
pub const LOG_LINES: usize = 200;

fn run(runner: &dyn ProcessRunner, directory: &Path, args: &[&str]) -> Result<String> {
    let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
    let output = runner.run(&crate::publish::tool(directory, &args))?;
    if output.ok() {
        return Ok(output.stdout);
    }
    let said = format!("{}\n{}", output.stderr, output.stdout);
    let said = said.trim();
    if said.contains("command not found") || said.contains("not recognized as") {
        bail!(
            "{} is not installed. Install {} and sign in with `{} auth login`.",
            args[0],
            if args[0] == "gh" {
                "the GitHub CLI"
            } else {
                "the GitLab CLI"
            },
            args[0]
        );
    }
    if said.contains("auth login") || said.contains("not logged") || said.contains("401") {
        bail!(
            "{} is not signed in here. Run `{} auth login`.",
            args[0],
            args[0]
        );
    }
    bail!("{} failed: {}", args[0], crate::json::head(said, 600))
}

fn json(text: &str) -> Result<Value> {
    serde_json::from_str(text)
        .map_err(|error| crate::ConvoyError::message(format!("Unreadable answer: {error}")))
}

fn host_args(reference: &PrRef, default: &str) -> Vec<String> {
    if reference.host == default {
        Vec::new()
    } else {
        vec!["--hostname".into(), reference.host.clone()]
    }
}

/// The request as it is now.
pub fn read(
    runner: &dyn ProcessRunner,
    directory: &Path,
    reference: &PrRef,
) -> Result<PullRequest> {
    match reference.forge {
        Forge::GitHub => {
            let view = json(&run(
                runner,
                directory,
                &[
                    "gh",
                    "pr",
                    "view",
                    &reference.url,
                    "--json",
                    github::VIEW_FIELDS,
                ],
            )?)?;
            let (owner, repo) = reference
                .repo
                .split_once('/')
                .unwrap_or((&reference.repo, ""));
            let mut args: Vec<String> = vec!["gh".into(), "api".into()];
            args.extend(host_args(reference, "github.com"));
            args.extend([
                "graphql".into(),
                "-f".into(),
                format!("query={}", github::THREADS_QUERY),
                "-f".into(),
                format!("owner={owner}"),
                "-f".into(),
                format!("repo={repo}"),
                "-F".into(),
                format!("number={}", reference.number),
            ]);
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            // Threads are a nicety: a token without the scope for them still
            // shows the checks.
            let threads = run(runner, directory, &refs)
                .ok()
                .and_then(|text| json(&text).ok());
            Ok(github::parse(reference, &view, threads.as_ref()))
        }
        Forge::GitLab => {
            let base = format!(
                "projects/{}/merge_requests/{}",
                gitlab::encode(&reference.repo),
                reference.number
            );
            let api = |path: &str| -> Result<Value> {
                let mut args: Vec<String> = vec!["glab".into(), "api".into()];
                args.extend(host_args(reference, "gitlab.com"));
                args.push(path.to_string());
                let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                json(&run(runner, directory, &refs)?)
            };
            let mr = api(&base)?;
            let discussions = api(&format!("{base}/discussions?per_page=100")).ok();
            let jobs = mr
                .pointer("/head_pipeline/id")
                .and_then(Value::as_u64)
                .and_then(|pipeline| {
                    api(&format!(
                        "projects/{}/pipelines/{pipeline}/jobs?per_page=100",
                        gitlab::encode(&reference.repo)
                    ))
                    .ok()
                });
            Ok(gitlab::parse(
                reference,
                &mr,
                discussions.as_ref(),
                jobs.as_ref(),
            ))
        }
    }
}

/// The end of a failed check's log, or an explanation of why there is none.
pub fn log(
    runner: &dyn ProcessRunner,
    directory: &Path,
    reference: &PrRef,
    check: &Check,
) -> Result<String> {
    let Some(job) = check.job.as_deref() else {
        bail!("Convoy cannot read this check's log. Open it on the forge.");
    };
    let text = match reference.forge {
        Forge::GitHub => {
            let repo = format!("{}/{}", reference.host, reference.repo);
            let failed = run(
                runner,
                directory,
                &[
                    "gh",
                    "run",
                    "view",
                    "--job",
                    job,
                    "--log-failed",
                    "-R",
                    &repo,
                ],
            )?;
            if failed.trim().is_empty() {
                run(
                    runner,
                    directory,
                    &["gh", "run", "view", "--job", job, "--log", "-R", &repo],
                )?
            } else {
                failed
            }
        }
        Forge::GitLab => {
            let mut args: Vec<String> = vec!["glab".into(), "api".into()];
            args.extend(host_args(reference, "gitlab.com"));
            args.push(format!(
                "projects/{}/jobs/{job}/trace",
                gitlab::encode(&reference.repo)
            ));
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            run(runner, directory, &refs)?
        }
    };
    // `gh` prefixes each line with the job and step; the step is useful,
    // the job name repeats what the person already knows.
    Ok(super::tail(&text, LOG_LINES))
}

/// Marks a review thread resolved on the forge.
pub fn resolve(
    runner: &dyn ProcessRunner,
    directory: &Path,
    reference: &PrRef,
    thread: &str,
) -> Result<()> {
    match reference.forge {
        Forge::GitHub => {
            let mut args: Vec<String> = vec!["gh".into(), "api".into()];
            args.extend(host_args(reference, "github.com"));
            args.extend([
                "graphql".into(),
                "-f".into(),
                format!("query={}", github::RESOLVE_MUTATION),
                "-f".into(),
                format!("id={thread}"),
            ]);
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            run(runner, directory, &refs)?;
        }
        Forge::GitLab => {
            let mut args: Vec<String> = vec!["glab".into(), "api".into()];
            args.extend(host_args(reference, "gitlab.com"));
            args.extend([
                "-X".into(),
                "PUT".into(),
                format!(
                    "projects/{}/merge_requests/{}/discussions/{thread}?resolved=true",
                    gitlab::encode(&reference.repo),
                    reference.number
                ),
            ]);
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            run(runner, directory, &refs)?;
        }
    }
    Ok(())
}

/// The open request of the branch checked out in `directory`, if any.
pub fn find(runner: &dyn ProcessRunner, directory: &Path) -> Result<Option<PrRef>> {
    let git = crate::Git::default();
    let remote = git
        .run(directory, &["remote", "get-url", "origin"])
        .unwrap_or_default();
    if crate::publish::cli_for(&remote) == "glab" {
        let branch = git.run(directory, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        let branch = branch.trim();
        let path = format!(
            "projects/:fullpath/merge_requests?state=opened&source_branch={}",
            gitlab::encode(branch)
        );
        let list = json(&run(runner, directory, &["glab", "api", &path])?)?;
        return Ok(list
            .as_array()
            .and_then(|items| items.first())
            .and_then(|item| item.get("web_url"))
            .and_then(Value::as_str)
            .and_then(super::parse_url));
    }
    let args: Vec<String> = ["gh", "pr", "view", "--json", "url"]
        .map(String::from)
        .to_vec();
    let output = runner.run(&crate::publish::tool(directory, &args))?;
    if !output.ok() {
        if output.stderr.contains("no pull requests found") {
            return Ok(None);
        }
        // Reported the same way as every other call.
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run(runner, directory, &refs)?;
        return Ok(None);
    }
    Ok(json(&output.stdout)?
        .get("url")
        .and_then(Value::as_str)
        .and_then(super::parse_url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::{Output, ProcessSpec};
    use std::sync::Mutex;

    /// Answers each command by the first rule whose text it contains.
    struct Fake {
        rules: Vec<(&'static str, i32, String)>,
        seen: Mutex<Vec<String>>,
    }

    impl ProcessRunner for Fake {
        fn run(&self, spec: &ProcessSpec) -> Result<Output> {
            let line = format!("{} {}", spec.file, spec.args.join(" "));
            self.seen.lock().unwrap().push(line.clone());
            for (needle, status, stdout) in &self.rules {
                if line.contains(needle) {
                    return Ok(Output {
                        status: Some(*status),
                        stdout: stdout.clone(),
                        stderr: if *status == 0 {
                            String::new()
                        } else {
                            stdout.clone()
                        },
                    });
                }
            }
            Ok(Output {
                status: Some(1),
                stdout: String::new(),
                stderr: "unexpected".into(),
            })
        }
    }

    #[test]
    #[cfg(unix)]
    fn reads_a_github_request_and_asks_for_threads_on_its_host() {
        let fake = Fake {
            rules: vec![
                (
                    "view",
                    0,
                    r#"{"state":"OPEN","headRefName":"b","statusCheckRollup":[]}"#.into(),
                ),
                (
                    "graphql",
                    0,
                    r#"{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}"#
                        .into(),
                ),
            ],
            seen: Mutex::new(Vec::new()),
        };
        let reference = super::super::parse_url("https://ghe.corp/o/r/pull/3").unwrap();
        let pr = read(&fake, Path::new("/"), &reference).unwrap();
        assert_eq!(pr.branch, "b");
        let seen = fake.seen.lock().unwrap().join("\n");
        assert!(seen.contains("--hostname"));
        assert!(seen.contains("ghe.corp"));
    }

    #[test]
    #[cfg(unix)]
    fn says_what_to_install() {
        let fake = Fake {
            rules: vec![("gh", 127, "zsh: command not found: gh".into())],
            seen: Mutex::new(Vec::new()),
        };
        let reference = super::super::parse_url("https://github.com/o/r/pull/3").unwrap();
        let error = read(&fake, Path::new("/"), &reference)
            .unwrap_err()
            .to_string();
        assert!(error.contains("gh auth login"), "{error}");
    }

    #[test]
    #[cfg(unix)]
    fn reads_a_gitlab_jobs_log_tail() {
        let long: String = (0..500).map(|n| format!("line {n}\n")).collect();
        let fake = Fake {
            rules: vec![("trace", 0, long)],
            seen: Mutex::new(Vec::new()),
        };
        let reference =
            super::super::parse_url("https://gitlab.example.com/g/p/-/merge_requests/1").unwrap();
        let check = Check {
            name: "t".into(),
            state: super::super::CheckState::Failed,
            url: None,
            job: Some("5".into()),
        };
        let text = log(&fake, Path::new("/"), &reference, &check).unwrap();
        assert_eq!(text.lines().count(), LOG_LINES);
        assert!(text.ends_with("line 499"));
        assert!(fake.seen.lock().unwrap()[0].contains("projects/g%2Fp/jobs/5/trace"));
    }
}
