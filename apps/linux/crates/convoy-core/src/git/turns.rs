//! Turn checkpoints: what a session's folder looked like between the agent's
//! turns, so a turn that went the wrong way can be looked at and undone.
//!
//! A checkpoint is a commit object holding the whole working tree — tracked
//! and untracked files, ignored ones left out — kept under
//! `refs/convoy/turns/<session>/<n>`. It is built in a private index, so the
//! repository's own index, HEAD, branches and stash are never touched, and
//! nobody's `git log` shows it.
//!
//! Restoring writes the checkpoint's files back and removes the files it did
//! not have. It takes a checkpoint of the present first, so a restore can be
//! restored away.

use super::Git;
use crate::{bail, ensure, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

/// How many checkpoints a session keeps; the oldest go first.
pub const KEEP: usize = 50;

const IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Convoy"),
    ("GIT_AUTHOR_EMAIL", "convoy@localhost"),
    ("GIT_COMMITTER_NAME", "Convoy"),
    ("GIT_COMMITTER_EMAIL", "convoy@localhost"),
];

/// One recording at a time: numbering reads the refs and then writes one.
static RECORDING: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Turn {
    pub number: u32,
    pub commit: String,
    /// Seconds since the epoch.
    pub at: i64,
    pub label: String,
}

/// A file a diff between two checkpoints touches.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Touched {
    /// `A`, `M`, `D` or `T` (type change).
    pub status: String,
    pub path: String,
}

fn prefix(session: &str) -> Result<String> {
    ensure!(
        !session.is_empty()
            && session.len() <= 100
            && session
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
        "This session cannot keep checkpoints."
    );
    Ok(format!("refs/convoy/turns/{session}/"))
}

impl Git {
    /// The top of the repository `directory` is in, or `None` when it is not
    /// in one: a folder of several repositories keeps no checkpoints.
    pub fn top_level(&self, directory: &Path) -> Option<PathBuf> {
        self.run(directory, &["rev-parse", "--show-toplevel"])
            .ok()
            .map(|out| PathBuf::from(out.trim()))
            .filter(|path| !path.as_os_str().is_empty())
    }

    /// The working tree as a tree object, written through a private index.
    fn tree_of_worktree(&self, top: &Path) -> Result<String> {
        let index = self.run(
            top,
            &[
                "rev-parse",
                "--git-path",
                &format!("convoy-turn-{}", Uuid::new_v4()),
            ],
        )?;
        let index = {
            let path = PathBuf::from(index.trim());
            if path.is_absolute() {
                path
            } else {
                top.join(path)
            }
        };
        let index_text = index.to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", index_text.as_str())];
        let result = (|| {
            if self.succeeds(top, &["rev-parse", "--verify", "-q", "HEAD^{commit}"]) {
                self.run_with(top, &["read-tree", "HEAD"], &env, None)?;
            } else {
                self.run_with(top, &["read-tree", "--empty"], &env, None)?;
            }
            self.run_with(top, &["add", "-A", "--", "."], &env, None)?;
            Ok(self
                .run_with(top, &["write-tree"], &env, None)?
                .trim()
                .to_string())
        })();
        let _ = std::fs::remove_file(&index);
        result
    }

