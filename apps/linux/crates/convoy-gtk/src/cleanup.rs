//! Worktrees that are no longer needed (`convoy_core::cleanup`), at work: once
//! an hour the ones due go and a toast says so, and Settings opens the list
//! of them all to free the space now.

use crate::state::{background, background_result, App};
use adw::prelude::*;
use convoy_core::cleanup::{self, Reason, Tree};
use convoy_core::Git;
use gtk::glib;
use std::collections::HashSet;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const EVERY: Duration = Duration::from_secs(60 * 60);

pub fn start(app: &Rc<App>) {
    // The window and its agents come first.
    glib::timeout_add_local_once(Duration::from_secs(30), {
        let app = app.clone();
        move || sweep(&app)
    });
    glib::timeout_add_local(EVERY, {
        let app = app.clone();
        move || {
            sweep(&app);
            glib::ControlFlow::Continue
        }
    });
}

/// Sessions whose folder must stay as it is: running, or in the middle of a
/// worktree operation.
fn in_use(app: &App) -> HashSet<String> {
    let mut ids = app.busy.borrow().clone();
    ids.extend(
        app.views
            .borrow()
            .iter()
            .filter(|(_, view)| view.running())
            .map(|(id, _)| id.clone()),
    );
    ids
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() as i64)
}

/// Reads worktrees off the main loop: every one, or those in `only`.
fn scan(
    app: &Rc<App>,
    only: Option<Vec<PathBuf>>,
    measure: bool,
) -> impl Fn() -> Vec<Tree> + Send + 'static {
    let state = app.workspace.borrow().state().clone();
    let storage = app.storage.clone();
    let used = in_use(app);
    move || {
        cleanup::scan(
            &state,
            &storage,
            &Git::default(),
            only.as_deref(),
            measure,
            &|_, sessions| sessions.iter().any(|id| used.contains(id)),
            now(),
        )
    }
}

fn sweep(app: &Rc<App>) {
    let read = scan(app, None, false);
    background(
        app,
        move || Ok(read()),
        |app, trees| {
            let due: Vec<PathBuf> = trees
                .into_iter()
                .filter(|tree| tree.due)
                .map(|tree| tree.directory)
                .collect();
            clean(app, due, None);
        },
    );
}

/// Removes these worktrees off the main loop. `discard` names those a person
/// agreed to lose unsaved work in; without it only what is due goes, and what
/// could not go is left for the next time.
fn clean(app: &Rc<App>, directories: Vec<PathBuf>, discard: Option<Vec<PathBuf>>) {
    if directories.is_empty() {
        return;
    }
    // Read before its sessions are held, or holding them would keep it.
    let read = scan(app, Some(directories.clone()), true);
    let used = in_use(app);
    let held: Vec<String> = {
        let workspace = app.workspace.borrow();
        directories
            .iter()
            .flat_map(|directory| cleanup::users(workspace.state(), directory))
            .filter(|id| !used.contains(id))
            .collect()
    };
    app.busy.borrow_mut().extend(held.iter().cloned());
    app.refresh_selection();

    let storage = app.storage.clone();
    let asked = discard.is_some();
    background_result(
        app,
        move || {
            Ok(read()
                .into_iter()
                .filter(|tree| asked || tree.due)
                .map(|tree| {
                    let force = discard
                        .as_ref()
                        .is_some_and(|discard| discard.contains(&tree.directory));
                    let outcome = cleanup::remove(&Git::default(), &storage, &tree, force);
                    (tree, outcome)
                })
                .collect::<Vec<_>>())
        },
        move |app, outcomes| {
            for id in &held {
                app.busy.borrow_mut().remove(id);
            }
            let (mut removed, mut bytes) = (0, 0);
            for (tree, outcome) in outcomes.unwrap_or_default() {
                let recorded =
                    outcome.and_then(|()| cleanup::record(&mut app.workspace.borrow_mut(), &tree));
                match recorded {
                    Ok(()) => {
                        removed += 1;
                        bytes += tree.bytes;
                    }
                    Err(error) if asked => app.error(format!("{}: {error}", tree.title)),
                    Err(_) => {}
                }
            }
            if removed > 0 {
                app.toasts.add_toast(
                    adw::Toast::builder()
                        .title(format!(
                            "Removed {removed} {}, {} freed",
                            if removed == 1 {
                                "worktree"
                            } else {
                                "worktrees"
                            },
                            size(bytes)
                        ))
                        .build(),
                );
                crate::window::rebuild_tabs(app);
            }
            app.sync();
        },
    );
}

fn size(bytes: u64) -> String {
    glib::format_size(bytes).to_string()
}

fn why(tree: &Tree) -> String {
    match tree.reason {
        Reason::Busy => "In use now".into(),
        Reason::Unsaved if tree.changes > 0 => format!("Uncommitted files: {}", tree.changes),
        Reason::Unsaved => "Commits that are on no branch".into(),
        Reason::Broken => "Its repository cannot be read".into(),
        Reason::Closed => "Its sessions are archived or deleted".into(),
        Reason::Finished => "Its work is done or merged".into(),
        Reason::Idle => "Not used for a long time".into(),
        Reason::Active => "Still being worked on".into(),
    }
}

/// Every worktree Convoy made, with its size and the reason it stays or goes.
/// Those nobody needs are picked already.
pub fn dialog(app: &Rc<App>) {
    let read = scan(app, None, true);
    background(app, move || Ok(read()), show);
}

