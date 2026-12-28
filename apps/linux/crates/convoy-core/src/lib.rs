//! Convoy core: every rule the Linux client obeys, with no toolkit dependency.
//!
//! The crate holds every rule the desktop clients share. It is
//! deliberately synchronous — the GTK front end drives long-running work with
//! `gio::spawn_blocking` rather than dragging a second async runtime into the
//! GLib main loop. External commands go through [`process::ProcessRunner`] so
//! tests can observe them without touching the machine.

pub mod accounts;
pub mod ansi;
pub mod automations;
pub mod browser;
pub mod budget;
pub mod chat;
pub mod cleanup;
pub mod docs;
pub mod error;
pub mod files;
pub mod fs;
pub mod git;
pub mod handoff;
pub mod hash;
pub mod helpers;
pub mod history;
pub mod integrations;
pub mod json;
pub mod macos_import;
pub mod mcp;
pub mod monitor;
pub mod patterns;
pub mod peers;
pub mod pipeline;
pub mod plan;
pub mod planning;
pub mod platform;
pub mod pr;
pub mod preview;
pub mod process;
pub mod project_file;
pub mod provider;
pub mod publish;
pub mod qa;
pub mod queue;
pub mod repository;
pub mod retry;
pub mod review;
pub mod roles;
pub mod secrets;
pub mod session;
pub mod shortcuts;
pub mod skills;
pub mod stage;
pub mod stage_agent;
pub mod stage_time;
pub mod storage;
pub mod task_docs;
pub mod telemetry;
pub mod time;
pub mod trust;
pub mod usage;
pub mod workspace;
pub mod worktree;

pub use error::{ConvoyError, Result};
pub use git::Git;
pub use platform::Platform;
pub use process::{Output, ProcessRunner, ProcessSpec, StdRunner};
pub use storage::Storage;
pub use workspace::model;
pub use workspace::Workspace;