    /// Every checkpoint a session has, oldest first.
    pub fn turns(&self, directory: &Path, session: &str) -> Result<Vec<Turn>> {
        let prefix = prefix(session)?;
        let Some(top) = self.top_level(directory) else {
            return Ok(Vec::new());
        };
        let out = self.run(
            &top,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(creatordate:unix)%00%(contents:subject)",
                &prefix,
            ],
        )?;
        let mut turns: Vec<Turn> = out
            .lines()
            .filter_map(|line| {
                let mut parts = line.split('\0');
                let name = parts.next()?;
                let commit = parts.next()?.to_string();
                let at = parts.next()?.parse().ok()?;
                let label = parts.next().unwrap_or_default().to_string();
                let number = name.strip_prefix(&prefix)?.parse().ok()?;
                Some(Turn {
                    number,
                    commit,
                    at,
                    label,
                })
            })
            .collect();
        turns.sort_by_key(|turn| turn.number);
        Ok(turns)
    }

    /// Takes a checkpoint of `directory` unless the newest one already holds
    /// exactly these files. Returns the new checkpoint, `None` when nothing
    /// changed or the folder is not in a repository.
    pub fn record_turn(
        &self,
        directory: &Path,
        session: &str,
        label: &str,
    ) -> Result<Option<Turn>> {
        let prefix = prefix(session)?;
        let Some(top) = self.top_level(directory) else {
            return Ok(None);
        };
        let _guard = RECORDING.lock().unwrap_or_else(|e| e.into_inner());
        let tree = self.tree_of_worktree(&top)?;
        let existing = self.turns(&top, session)?;
        if let Some(last) = existing.last() {
            let last_tree = self.run(&top, &["rev-parse", &format!("{}^{{tree}}", last.commit)])?;
            if last_tree.trim() == tree {
                return Ok(None);
            }
        }
        let number = existing.last().map(|turn| turn.number + 1).unwrap_or(1);
        let label: String = label
            .lines()
            .next()
            .unwrap_or_default()
            .chars()
            .take(120)
            .collect();
        let message = if label.trim().is_empty() {
            format!("Turn {number}")
        } else {
            label.clone()
        };
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message.as_str()];
        let parent = existing.last().map(|turn| turn.commit.clone());
        if let Some(parent) = parent.as_deref() {
            args.extend(["-p", parent]);
        }
        let commit = self
            .run_with(&top, &args, &IDENTITY, None)?
            .trim()
            .to_string();
        let name = format!("{prefix}{number}");
        self.run(&top, &["update-ref", &name, &commit])?;

        // Keep the newest few; a ref that goes lets its commit be collected.
        let total = existing.len() + 1;
        if total > KEEP {
            for old in existing.iter().take(total - KEEP) {
                let _ = self.run(
                    &top,
                    &["update-ref", "-d", &format!("{prefix}{}", old.number)],
                );
            }
        }
        let at = self
            .run(&top, &["show", "-s", "--format=%ct", &commit])?
            .trim()
            .parse()
            .unwrap_or_default();
        Ok(Some(Turn {
            number,
            commit,
            at,
            label: message,
        }))
    }

    fn turn_commit(&self, top: &Path, session: &str, number: u32) -> Result<String> {
        let name = format!("{}{number}", prefix(session)?);
        self.run(top, &["rev-parse", "--verify", "-q", &name])
            .map(|out| out.trim().to_string())
            .map_err(|_| crate::ConvoyError::message("That checkpoint is gone."))
    }

    /// `from` and `to` as tree-ish names: a checkpoint, or the folder as it
    /// is now when `to` is `None`.
    fn turn_pair(
        &self,
        top: &Path,
        session: &str,
        from: u32,
        to: Option<u32>,
    ) -> Result<(String, String)> {
        let from = self.turn_commit(top, session, from)?;
        let to = match to {
            Some(number) => self.turn_commit(top, session, number)?,
            None => self.tree_of_worktree(top)?,
        };
        Ok((from, to))
    }

    /// The files that differ between checkpoint `from` and checkpoint `to`
    /// (or the folder now).
    pub fn turn_files(
        &self,
        directory: &Path,
        session: &str,
        from: u32,
        to: Option<u32>,
    ) -> Result<Vec<Touched>> {
        let Some(top) = self.top_level(directory) else {
            bail!("This folder is not in a Git repository.");
        };
        let (a, b) = self.turn_pair(&top, session, from, to)?;
        let out = self.run(
            &top,
            &[
                "diff-tree",
                "-r",
                "-z",
                "--no-renames",
                "--name-status",
                &a,
                &b,
            ],
        )?;
        Ok(parse_name_status(&out))
    }

    /// The patch from checkpoint `from` to checkpoint `to` (or the folder now).
    pub fn turn_diff(
        &self,
        directory: &Path,
        session: &str,
        from: u32,
        to: Option<u32>,
    ) -> Result<String> {
        let Some(top) = self.top_level(directory) else {
            bail!("This folder is not in a Git repository.");
        };
        let (a, b) = self.turn_pair(&top, session, from, to)?;
        self.run(
            &top,
            &[
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-renames",
                &a,
                &b,
            ],
        )
    }

    /// Puts the folder back as it was at checkpoint `number`: its files
    /// written back, files it did not have removed. Ignored files, the index,
    /// HEAD and branches are left alone. A checkpoint of the present is taken
    /// first and returned, so the restore itself can be undone.
    pub fn restore_turn(
        &self,
        directory: &Path,
        session: &str,
        number: u32,
    ) -> Result<Option<Turn>> {
        let Some(top) = self.top_level(directory) else {
            bail!("This folder is not in a Git repository.");
        };
        let target = self.turn_commit(&top, session, number)?;
        let saved = self.record_turn(
            &top,
            session,
            &format!("Before going back to checkpoint {number}"),
        )?;
        let now = self.tree_of_worktree(&top)?;
        let out = self.run(
            &top,
            &[
                "diff-tree",
                "-r",
                "-z",
                "--no-renames",
                "--name-status",
                &now,
                &target,
            ],
        )?;
        let touched = parse_name_status(&out);
        if touched.is_empty() {
            return Ok(saved);
        }
        let (removed, written): (Vec<_>, Vec<_>) =
            touched.into_iter().partition(|item| item.status == "D");

        if !written.is_empty() {
            let index = self.run(
                &top,
                &[
                    "rev-parse",
                    "--git-path",
                    &format!("convoy-restore-{}", Uuid::new_v4()),
                ],
            )?;
            let index = {
                let path = PathBuf::from(index.trim());
                if path.is_absolute() {
                    path
                } else {
                    top.join(path)
                }
            };
            let index_text = index.to_string_lossy().into_owned();
            let env = [("GIT_INDEX_FILE", index_text.as_str())];
            let result = (|| {
                self.run_with(&top, &["read-tree", &target], &env, None)?;
                let list: String = written
                    .iter()
                    .map(|item| format!("{}\0", item.path))
                    .collect();
                // A file where a folder now stands (or the reverse) has to go
                // first, or checkout-index cannot write it.
                for item in &written {
                    let path = top.join(&item.path);
                    if path.is_dir() && !path.is_symlink() {
                        let _ = std::fs::remove_dir_all(&path);
                    }
                }
                self.run_with(
                    &top,
                    &["checkout-index", "-f", "-z", "--stdin"],
                    &env,
                    Some(list),
                )
            })();
            let _ = std::fs::remove_file(&index);
            result?;
        }
        for item in &removed {
            let path = top.join(&item.path);
            let _ = std::fs::remove_file(&path);
            // Folders the removal emptied go too, up to the top.
            let mut parent = path.parent();
            while let Some(folder) = parent {
                if folder == top || std::fs::remove_dir(folder).is_err() {
                    break;
                }
                parent = folder.parent();
            }
        }
        Ok(saved)
    }

    /// Removes every checkpoint of a session.
    pub fn clear_turns(&self, directory: &Path, session: &str) -> Result<()> {
        let prefix = prefix(session)?;
        let Some(top) = self.top_level(directory) else {
            return Ok(());
        };
        for turn in self.turns(&top, session)? {
            let _ = self.run(
                &top,
                &["update-ref", "-d", &format!("{prefix}{}", turn.number)],
            );
        }
        Ok(())
    }
}

