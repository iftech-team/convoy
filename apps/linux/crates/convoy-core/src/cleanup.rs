//! What Convoy leaves behind and when it goes: the worktrees it created.
//!
//! A worktree goes by itself once its work is over (its tasks done, its pull
//! request or branch merged, or its sessions archived or deleted) and it has
//! been left alone for [`GRACE_DAYS`], or once nobody used it for the days set
//! in Settings. The rules that never bend:
//!
//! - only folders directly under Convoy's own worktree root are looked at,
//!   never a project's checkout or a worktree someone made themselves;
//! - one in use, or holding work that is saved nowhere else, stays;
//! - a branch goes only when its base already holds everything on it.

use crate::git::Git;
use crate::model::{Project, Session, State, Task, TaskStatus};
use crate::pr::{store::Store, watch::Owner, PrState};
use crate::workspace::Workspace;
use crate::worktree::RemovePlan;
use crate::{ensure, Result, Storage};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Days a finished worktree is kept after it was last used, to look at the
/// result where it was built.
pub const GRACE_DAYS: i64 = 3;

const DAY: i64 = 86_400;

/// Removing gigabytes of dependencies takes longer than Git's usual minute,
/// and stopping halfway would leave half a checkout.
pub const REMOVE_LIMIT: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    /// An agent or a preview runs in it.
    Busy,
    /// Uncommitted files, or commits no branch holds.
    Unsaved,
    /// Its repository cannot be read, so nothing about it is known.
    Broken,
    /// Its sessions are archived or deleted.
    Closed,
    /// Its tasks are done, or its work is merged.
    Finished,
    /// Nobody used it for the days set in Settings.
    Idle,
    /// Still being worked on.
    Active,
}

/// One worktree under Convoy's root.
#[derive(Debug, Clone, Serialize)]
pub struct Tree {
    pub directory: PathBuf,
    /// The repository it belongs to, when that can be read.
    pub project_path: Option<PathBuf>,
    /// The session's or task's title, else the branch, else the folder.
    pub title: String,
    pub branch: Option<String>,
    /// Every session that works in it.
    pub sessions: Vec<String>,
    /// Uncommitted files.
    pub changes: usize,
    /// Seconds since the epoch.
    pub last_used: i64,
    /// What it takes on disk, when measured.
    pub bytes: u64,
    pub reason: Reason,
    /// Whether it goes by itself now.
    pub due: bool,
    /// The branch, when it is Convoy's own and its base holds all of it.
    #[serde(skip)]
    spent_branch: Option<String>,
}

impl Tree {
    /// Whether its work is over, rather than only set aside: its sessions are
    /// archived with it, where a set-aside one can be resumed.
    pub fn over(&self) -> bool {
        matches!(self.reason, Reason::Closed | Reason::Finished)
    }
}

struct Facts {
    busy: bool,
    broken: bool,
    unsaved: bool,
    closed: bool,
    finished: bool,
    /// Whether it may go for idleness alone.
    may_idle: bool,
    days_unused: i64,
}

fn decide(facts: &Facts, idle_days: i64) -> (Reason, bool) {
    if facts.busy {
        return (Reason::Busy, false);
    }
    if facts.broken {
        return (Reason::Broken, false);
    }
    if facts.unsaved {
        return (Reason::Unsaved, false);
    }
    let rested = facts.days_unused >= GRACE_DAYS;
    if facts.closed {
        return (Reason::Closed, rested);
    }
    if facts.finished {
        return (Reason::Finished, rested);
    }
    if facts.may_idle && idle_days > 0 && facts.days_unused >= idle_days {
        return (Reason::Idle, true);
    }
    (Reason::Active, false)
}

