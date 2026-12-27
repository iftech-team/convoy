//! Worktrees that go by themselves, on real repositories: what goes, what
//! stays, and that nothing outside Convoy's own folder is ever touched.

mod common;

use common::{fixture, new_session};
use convoy_core::cleanup::{self, Reason, Tree};
use convoy_core::planning::TaskInput;
use convoy_core::workspace::model::{Agent, PublishMode, TaskStatus};
use convoy_core::{worktree, Git, Storage, Workspace};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

struct World {
    _fixture: common::Fixture,
    storage: Storage,
    workspace: Workspace,
    git: Git,
    repo: PathBuf,
    project: String,
}

fn commit(git: &Git, folder: &Path, message: &str) {
    git.run(folder, &["add", "-A"]).unwrap();
    git.run(folder, &["commit", "-m", message]).unwrap();
}

fn world() -> World {
    let fixture = fixture();
    let git = Git::default();
    let repo = fixture.path().join("repo");
    fs::create_dir(&repo).unwrap();
    git.run(&repo, &["init", "-b", "main"]).unwrap();
    for (key, value) in [
        ("user.name", "Convoy Test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgSign", "false"),
    ] {
        git.run(&repo, &["config", key, value]).unwrap();
    }
    fs::write(repo.join(".gitignore"), ".env\nnode_modules/\n").unwrap();
    commit(&git, &repo, "initial");
    // What a person keeps in their own checkout, unknown to Git.
    fs::write(repo.join(".env"), "SECRET=main").unwrap();
    fs::create_dir(repo.join("node_modules")).unwrap();
    fs::write(repo.join("node_modules/lib.js"), "main").unwrap();

    let storage = Storage::new(fixture.path().join("data"));
    fs::create_dir_all(storage.root()).unwrap();
    let mut workspace = Workspace::load(storage.workspace_file()).unwrap();
    workspace.add_project(&repo).unwrap();
    let project = workspace.state().projects[0].id.clone();
    World {
        _fixture: fixture,
        storage,
        workspace,
        git,
        repo,
        project,
    }
}

impl World {
    /// A session in a worktree of its own, with ignored files in it.
    fn session(&mut self, branch: &str) -> (String, PathBuf) {
        self.workspace
            .add_session(new_session(&self.project, Agent::Claude, branch))
            .unwrap();
        let id = self.workspace.state().sessions.last().unwrap().id.clone();
        let directory = self
            .git
            .create_worktree(&self.repo, &self.storage.worktrees(), branch)
            .unwrap();
        worktree::record_create(&mut self.workspace, &id, &directory, branch).unwrap();
        fs::write(directory.join(".env"), "SECRET=tree").unwrap();
        fs::create_dir(directory.join("node_modules")).unwrap();
        fs::write(directory.join("node_modules/lib.js"), "tree").unwrap();
        (id, directory)
    }

    fn work(&self, directory: &Path, file: &str) {
        fs::write(directory.join(file), "work").unwrap();
        commit(&self.git, directory, file);
    }

    /// The worktree as it is read `days` from now.
    fn after(&self, days: i64, directory: &Path) -> Tree {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        cleanup::scan(
            self.workspace.state(),
            &self.storage,
            &self.git,
            Some(&[directory.to_path_buf()]),
            true,
            &|_, _| false,
            // A minute over, for the files written while the test ran.
            now + days * 86_400 + 60,
        )
        .pop()
        .expect("the worktree is listed")
    }

    fn branch_exists(&self, branch: &str) -> bool {
        self.git.succeeds(
            &self.repo,
            &["show-ref", "--verify", &format!("refs/heads/{branch}")],
        )
    }

    fn main_checkout_is_untouched(&self) {
        assert_eq!(
            fs::read_to_string(self.repo.join(".env")).unwrap(),
            "SECRET=main"
        );
        assert_eq!(
            fs::read_to_string(self.repo.join("node_modules/lib.js")).unwrap(),
            "main"
        );
    }
}