fn parse_name_status(out: &str) -> Vec<Touched> {
    let mut parts = out.split('\0').filter(|part| !part.is_empty());
    let mut touched = Vec::new();
    while let (Some(status), Some(path)) = (parts.next(), parts.next()) {
        touched.push(Touched {
            status: status.chars().next().unwrap_or('M').to_string(),
            path: path.to_string(),
        });
    }
    touched
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> (tempfile::TempDir, Git) {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::default();
        let id = [
            ("GIT_AUTHOR_NAME", "T"),
            ("GIT_AUTHOR_EMAIL", "t@t"),
            ("GIT_COMMITTER_NAME", "T"),
            ("GIT_COMMITTER_EMAIL", "t@t"),
        ];
        git.run(dir.path(), &["init", "-q", "-b", "main"]).unwrap();
        // Git for Windows turns line ends into CRLF unless told not to.
        git.run(dir.path(), &["config", "core.autocrlf", "false"])
            .unwrap();
        fs::write(dir.path().join(".gitignore"), ".env\n").unwrap();
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git.run(dir.path(), &["add", "-A"]).unwrap();
        git.run_with(dir.path(), &["commit", "-q", "-m", "init"], &id, None)
            .unwrap();
        (dir, git)
    }

    fn head_and_index(git: &Git, dir: &Path) -> (String, String) {
        (
            git.run(dir, &["rev-parse", "HEAD"]).unwrap(),
            git.run(dir, &["diff", "--cached", "--name-status"])
                .unwrap(),
        )
    }

    #[test]
    fn restores_files_without_touching_head_index_or_ignored() {
        let (dir, git) = repo();
        let root = dir.path();
        fs::write(root.join(".env"), "SECRET=1\n").unwrap();
        let before = head_and_index(&git, root);

        let first = git.record_turn(root, "s1", "start").unwrap().unwrap();
        assert_eq!(first.number, 1);
        // Nothing changed, nothing recorded.
        assert!(git.record_turn(root, "s1", "again").unwrap().is_none());

        // Turn 1: edit a tracked file, add an untracked one in a folder.
        fs::write(root.join("a.txt"), "two\n").unwrap();
        fs::create_dir_all(root.join("src/deep")).unwrap();
        fs::write(root.join("src/deep/new.rs"), "fn main() {}\n").unwrap();
        let second = git
            .record_turn(root, "s1", "after turn 1")
            .unwrap()
            .unwrap();
        assert_eq!(second.number, 2);

        // Turn 2: delete the tracked file, change the new one, touch .env.
        fs::remove_file(root.join("a.txt")).unwrap();
        fs::write(root.join("src/deep/new.rs"), "changed\n").unwrap();
        fs::write(root.join(".env"), "SECRET=2\n").unwrap();
        git.record_turn(root, "s1", "after turn 2")
            .unwrap()
            .unwrap();

        let files = git.turn_files(root, "s1", 2, Some(3)).unwrap();
        assert_eq!(
            files,
            vec![
                Touched {
                    status: "D".into(),
                    path: "a.txt".into()
                },
                Touched {
                    status: "M".into(),
                    path: "src/deep/new.rs".into()
                },
            ]
        );
        assert!(git.turn_diff(root, "s1", 2, None).unwrap().contains("-two"));

        // Back to checkpoint 2.
        let saved = git.restore_turn(root, "s1", 2).unwrap();
        assert!(saved.is_none(), "the present was already checkpoint 3");
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "two\n");
        assert_eq!(
            fs::read_to_string(root.join("src/deep/new.rs")).unwrap(),
            "fn main() {}\n"
        );
        assert_eq!(fs::read_to_string(root.join(".env")).unwrap(), "SECRET=2\n");
        assert_eq!(head_and_index(&git, root), before);

        // Back to checkpoint 1: the new folder goes, empty parents too.
        fs::write(root.join("scratch.txt"), "x").unwrap();
        let saved = git.restore_turn(root, "s1", 1).unwrap().unwrap();
        assert_eq!(saved.number, 4);
        assert!(!root.join("src").exists());
        assert!(!root.join("scratch.txt").exists());
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "one\n");
        assert_eq!(head_and_index(&git, root), before);

        // And the restore itself can be undone.
        git.restore_turn(root, "s1", 4).unwrap();
        assert_eq!(fs::read_to_string(root.join("scratch.txt")).unwrap(), "x");

        // Nothing shows up in the repository's own history or status refs.
        assert!(git.run(root, &["stash", "list"]).unwrap().trim().is_empty());
        assert_eq!(
            git.run(root, &["branch", "--list"]).unwrap().trim(),
            "* main"
        );

        git.clear_turns(root, "s1").unwrap();
        assert!(git.turns(root, "s1").unwrap().is_empty());
    }

    #[test]
    fn keeps_only_the_newest() {
        let (dir, git) = repo();
        for n in 0..(KEEP + 3) {
            fs::write(dir.path().join("a.txt"), format!("{n}\n")).unwrap();
            git.record_turn(dir.path(), "s2", "x").unwrap().unwrap();
        }
        let turns = git.turns(dir.path(), "s2").unwrap();
        assert_eq!(turns.len(), KEEP);
        assert_eq!(turns.first().unwrap().number, 4);
        assert_eq!(turns.last().unwrap().number as usize, KEEP + 3);
    }

    #[test]
    fn works_in_a_repository_without_commits_and_from_a_subfolder() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::default();
        git.run(dir.path(), &["init", "-q"]).unwrap();
        fs::create_dir_all(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/x.txt"), "1").unwrap();
        let turn = git
            .record_turn(&dir.path().join("sub"), "s3", "first")
            .unwrap()
            .unwrap();
        assert_eq!(turn.label, "first");
        fs::write(dir.path().join("sub/x.txt"), "2").unwrap();
        git.restore_turn(&dir.path().join("sub"), "s3", 1).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("sub/x.txt")).unwrap(),
            "1"
        );
    }

    #[test]
    fn refuses_strange_session_ids_and_plain_folders() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::default();
        assert!(git.record_turn(dir.path(), "s", "x").unwrap().is_none());
        assert!(git.turns(dir.path(), "../x").is_err());
    }
}