/// Every worktree under Convoy's root, or only those in `only`, and whether
/// each may go. Reads, never changes anything. `measure` asks what each takes
/// on disk, which walks all of it; one that may go is always measured. `busy` answers for a folder and
/// the sessions that work in it. It asks Git and walks folders, so it belongs
/// off the window's thread.
pub fn scan(
    state: &State,
    storage: &Storage,
    git: &Git,
    only: Option<&[PathBuf]>,
    measure: bool,
    busy: &dyn Fn(&Path, &[String]) -> bool,
    now: i64,
) -> Vec<Tree> {
    let watches = Store::load(storage.root());
    let Ok(entries) = fs::read_dir(storage.worktrees()) else {
        return Vec::new();
    };
    let mut trees: Vec<Tree> = entries
        .flatten()
        // Not through a link: what it points at is not Convoy's.
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .filter(|path| only.is_none_or(|only| only.contains(path)))
        .map(|path| {
            let mut tree = read(state, storage, git, &watches, path, busy, now);
            if measure || tree.due {
                tree.bytes = size(&tree.directory);
            }
            tree
        })
        .collect();
    trees.sort_by(|a, b| b.bytes.cmp(&a.bytes).then(a.directory.cmp(&b.directory)));
    trees
}

fn read(
    state: &State,
    storage: &Storage,
    git: &Git,
    watches: &Store,
    directory: PathBuf,
    busy: &dyn Fn(&Path, &[String]) -> bool,
    now: i64,
) -> Tree {
    let sessions: Vec<&Session> = state
        .sessions
        .iter()
        .filter(|session| session.working_directory.as_deref() == Some(directory.as_path()))
        .collect();
    // Another repository's worktree, made for a task that spans several: the
    // task's sessions work in it from their own folder.
    let visitors: Vec<&Session> = state
        .sessions
        .iter()
        .filter(|session| session.add_dirs.iter().flatten().any(|d| *d == directory))
        .collect();
    let extra: Vec<&Task> = state
        .tasks
        .iter()
        .filter(|task| {
            task.extra_checkouts
                .iter()
                .any(|c| c.directory == directory)
        })
        .collect();
    let tasks: Vec<&Task> = state
        .tasks
        .iter()
        .filter(|task| {
            extra.iter().any(|other| other.id == task.id)
                || sessions.iter().any(|session| {
                    task.session_id.as_deref() == Some(&session.id)
                        || session.task_id.as_deref() == Some(&task.id)
                })
        })
        .collect();

    let checkout = Checkout::read(git, &directory);
    // What Convoy itself named; a branch someone switched to is not its own.
    let own_branch = sessions
        .iter()
        .filter_map(|session| session.branch.as_deref())
        .chain(
            extra
                .iter()
                .flat_map(|task| &task.extra_checkouts)
                .filter(|checkout| checkout.directory == directory)
                .map(|checkout| checkout.branch.as_str()),
        )
        .find(|name| checkout.branch.as_deref() == Some(*name))
        .map(str::to_string);

    let merged = match (&checkout.repository, &checkout.branch) {
        (Some(repository), Some(branch)) => {
            let project = project_of(state, repository);
            let bases = bases(git, repository, project);
            let holds = !bases.contains(branch)
                && bases
                    .iter()
                    .any(|base| holds_all(git, repository, base, branch));
            (holds, holds && had_commits(git, repository, branch))
        }
        _ => (false, false),
    };
    let (holds_all, merged) = merged;

    let tasks_done = !tasks.is_empty() && tasks.iter().all(|task| task.status == TaskStatus::Done);
    let request_merged = sessions
        .iter()
        .map(|session| (Owner::Session, session.id.as_str()))
        .chain(tasks.iter().map(|task| (Owner::Task, task.id.as_str())))
        .filter_map(|(owner, id)| watches.get(owner, id))
        .any(|watch| {
            watch.stopped.as_deref() == Some("merged")
                || watch
                    .last
                    .as_ref()
                    .is_some_and(|pr| pr.state == PrState::Merged)
        });

    let last_used = last_used(state, storage, git, &directory, &sessions, now);
    let facts = Facts {
        busy: busy(&directory, &users(state, &directory))
            // Its project's checks run in it.
            || tasks.iter().any(|task| {
                task.qa
                    .as_ref()
                    .is_some_and(|run| run.status == crate::qa::QaStatus::Checking)
            }),
        broken: checkout.repository.is_none(),
        unsaved: checkout.changes > 0 || checkout.loose,
        closed: sessions.iter().all(|session| session.is_archived())
            && visitors.iter().all(|session| session.is_archived())
            && tasks.iter().all(|task| task.status == TaskStatus::Done),
        // A task still under way needs all its repositories, merged or not.
        finished: if extra.is_empty() {
            tasks_done || request_merged || merged
        } else {
            tasks_done
        },
        // Only what resuming a session can bring back goes for idleness.
        may_idle: extra.is_empty()
            && own_branch.is_some()
            && !sessions.iter().any(|session| session.pinned == Some(true)),
        days_unused: (now - last_used) / DAY,
    };
    let (reason, due) = decide(&facts, state.settings.worktree_idle_days);

    let title = sessions
        .iter()
        .find(|session| session.owns_worktree())
        .or(sessions.first())
        .map(|session| session.title.clone())
        .or_else(|| extra.first().map(|task| task.title.clone()))
        .or_else(|| checkout.branch.clone())
        .unwrap_or_else(|| {
            directory
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    Tree {
        bytes: 0,
        project_path: checkout.repository,
        title,
        branch: checkout.branch,
        sessions: sessions.iter().map(|session| session.id.clone()).collect(),
        changes: checkout.changes,
        last_used,
        reason,
        due,
        spent_branch: own_branch.filter(|_| holds_all),
        directory,
    }
}

/// Every session that works in a folder, its own or a task's extra one: those
/// that must not start while it is being removed.
pub fn users(state: &State, directory: &Path) -> Vec<String> {
    state
        .sessions
        .iter()
        .filter(|session| {
            session.working_directory.as_deref() == Some(directory)
                || session
                    .add_dirs
                    .iter()
                    .flatten()
                    .any(|dir| dir == directory)
        })
        .map(|session| session.id.clone())
        .collect()
}

/// What Git says of a worktree.
struct Checkout {
    repository: Option<PathBuf>,
    branch: Option<String>,
    changes: usize,
    /// On no branch, at a commit no branch or tag holds.
    loose: bool,
}

impl Checkout {
    fn read(git: &Git, directory: &Path) -> Checkout {
        let broken = Checkout {
            repository: None,
            branch: None,
            changes: 0,
            loose: false,
        };
        // A plain folder here would answer for whatever repository is above.
        if !directory.join(".git").is_file() {
            return broken;
        }
        // The first worktree listed is the repository's own checkout.
        let Some(repository) = git
            .run(directory, &["worktree", "list", "--porcelain"])
            .ok()
            .and_then(|out| {
                let line = out.lines().next()?;
                Some(PathBuf::from(line.strip_prefix("worktree ")?))
            })
        else {
            return broken;
        };
        // Said outright: `status.showUntrackedFiles=no` would hide new files.
        let Ok(status) = git.run(
            directory,
            &["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        ) else {
            return broken;
        };
        let branch = git
            .run(directory, &["symbolic-ref", "--short", "-q", "HEAD"])
            .ok()
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty());
        let loose = branch.is_none()
            && !git
                .run(
                    directory,
                    &[
                        "for-each-ref",
                        "--count=1",
                        "--contains=HEAD",
                        "refs/heads",
                        "refs/remotes",
                        "refs/tags",
                    ],
                )
                .is_ok_and(|refs| !refs.trim().is_empty());
        Checkout {
            repository: Some(repository),
            branch,
            changes: crate::git::status::count(&status),
            loose,
        }
    }
}

fn project_of<'a>(state: &'a State, repository: &Path) -> Option<&'a Project> {
    let wanted = fs::canonicalize(repository).ok()?;
    state
        .projects
        .iter()
        .find(|project| fs::canonicalize(&project.path).is_ok_and(|path| path == wanted))
}