#[test]
fn squashed_work_goes_after_three_days_with_its_branch_and_checkpoints() {
    let mut world = world();
    let (id, directory) = world.session("convoy/squashed");
    world.work(&directory, "feature.txt");
    world
        .git
        .record_turn(&directory, &id, "Turn finished")
        .unwrap();
    assert_eq!(world.after(4, &directory).reason, Reason::Active);

    world
        .git
        .run(&world.repo, &["merge", "--squash", "convoy/squashed"])
        .unwrap();
    commit(&world.git, &world.repo, "squashed");
    // The base moves on afterwards.
    world.work(&world.repo, "later.txt");

    let early = world.after(2, &directory);
    assert_eq!((early.reason, early.due), (Reason::Finished, false));
    let tree = world.after(3, &directory);
    assert_eq!((tree.reason, tree.due), (Reason::Finished, true));
    assert!(tree.bytes > 0);

    cleanup::remove(&world.git, &world.storage, &tree, false).unwrap();
    cleanup::record(&mut world.workspace, &tree).unwrap();
    assert!(!directory.exists());
    assert!(!world.branch_exists("convoy/squashed"));
    assert!(world.git.turns(&world.repo, &id).unwrap().is_empty());
    let session = world.workspace.session(&id).unwrap();
    assert!(session.is_archived() && session.worktree_removed());
    world.main_checkout_is_untouched();
}

#[test]
fn idle_work_keeps_its_branch_and_session_and_comes_back_where_it_was() {
    let mut world = world();
    let (id, directory) = world.session("convoy/idle");
    world.work(&directory, "half-done.txt");
    world
        .git
        .record_turn(&directory, &id, "Turn finished")
        .unwrap();

    assert_eq!(world.after(13, &directory).reason, Reason::Active);
    let tree = world.after(14, &directory);
    assert_eq!((tree.reason, tree.due), (Reason::Idle, true));
    cleanup::remove(&world.git, &world.storage, &tree, false).unwrap();
    cleanup::record(&mut world.workspace, &tree).unwrap();
    assert!(!directory.exists());
    assert!(world.branch_exists("convoy/idle"), "unmerged work is kept");
    let session = world.workspace.session(&id).unwrap();
    assert!(session.worktree_removed() && !session.is_archived());

    let root = world.storage.worktrees();
    let plan = worktree::plan_restore(&world.workspace, &id, &root).unwrap();
    worktree::restore_checkout(&world.git, &plan).unwrap();
    worktree::record_restore(&mut world.workspace, &plan.directory).unwrap();
    assert_eq!(plan.directory, directory);
    assert!(directory.join("half-done.txt").exists());
    assert_eq!(world.git.turns(&directory, &id).unwrap().len(), 1);
    assert!(!world.workspace.session(&id).unwrap().worktree_removed());
    world.main_checkout_is_untouched();
}

#[test]
fn unsaved_work_stays_unless_a_person_says_otherwise() {
    let mut world = world();
    let (id, directory) = world.session("convoy/dirty");
    world
        .workspace
        .update(|state| {
            state.sessions[0].archived = Some(true);
            Ok(())
        })
        .unwrap();
    fs::write(directory.join("notes.txt"), "only here").unwrap();
    // A repository told not to show new files must not hide them from this.
    world
        .git
        .run(&world.repo, &["config", "status.showUntrackedFiles", "no"])
        .unwrap();

    let tree = world.after(100, &directory);
    assert_eq!((tree.reason, tree.due), (Reason::Unsaved, false));
    assert_eq!(tree.changes, 1);
    assert!(cleanup::remove(&world.git, &world.storage, &tree, false).is_err());
    assert!(directory.join("notes.txt").exists());

    // Commits on no branch are unsaved too: nothing else holds them.
    fs::remove_file(directory.join("notes.txt")).unwrap();
    world
        .git
        .run(&directory, &["checkout", "--detach"])
        .unwrap();
    assert_eq!(world.after(100, &directory).reason, Reason::Closed);
    world.work(&directory, "loose.txt");
    let loose = world.after(100, &directory);
    assert_eq!((loose.reason, loose.due), (Reason::Unsaved, false));

    cleanup::remove(&world.git, &world.storage, &loose, true).unwrap();
    assert!(!directory.exists());
    assert!(world.workspace.session(&id).is_ok());
}

