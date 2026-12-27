//! Convoy for Windows and Linux.
//!
//! The rules live in `convoy-core`, unchanged from the GTK build: it was
//! written with no toolkit dependency precisely so the front end could be
//! replaced without touching them. This crate is the thin layer between that
//! core and a web view — commands in, events out.

mod automations;
mod browser;
mod budget;
mod chat;
mod cleanup;
mod commands;
#[cfg(target_os = "macos")]
mod exceptions;
mod helpers;
mod mcp;
mod monitor;
mod pipeline;
mod power;
mod preview;
mod pty;
mod pull_requests;
mod qa;
mod remote;
mod skills;
mod sync;
mod tasks;
mod update;

use std::sync::Arc;
use tauri::{Emitter, Manager};

/// Quitting once the user has said yes. The agents go with the process; this
/// asks them to stop first so an exit code is recorded for each.
#[tauri::command]
fn quit_now(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        stop_agents(&app);
        app.exit(0);
    });
}

/// Asks every agent to stop and gives the stops time to be sent: long enough
/// for that, short enough not to feel stuck. Quitting and updating both end
/// the process right after.
pub(crate) fn stop_agents<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let terminals = app.state::<Arc<pty::Terminals>>();
    let chats = app.state::<Arc<chat::Chats>>();
    for id in terminals.ids() {
        terminals.stop(&id);
    }
    for id in chats.ids() {
        chats.stop(&id);
    }
    std::thread::sleep(std::time::Duration::from_millis(400));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// A key held down repeats, as in Terminal, instead of offering its accents.
/// Only this run's fallback: what a person set for the app or the Mac wins.
#[cfg(target_os = "macos")]
fn repeat_held_keys() {
    use objc2_foundation::{ns_string, NSDictionary, NSNumber, NSUserDefaults};
    let off = NSNumber::new_bool(false);
    let values = NSDictionary::from_slices(&[ns_string!("ApplePressAndHoldEnabled")], &[&*off]);
    // SAFETY: a property list of a string and a number, as the call asks for.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&values.cast_unchecked()) };
}