fn show(app: &Rc<App>, trees: Vec<Tree>) {
    if trees.is_empty() {
        app.toasts
            .add_toast(adw::Toast::new("Convoy has no worktrees."));
        return;
    }
    let list = gtk::ListBox::builder()
        .selection_mode(gtk::SelectionMode::None)
        .css_classes(["boxed-list"])
        .build();
    let rows: Vec<(Tree, gtk::CheckButton)> = trees
        .into_iter()
        .map(|tree| {
            let check = gtk::CheckButton::builder()
                .active(tree.over() || tree.reason == Reason::Idle)
                .sensitive(tree.reason != Reason::Busy)
                .valign(gtk::Align::Center)
                .build();
            let row = adw::ActionRow::builder()
                .use_markup(false)
                .title(&tree.title)
                .subtitle(format!("{} · {}", why(&tree), size(tree.bytes)))
                .activatable_widget(&check)
                .build();
            row.add_prefix(&check);
            list.append(&row);
            (tree, check)
        })
        .collect();
    let scroller = gtk::ScrolledWindow::builder()
        .hscrollbar_policy(gtk::PolicyType::Never)
        .propagate_natural_height(true)
        .max_content_height(360)
        .child(&list)
        .build();

    let dialog = adw::AlertDialog::builder()
        .heading("Clean up worktrees")
        .body(
            "Only folders Convoy created. Your project's own folder is never touched, \
             and a branch with unmerged commits is kept.",
        )
        .extra_child(&scroller)
        .build();
    dialog.add_response("cancel", "Cancel");
    dialog.add_response("remove", "Remove selected");
    dialog.set_response_appearance("remove", adw::ResponseAppearance::Destructive);
    dialog.set_close_response("cancel");
    dialog.connect_response(None, {
        let app = app.clone();
        move |_, response| {
            if response != "remove" {
                return;
            }
            let picked: Vec<&Tree> = rows
                .iter()
                .filter(|(_, check)| check.is_active())
                .map(|(tree, _)| tree)
                .collect();
            let directories = picked.iter().map(|tree| tree.directory.clone()).collect();
            let unsaved: Vec<&Tree> = picked
                .into_iter()
                .filter(|tree| matches!(tree.reason, Reason::Unsaved | Reason::Broken))
                .collect();
            if unsaved.is_empty() {
                clean(&app, directories, Some(Vec::new()));
            } else {
                confirm_unsaved(&app, directories, &unsaved);
            }
        }
    });
    dialog.present(Some(&app.window));
}

/// Work that is saved nowhere else is asked about by name.
fn confirm_unsaved(app: &Rc<App>, directories: Vec<PathBuf>, unsaved: &[&Tree]) {
    let names: Vec<String> = unsaved
        .iter()
        .map(|tree| format!("{}: {}", tree.title, why(tree)))
        .collect();
    let discard: Vec<PathBuf> = unsaved.iter().map(|tree| tree.directory.clone()).collect();
    let dialog = adw::AlertDialog::builder()
        .heading("Delete work that is saved nowhere else?")
        .body(format!(
            "These worktrees hold files or commits that exist only there. \
             They cannot be brought back.\n\n{}",
            names.join("\n")
        ))
        .build();
    dialog.add_response("cancel", "Cancel");
    dialog.add_response("remove", "Delete anyway");
    dialog.set_response_appearance("remove", adw::ResponseAppearance::Destructive);
    dialog.set_close_response("cancel");
    dialog.connect_response(None, {
        let app = app.clone();
        move |_, response| {
            if response == "remove" {
                clean(&app, directories.clone(), Some(discard.clone()));
            }
        }
    });
    dialog.present(Some(&app.window));
}

/// Brings back the worktree of a session set aside for long, set up as when
/// it was made, then starts the session.
pub fn restore_and_start(app: &Rc<App>, id: &str) {
    let plan =
        convoy_core::worktree::plan_restore(&app.workspace.borrow(), id, &app.storage.worktrees());
    let plan = match plan {
        Ok(plan) => plan,
        Err(error) => return app.error(error),
    };
    let held = cleanup::users(app.workspace.borrow().state(), &plan.directory);
    app.busy.borrow_mut().extend(held.iter().cloned());
    app.refresh_selection();
    app.toasts
        .add_toast(adw::Toast::new("Bringing back the session's worktree…"));

    let directory = plan.directory.clone();
    let id = id.to_string();
    background_result(
        app,
        move || {
            convoy_core::worktree::restore_checkout(&Git::default(), &plan)?;
            // The checkout is there; a setup that fails is said, not fatal.
            Ok(convoy_core::worktree::setup_within(
                &plan.project_path,
                &plan.directory,
                &plan.shared_paths,
                plan.setup_command
                    .as_deref()
                    .filter(|value| !value.trim().is_empty()),
                &convoy_core::StdRunner,
                Duration::from_secs(15 * 60),
            )
            .err()
            .map(|error| error.to_string()))
        },
        move |app, outcome| {
            for id in &held {
                app.busy.borrow_mut().remove(id);
            }
            let recorded = outcome.and_then(|warning| {
                convoy_core::worktree::record_restore(&mut app.workspace.borrow_mut(), &directory)
                    .map(|()| warning)
            });
            match recorded {
                Ok(warning) => {
                    if let Some(warning) = warning {
                        app.error(warning);
                    }
                    app.sync();
                    crate::terminal::start(app, &id);
                }
                Err(error) => {
                    app.error(error);
                    app.refresh_selection();
                }
            }
        },
    );
}