#[test]
fn a_new_branch_is_not_merged_work_and_a_pinned_session_is_not_idle() {
    let mut world = world();
    let (_, directory) = world.session("convoy/new");
    // Its base holds all of it, and moves on: still nothing was done there.
    world.work(&world.repo, "later.txt");
    assert_eq!(world.after(5, &directory).reason, Reason::Active);

    world
        .workspace
        .update(|state| {
            state.sessions[0].pinned = Some(true);
            Ok(())
        })
        .unwrap();
    assert_eq!(world.after(100, &directory).reason, Reason::Active);

    let busy = cleanup::scan(
        world.workspace.state(),
        &world.storage,
        &world.git,
        None,
        true,
        &|_, _| true,
        i64::MAX,
    );
    assert_eq!((busy[0].reason, busy[0].due), (Reason::Busy, false));
    assert!(cleanup::remove(&world.git, &world.storage, &busy[0], true).is_err());
}

#[test]
fn a_folder_whose_session_was_deleted_goes_and_unmerged_commits_stay() {
    let mut world = world();
    let (id, directory) = world.session("convoy/orphan");
    world.work(&directory, "feature.txt");
    world.workspace.remove_sessions(&[id]).unwrap();

    let tree = world.after(3, &directory);
    assert_eq!((tree.reason, tree.due), (Reason::Closed, true));
    assert_eq!(tree.title, "convoy/orphan");
    cleanup::remove(&world.git, &world.storage, &tree, false).unwrap();
    assert!(!directory.exists());
    assert!(world.branch_exists("convoy/orphan"));
}

#[test]
fn a_task_keeps_its_other_repositories_until_it_is_done() {
    let mut world = world();
    let (id, own) = world.session("convoy/task");
    world
        .workspace
        .save_task(TaskInput {
            project_id: world.project.clone(),
            title: "Two repositories".into(),
            skills: None,
            id: None,
            spec_id: None,
            details: String::new(),
            findings: String::new(),
            agent: Agent::Claude,
            acp_agent: None,
            mode: PublishMode::None,
            auto_review: false,
        })
        .unwrap();
    // The same repository stands for the second one.
    let directory = world
        .git
        .create_worktree(&world.repo, &world.storage.worktrees(), "convoy/task-2")
        .unwrap();
    world.work(&directory, "feature.txt");
    world
        .git
        .run(&world.repo, &["merge", "--no-ff", "convoy/task-2"])
        .unwrap();
    let (project, folder) = (world.project.clone(), directory.clone());
    world
        .workspace
        .update(move |state| {
            let task = &mut state.tasks[0];
            state.sessions[0].add_dirs = Some(vec![folder.clone()]);
            state.sessions[0].task_id = Some(task.id.clone());
            task.session_id = Some(id);
            task.status = TaskStatus::Review;
            task.extra_checkouts = vec![convoy_core::model::ExtraCheckout {
                project_id: project,
                directory: folder,
                branch: "convoy/task-2".into(),
            }];
            Ok(())
        })
        .unwrap();
    assert_eq!(world.after(100, &directory).reason, Reason::Active);

    world
        .workspace
        .update(|state| {
            state.tasks[0].status = TaskStatus::Done;
            Ok(())
        })
        .unwrap();
    let tree = world.after(3, &directory);
    assert_eq!((tree.reason, tree.due), (Reason::Finished, true));
    cleanup::remove(&world.git, &world.storage, &tree, false).unwrap();
    cleanup::record(&mut world.workspace, &tree).unwrap();
    assert!(!directory.exists() && own.exists());
    assert!(!world.branch_exists("convoy/task-2"));
    assert!(world.workspace.state().tasks[0].extra_checkouts.is_empty());
    assert!(!world.workspace.state().sessions[0].is_archived());
}