/// The branches work is merged into: the project's base, else the remote's
/// default, each as it is here and on the remote; else what the repository's
/// own checkout is on.
fn bases(git: &Git, repository: &Path, project: Option<&Project>) -> Vec<String> {
    let set = project
        .and_then(|project| crate::project_file::effective(project).base_ref)
        .map(|base| base.trim().to_string())
        .filter(|base| !base.is_empty());
    let base = set.or_else(|| {
        git.run(
            repository,
            &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
        )
        .ok()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
    });
    match base {
        Some(base) => {
            let twin = match base.strip_prefix("origin/") {
                Some(local) => local.to_string(),
                None => format!("origin/{base}"),
            };
            vec![base, twin]
        }
        None => git
            .run(repository, &["symbolic-ref", "--short", "-q", "HEAD"])
            .map(|name| vec![name.trim().to_string()])
            .unwrap_or_default(),
    }
}

/// Whether merging `branch` into `base` would change nothing: it was merged,
/// or squashed into it. A base that has since changed the same lines answers
/// no, which only keeps the branch longer.
fn holds_all(git: &Git, repository: &Path, base: &str, branch: &str) -> bool {
    let branch = format!("refs/heads/{branch}");
    if git.succeeds(repository, &["merge-base", "--is-ancestor", &branch, base]) {
        return true;
    }
    let tree = git.run(
        repository,
        &["rev-parse", "--verify", "-q", &format!("{base}^{{tree}}")],
    );
    let merged = git.run(repository, &["merge-tree", "--write-tree", base, &branch]);
    matches!((tree, merged), (Ok(tree), Ok(merged)) if tree.trim() == merged.trim())
}