pub fn run() {
    // The remote settings a headless app starts with may hold a secret. They are
    // taken out of the environment before any thread or child process exists,
    // so no agent or setup command inherits them.
    let remote_environment = remote::take_environment();
    // Claude runs the hook once per event with no display. It must be handled
    // before anything else starts.
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments.first().is_some_and(|value| value == "--hook") {
        if let Some(output) = arguments.get(1) {
            if let Some(line) = convoy_core::telemetry::hook::run(
                std::path::Path::new(output),
                &mut std::io::stdin().lock(),
            ) {
                print!("{line}");
            }
        }
        return;
    }
    // An outside agent reaches Convoy this way, as an MCP server on stdio.
    if arguments.first().is_some_and(|value| value == "--mcp") {
        std::process::exit(convoy_core::mcp::run_stdio());
    }
    // Every agent Convoy starts runs this for the tools that reach Convoy.
    if arguments
        .first()
        .is_some_and(|value| value == convoy_core::peers::mcp::FLAG)
    {
        std::process::exit(convoy_core::peers::mcp::run_stdio(&arguments[1..]));
    }
    // An agent's browser is this binary too, as an MCP server on stdio.
    if let [mode, profile, session, rest @ ..] = arguments.as_slice() {
        if mode == "--browser" {
            let profile = std::path::Path::new(profile);
            std::process::exit(convoy_core::browser::run_stdio(profile, session, rest));
        }
    }
    // A manager's agent starts, waits for and reads its helpers this way.
    // It needs the running app, but never a window of its own.
    if arguments.first().is_some_and(|value| value == "--session") {
        let code = convoy_core::helpers::cli::run(
            &arguments[1..],
            &|key| std::env::var(key).ok(),
            &mut std::io::stdout().lock(),
            &mut std::io::stderr().lock(),
        );
        std::process::exit(code);
    }

    #[cfg(target_os = "macos")]
    repeat_held_keys();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // On macOS, as the Swift app does, closing the window only hides it:
        // the agents keep working and the Dock icon brings it back. Quitting
        // is ⌘Q, which asks first (below). Elsewhere closing the window
        // quits, so it asks first when agents are running.
        .on_window_event(|window, event| {
            // A page in a window of its own does not outlive Convoy's.
            if matches!(event, tauri::WindowEvent::Destroyed) && window.label() == "main" {
                browser::close_windows(window.app_handle());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // A window on another host just closes.
                if window.label() != "main" {
                    return;
                }
                if cfg!(target_os = "macos") {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                let running = agents_running(window.app_handle());
                // A server has no one to ask.
                if running > 0 && !remote::headless() {
                    api.prevent_close();
                    let _ = window.emit("window:closing", running);
                }
            }
        })
        .manage(Arc::new(pty::Terminals::new()))
        .manage(Arc::new(chat::Chats::new()))
        .manage(commands::Workspace::new())
        .manage(tasks::Trackers::default())
        .manage(preview::Previews::default())
        .manage(browser::Browser::default())
        .manage(commands::Repositories::default())
        .manage(power::KeepAwake::default())
        .manage(monitor::Reports::default())
        .manage(pull_requests::Watches::default())
        .manage(commands::sweep::Sweep::default())
        .manage(Arc::new(commands::usage::Usage::default()))
        .manage(helpers::Helpers::default())
        .manage(automations::Automations::default())
        .manage(update::Updates::default())
        .manage(remote::Remote::with_environment(
            remote::headless(),
            remote_environment,
        ))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Ok(folder) = app.path().app_log_dir() {
                exceptions::install(folder);
            }
            // The first moments are dark too, before the page is there to
            // colour the window itself (state.js, paintFrame).
            if let Some(window) = app.get_webview_window("main") {
                use convoy_core::model::Theme;
                let chosen = app
                    .state::<commands::Workspace>()
                    .with(|core| Ok(core.settings().theme));
                let dark = match chosen {
                    Ok(Theme::Dark) => true,
                    Ok(Theme::Light) => false,
                    _ => window.theme().is_ok_and(|now| now == tauri::Theme::Dark),
                };
                if dark {
                    let color = tauri::window::Color(0x28, 0x2c, 0x34, 255);
                    let _ = window.set_background_color(Some(color));
                }
            }
            helpers::start_poller(app.handle().clone());
            helpers::start_post(app.handle().clone());
            mcp::start_poller(app.handle().clone());
            budget::start(app.handle().clone());
            cleanup::start(app.handle().clone());
            automations::start_scheduler(app.handle().clone());
            sync::start_worker(app.handle().clone());
            if !remote::headless() {
                update::start_worker(app.handle().clone());
            }
            app.state::<commands::Workspace>()
                .announce_tasks(app.handle().clone());
            remote::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tasks::integrations_list,
            tasks::integration_save,
            tasks::integration_remove,
            tasks::issues_search,
            tasks::integration_scopes,
            tasks::project_link_get,
            tasks::project_link_save,
            sync::tracker_statuses,
            sync::task_sync_retry,
            qa::qa_start,
            qa::qa_suggest_commands,
            pipeline::pipeline_tick,
            pipeline::pipeline_after_exit,
            pipeline::review_skip,
            pipeline::review_now,
            pipeline::task_publish,
            pipeline::task_publish_start,
            pipeline::task_plan,
            pipeline::plan_approve,
            pipeline::plan_request_changes,
            pipeline::task_docs_start,
            pipeline::task_docs_list,
            pipeline::task_doc_read,
            pipeline::task_doc_open,
            pipeline::task_doc_reveal,
            tasks::issues_parse_keys,
            tasks::issues_import,
            tasks::intake_tick,
            tasks::tasks_for,
            tasks::task_agent,
            tasks::issue_open,
            tasks::task_pr_open,
            commands::workspace_read,
            commands::settings_read,
            commands::settings_save,
            commands::project::project_open,
            commands::project::project_edit,
            commands::project::project_detail,
            commands::project::project_reconnect,
            commands::project::project_remove,
            commands::project::projects_remove_all,
            commands::project::project_move,
            commands::project::project_refresh,
            commands::project::path_reveal,
            commands::session::sessions_for,
            commands::session::session_detail,
            commands::session::session_create,
            commands::session::session_edit,
            commands::session::session_archive,
            commands::session::sessions_delete,
            commands::session::sessions_remove,
            commands::session::session_pin,
            commands::session::session_recover,
            commands::session::session_fork,
            commands::turns::turns_list,
            commands::turns::turn_record,
            commands::turns::turn_diff,
            commands::turns::turn_restore,
            commands::project::project_file_status,
            commands::project::project_file_write,
            commands::handoff::handoff_preview,
            commands::handoff::session_handoff,
            preview::preview_status,
            preview::preview_start,
            preview::preview_stop,
            browser::browser_open,
            browser::browser_send,
            browser::browser_control,
            browser::browser_window,
            mcp::mcp_status,
            mcp::mcp_decide,
            mcp::mcp_forget,
            pull_requests::pr_show,
            pull_requests::pr_find,
            pull_requests::pr_watch,
            pull_requests::pr_log,
            pull_requests::pr_resolve,
            pull_requests::pr_send,
            pull_requests::pr_tick,
            pull_requests::pr_summaries,
            commands::planning::task_retry,
            commands::planning::task_auto_retry,
            commands::session::sessions_search,
            commands::usage::usage_sessions,
            commands::session::session_start,
            commands::session::session_stop,
            commands::session::session_hibernate,
            commands::session::session_output,
            commands::session::session_view,
            chat::chat_start,
            chat::chat_history,
            chat::chat_send,
            chat::chat_answer,
            chat::chat_approvals,
            chat::chat_interrupt,
            chat::chat_models,
            chat::chat_set_model,
            chat::chat_set_effort,
            chat::session_set_permission_mode,
            commands::session::session_snapshot,
            commands::session::terminal_write,
            commands::clipboard::clipboard_write,
            commands::images::image_read,
            commands::session::terminal_resize,
            commands::session::terminal_paste,
            commands::session::attachment_save,
            commands::session::review_brief,
            commands::session::review_create,
            commands::session::review_builder,
            commands::session::git_status,
            commands::session::worktree_create,
            commands::session::git_refs,
            commands::session::account_login,
            commands::session::shell_open,
            commands::session::worktree_setup,
            commands::session::worktree_plan_remove,
            commands::session::worktree_remove,
            cleanup::worktrees_scan,
            cleanup::worktrees_clean,
            cleanup::worktree_restore,
            commands::session::quick_commands_read,
            commands::session::quick_command_save,
            commands::session::quick_command_remove,
            commands::session::quick_command_send,
            commands::files::files_snapshot,
            commands::files::files_read,
            commands::files::files_hunks,
            commands::files::files_mutate,
            commands::files::files_trash,
            commands::files::files_open,
            commands::files::commit_generate,
            commands::files::pr_create,
            commands::planning::planning_read,
            commands::planning::spec_save,
            commands::planning::spec_approve,
            commands::planning::spec_markdown,
            commands::planning::task_save,
            commands::planning::task_status,
            commands::planning::task_delete,
            commands::planning::task_dependencies,
            commands::planning::task_related,
            commands::planning::task_link_session,
            commands::planning::task_account,
            commands::agents::stage_agent_set,
            commands::planning::tasks_all,
            commands::planning::task_prepare,
            commands::planning::queue_summary,
            commands::planning::queue_next,
            commands::planning::task_repositories,
            commands::planning::queue_after_exit,
            commands::integrations::profiles_read,
            commands::integrations::profile_add,
            commands::integrations::profile_remove,
            commands::integrations::transcripts_scan,
            commands::integrations::transcripts_import,
            commands::integrations::history_scan,
            commands::sweep::history_sweep_scan,
            commands::sweep::history_sweep_import,
            commands::integrations::models_list,
            commands::agents::acp_agents_list,
            commands::agents::acp_agents_save,
            commands::agents::acp_registry_list,
            commands::agents::acp_registry_add,
            commands::integrations::api_provider_set,
            commands::integrations::api_provider_remove,
            commands::integrations::activity_read,
            commands::integrations::activity_clear,
            commands::docs::docs_list,
            commands::docs::doc_read,
            commands::docs::doc_write,
            commands::docs::spec_create,
            commands::docs::doc_prompts,
            commands::integrations::usage_read,
            commands::usage::usage_stats,
            commands::usage::usage_prices,
            commands::usage::usage_prices_save,
            commands::usage::usage_prices_reset,
            commands::limits::limits_read,
            commands::limits::diagnostics_run,
            commands::limits::setup_checks,
            commands::limits::review_template_default,
            commands::limits::worktrees_path,
            commands::limits::project_git,
            commands::icons::project_icon_set,
            commands::icons::icon_data,
            commands::macos::macos_import_preview,
            commands::macos::macos_import_run,
            monitor::monitor_tick,
            power::keep_awake,
            automations::automations_list,
            automations::automation_save,
            automations::automation_delete,
            automations::automation_enable,
            automations::automation_preview,
            automations::automation_run_now,
            skills::skills_list,
            skills::skills_discover,
            skills::skills_import,
            skills::skill_save,
            skills::skill_delete,
            skills::session_skills,
            update::update_status,
            update::update_check,
            update::update_install,
            quit_now,
            remote::remote_status,
            remote::remote_hosts,
            remote::remote_connect,
            remote::remote_forget,
            remote::remote_set_host,
            remote::remote_pair_code,
            remote::remote_devices,
            remote::remote_device_revoke,
            remote::remote_invoke,
            remote::remote_watch,
            remote::remote_publish_state,
            remote::remote_agent_states,
            remote::remote_publish_queues,
            remote::remote_queues,
            remote::remote_queue_start,
            remote::remote_queue_stop,
            remote::remote_notify,
            remote::remote_open_host,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Convoy")
        .run(|app, event| match event {
            // ⌘Q, or quitting from the Dock: running agents stop with the app,
            // so the window comes back and asks. `quit_now` exits with a code,
            // which is let through.
            tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } => {
                let running = agents_running(app);
                if running > 0 && !remote::headless() {
                    api.prevent_exit();
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                        let _ = window.emit("window:closing", running);
                    }
                }
            }
            // The apps started for preview go with Convoy, and its browser.
            tauri::RunEvent::Exit => {
                preview::stop_all(app);
                browser::close(app);
            }
            // The Dock icon clicked while the window is hidden.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        });
}

/// Agents running now. A login terminal or a shell is not an agent.
fn agents_running<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> usize {
    chat::running_ids(
        &app.state::<Arc<pty::Terminals>>(),
        &app.state::<Arc<chat::Chats>>(),
    )
    .iter()
    .filter(|id| !pty::beside(id))
    .count()
}