#[cfg(unix)]
#[test]
fn only_real_folders_in_convoys_own_root_are_looked_at() {
    let world = world();
    let root = world.storage.worktrees();
    fs::create_dir_all(&root).unwrap();
    std::os::unix::fs::symlink(&world.repo, root.join("link")).unwrap();
    // Not a worktree: never judged, never due.
    fs::create_dir(root.join("plain")).unwrap();
    let list = cleanup::scan(
        world.workspace.state(),
        &world.storage,
        &world.git,
        None,
        true,
        &|_, _| false,
        i64::MAX,
    );
    assert_eq!(list.len(), 1);
    assert_eq!((list[0].reason, list[0].due), (Reason::Broken, false));

    let mut elsewhere = list[0].clone();
    elsewhere.directory = world.repo.clone();
    assert!(cleanup::remove(&world.git, &world.storage, &elsewhere, true).is_err());
    world.main_checkout_is_untouched();
}

#[test]
fn a_session_nobody_uses_moves_to_the_archive_but_never_one_that_is_needed() {
    let mut world = world();
    let project = world.project.clone();
    let mut plain = |title: &str| {
        world
            .workspace
            .add_session(new_session(&project, Agent::Claude, title))
            .unwrap();
        world.workspace.state().sessions.last().unwrap().id.clone()
    };
    let old = plain("old");
    let pinned = plain("pinned");
    let running = plain("running");
    let told = plain("told");
    let building = plain("building");
    let reviewing = plain("reviewing");
    // Uncommitted work in a worktree: the archive must not call it over.
    let (tree, directory) = world.session("convoy/open");
    fs::write(directory.join("draft.txt"), "draft").unwrap();
    world
        .workspace
        .save_task(TaskInput {
            project_id: project,
            title: "Task".into(),
            skills: None,
            id: None,
            spec_id: None,
            details: String::new(),
            findings: String::new(),
            agent: Agent::Claude,
            acp_agent: None,
            mode: PublishMode::None,
            auto_review: false,
        })
        .unwrap();
    world
        .workspace
        .update(|state| {
            let task = state.tasks[0].id.clone();
            state.tasks[0].status = TaskStatus::Review;
            for session in &mut state.sessions {
                match session.title.as_str() {
                    "pinned" => session.pinned = Some(true),
                    "told" => session.resume_prompt = Some("Go on".into()),
                    "building" => session.task_id = Some(task.clone()),
                    "reviewing" => session.review_of = Some(building.clone()),
                    _ => {}
                }
            }
            Ok(())
        })
        .unwrap();

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let after = |world: &World, days: i64| {
        cleanup::set_aside(
            world.workspace.state(),
            &world.storage,
            &|id| id == running,
            now + days * 86_400 + 60,
        )
    };
    assert!(after(&world, 13).is_empty());
    assert_eq!(after(&world, 14), std::slice::from_ref(&old));

    // Done work and a worktree that has gone let their sessions go too.
    world
        .workspace
        .update(|state| {
            state.tasks[0].status = TaskStatus::Done;
            for session in &mut state.sessions {
                if session.id == tree {
                    session.worktree_removed = Some(true);
                }
            }
            Ok(())
        })
        .unwrap();
    let gone = after(&world, 14);
    assert_eq!(
        gone,
        [&old, &building, &reviewing, &tree].map(String::clone)
    );
    assert!(!gone.contains(&pinned) && !gone.contains(&told));

    // One taken out of the archive has been used: it does not go straight back.
    world
        .workspace
        .update(|state| {
            for session in &mut state.sessions {
                session.created_at = Some("2020-01-01T00:00:00Z".into());
                session.archived = Some(true);
            }
            Ok(())
        })
        .unwrap();
    let back = convoy_core::workspace::SessionPatch {
        archived: Some(false),
        ..Default::default()
    };
    world.workspace.edit_session(&old, back, false).unwrap();
    assert!(after(&world, 1).is_empty());
    assert_eq!(after(&world, 14), [old]);

    world
        .workspace
        .save_settings(convoy_core::workspace::SettingsPatch {
            archive_idle_days: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert!(after(&world, 300).is_empty(), "turned off");
}