/// Whether the branch ever moved after it was made. One that never did is new
/// work, not merged work, though its base holds all of it too.
fn had_commits(git: &Git, repository: &Path, branch: &str) -> bool {
    git.run(
        repository,
        &[
            "reflog",
            "show",
            "--format=%H",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok_and(|log| {
        let mut commits: Vec<&str> = log.lines().collect();
        commits.dedup();
        commits.len() > 1
    })
}

fn seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() as i64)
}

/// When a person or an agent last did something there: a file changed, a
/// commit, or anything its sessions did.
fn last_used(
    state: &State,
    storage: &Storage,
    git: &Git,
    directory: &Path,
    sessions: &[&Session],
    now: i64,
) -> i64 {
    let mut latest = newest_change(directory, 4);
    if let Some(commit) = git
        .run(directory, &["log", "-1", "--format=%ct"])
        .ok()
        .and_then(|text| text.trim().parse().ok())
    {
        latest = latest.max(commit);
    }
    for session in sessions {
        latest = latest.max(session_used(state, storage, session));
    }
    // A clock that was once ahead must not keep it for ever.
    latest.min(now)
}

/// When a session last did anything, or came back from the archive.
fn session_used(state: &State, storage: &Storage, session: &Session) -> i64 {
    let said = state
        .activity
        .iter()
        .filter(|event| event.session_id == session.id)
        .map(|event| event.at.as_str())
        .chain(session.created_at.as_deref())
        .chain(session.unarchived_at.as_deref())
        .filter_map(crate::time::parse_iso8601)
        .max()
        .unwrap_or(0);
    let history = crate::history::History::new(storage.history());
    let shown = fs::metadata(history.file(&session.id))
        .and_then(|meta| meta.modified())
        .map_or(0, seconds);
    said.max(shown)
}

