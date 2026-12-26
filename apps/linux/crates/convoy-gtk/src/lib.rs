//! Convoy's GTK front end.
//!
//! Exposed as a library so the window can be built and inspected by a test
//! rather than only by a person. `main.rs` is a thin wrapper around [`run`].

pub mod actions;
pub mod app;
pub mod cleanup;
pub mod dialogs;
pub mod files_ui;
pub mod monitor;
pub mod notify;
pub mod objects;
pub mod palette;
pub mod paths;
pub mod planning_ui;
pub mod power;
pub mod preview;
pub mod queue_ui;
pub mod state;
pub mod terminal;
pub mod theme;
pub mod window;

pub use app::run;