/// The sessions nobody has used for the days set in Settings, which may move
/// to the archive by themselves. Never one that is pinned, runs (`busy`), has
/// something to say when it is resumed, or works for a task that is not done.
/// Nor one whose worktree is still there: archiving would call that work over
/// and take the worktree too, while on its own it goes for idleness only when
/// everything in it is committed. The session follows it later.
pub fn set_aside(
    state: &State,
    storage: &Storage,
    busy: &dyn Fn(&str) -> bool,
    now: i64,
) -> Vec<String> {
    let days = state.settings.archive_idle_days;
    if days <= 0 {
        return Vec::new();
    }
    let open: Vec<&Task> = state
        .tasks
        .iter()
        .filter(|task| task.status != TaskStatus::Done)
        .collect();
    let works = |session: &Session| {
        open.iter().any(|task| {
            session.task_id.as_deref() == Some(&task.id)
                || session.qa_of.as_deref() == Some(&task.id)
                || [
                    task.session_id.as_deref(),
                    task.review
                        .as_ref()
                        .and_then(|run| run.session_id.as_deref()),
                    task.plan.as_ref().and_then(|run| run.session_id.as_deref()),
                ]
                .contains(&Some(session.id.as_str()))
        })
    };
    state
        .sessions
        .iter()
        .filter(|session| {
            let builder = session
                .review_of
                .as_deref()
                .and_then(|id| state.sessions.iter().find(|other| other.id == id));
            !session.is_archived()
                && !session.is_pinned()
                && session.resume_prompt.is_none()
                && !works(session)
                && !builder.is_some_and(works)
                && (session.worktree_removed()
                    || !session
                        .working_directory
                        .as_deref()
                        .is_some_and(|folder| folder.starts_with(storage.worktrees())))
                && !busy(&session.id)
        })
        .filter(|session| {
            // Never dated and never seen: there is no telling how old it is.
            let used = session_used(state, storage, session);
            used > 0 && now - used >= days * DAY
        })
        .map(|session| session.id.clone())
        .collect()
}

/// Installed packages say nothing of when the worktree was used, and they are
/// most of its files.
const PACKAGES: &[&str] = &["node_modules", "vendor", "target", ".venv"];

// ponytail: four levels deep, so a file edited deeper is missed when it is
// ignored too (a tracked one shows as uncommitted). Raise it if that bites.
fn newest_change(folder: &Path, depth: usize) -> i64 {
    let own = fs::symlink_metadata(folder)
        .and_then(|meta| meta.modified())
        .map_or(0, seconds);
    if depth == 0 {
        return own;
    }
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                let name = entry.file_name();
                return (!PACKAGES.iter().any(|skip| name == *skip))
                    .then(|| newest_change(&entry.path(), depth - 1));
            }
            entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .map(seconds)
        })
        .fold(own, i64::max)
}

/// The space a folder takes on disk; links are not followed.
fn size(folder: &Path) -> u64 {
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => size(&entry.path()),
            _ => entry.metadata().map_or(0, |meta| on_disk(&meta)),
        })
        .sum()
}

#[cfg(unix)]
fn on_disk(meta: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    meta.blocks() * 512
}

#[cfg(not(unix))]
fn on_disk(meta: &fs::Metadata) -> u64 {
    meta.len()
}

/// Removes one worktree as [`scan`] just read it. Without `force` it must hold
/// nothing unsaved, and Git checks that again. Finished work takes its merged
/// branch and its checkpoints with it.
pub fn remove(git: &Git, storage: &Storage, tree: &Tree, force: bool) -> Result<()> {
    ensure!(
        tree.directory.parent() == Some(storage.worktrees().as_path()),
        "Only worktrees created by this app can be removed."
    );
    ensure!(
        tree.reason != Reason::Busy,
        "Stop all sessions using this worktree first."
    );
    ensure!(
        force || !matches!(tree.reason, Reason::Unsaved | Reason::Broken),
        "This worktree holds work that is saved nowhere else."
    );
    let Some(project_path) = &tree.project_path else {
        fs::remove_dir_all(&tree.directory)?;
        return Ok(());
    };
    crate::worktree::remove_checkout(
        git,
        &RemovePlan {
            project_path: project_path.clone(),
            directory: tree.directory.clone(),
            linked: tree.sessions.clone(),
            force,
        },
    )?;
    if tree.over() {
        if let Some(branch) = &tree.spent_branch {
            // Refused while another worktree is on it, which is as well.
            let _ = git.run(project_path, &["branch", "-D", "--", branch]);
        }
        forget_turns(git, project_path, &tree.sessions);
    }
    Ok(())
}

/// Notes in the workspace that a worktree is gone. Finished work is archived;
/// work set aside stays listed, and resuming it brings the worktree back.
pub fn record(workspace: &mut Workspace, tree: &Tree) -> Result<()> {
    let (directory, over) = (tree.directory.clone(), tree.over());
    workspace
        .update(move |state| {
            for session in &mut state.sessions {
                if session.working_directory.as_deref() == Some(directory.as_path()) {
                    session.worktree_removed = Some(true);
                    if over {
                        session.archived = Some(true);
                    }
                }
                if let Some(dirs) = &mut session.add_dirs {
                    dirs.retain(|dir| *dir != directory);
                }
            }
            for task in &mut state.tasks {
                task.extra_checkouts
                    .retain(|checkout| checkout.directory != directory);
            }
            Ok(())
        })
        .map(|_| ())
}

/// Drops the turn checkpoints of sessions that are gone or finished.
pub fn forget_turns(git: &Git, repository: &Path, sessions: &[String]) {
    for id in sessions {
        let _ = git.clear_turns(repository, id);
    }
}

/// Where the checkpoints of these sessions are, asked before the sessions are
/// removed: `(repository, sessions)`, for [`forget_turns`] afterwards.
pub fn turns_of(state: &State, sessions: &[String]) -> Vec<(PathBuf, Vec<String>)> {
    state
        .projects
        .iter()
        .filter_map(|project| {
            let ids: Vec<String> = state
                .sessions
                .iter()
                .filter(|s| s.project_id == project.id && sessions.contains(&s.id))
                .map(|s| s.id.clone())
                .collect();
            (!ids.is_empty()).then(|| (project.path.clone(), ids))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        Facts {
            busy: false,
            broken: false,
            unsaved: false,
            closed: false,
            finished: false,
            may_idle: true,
            days_unused: 100,
        }
    }

    #[test]
    fn nothing_in_use_or_unsaved_ever_goes_by_itself() {
        let over = || Facts {
            closed: true,
            finished: true,
            ..facts()
        };
        for (reason, facts) in [
            (
                Reason::Busy,
                Facts {
                    busy: true,
                    ..over()
                },
            ),
            (
                Reason::Unsaved,
                Facts {
                    unsaved: true,
                    ..over()
                },
            ),
            (
                Reason::Broken,
                Facts {
                    broken: true,
                    ..over()
                },
            ),
        ] {
            assert_eq!(decide(&facts, 14), (reason, false));
        }
    }

    #[test]
    fn finished_work_rests_three_days_and_idle_work_the_days_set() {
        let at = |days_unused, finished| Facts {
            days_unused,
            finished,
            ..facts()
        };
        assert_eq!(decide(&at(2, true), 14), (Reason::Finished, false));
        assert_eq!(decide(&at(3, true), 14), (Reason::Finished, true));
        assert_eq!(decide(&at(13, false), 14), (Reason::Active, false));
        assert_eq!(decide(&at(14, false), 14), (Reason::Idle, true));
        // Never: only finished work goes.
        assert_eq!(decide(&at(999, false), 0), (Reason::Active, false));
        assert_eq!(decide(&at(3, true), 0), (Reason::Finished, true));
        // Pinned, or not to be brought back.
        let kept = Facts {
            may_idle: false,
            ..facts()
        };
        assert_eq!(decide(&kept, 14), (Reason::Active, false));
    }
}
