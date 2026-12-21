//! Where Convoy keeps its state on Linux.
//!
//! The directory name and layout are shared with the Electron preview so both
//! builds read the same `workspace.json`: the port can be installed alongside
//! the old build and used on real data from day one. Renaming this directory
//! would silently strand every existing project, so it stays as it is until
//! the Electron build is retired on Linux.
//!
//! **Do not run both builds against the same file at once** — each writes the
//! whole document, so the last writer wins.

use crate::Platform;
use std::path::{Path, PathBuf};

pub const STORAGE_NAME: &str = "Convoy Desktop Preview";

/// Where per-user application data lives, by platform.
///
/// `$XDG_CONFIG_HOME` or `~/.config` on Unix; `%APPDATA%` on Windows. These
/// are exactly what Electron's `app.getPath('appData')` resolves to, which is
/// what lets the three builds share one file.
pub fn config_root() -> PathBuf {
    config_root_for(Platform::current())
}

pub fn config_root_for(platform: Platform) -> PathBuf {
    if platform.is_windows() {
        return std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .filter(|path| rooted(path, platform))
            .unwrap_or_else(|| home(platform).join("AppData").join("Roaming"));
    }
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| rooted(path, platform))
        .unwrap_or_else(|| home(platform).join(".config"))
}

/// Whether a path is rooted **for the named platform**, rather than for
/// whichever one this is running on. `Path::is_absolute` answers the host's
/// question: `C:\\Users` is not absolute on Linux and `/home/me` is not
/// absolute on Windows, so using it here would make each platform's rules
/// testable only from that platform — the thing passing a platform exists to
/// avoid.
/// Rooted on either platform. A workspace file is shared between builds, and a
/// project path written on Windows is `C:\\Users\\…`, which Linux does not call
/// absolute; judging it by the host's rules alone would make each build reject
/// the other's file outright.
pub fn rooted_anywhere(path: &Path) -> bool {
    rooted(path, Platform::Unix) || rooted(path, Platform::Windows)
}

fn rooted(path: &Path, platform: Platform) -> bool {
    let text = path.to_string_lossy();
    let bytes = text.as_bytes();
    if platform.is_windows() {
        let drive = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        // A UNC share is rooted too.
        drive || text.starts_with("\\\\")
    } else {
        text.starts_with('/')
    }
}

pub fn home(platform: Platform) -> PathBuf {
    let name = if platform.is_windows() {
        "USERPROFILE"
    } else {
        "HOME"
    };
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| PathBuf::from("/"))
}

#[derive(Debug, Clone)]
pub struct Storage {
    root: PathBuf,
}

/// The data folder's name on macOS, under Application Support, for installs
/// made from now on.
pub const MACOS_STORAGE_NAME: &str = "Convoy Desktop";

impl Default for Storage {
    fn default() -> Self {
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|path| rooted(path, Platform::current()));
        let legacy = config_root().join(STORAGE_NAME);
        let exists = legacy.join("workspace.json").exists();
        Storage::new(choose_root(
            cfg!(target_os = "macos"),
            xdg.is_some(),
            &home(Platform::current()),
            legacy,
            exists,
        ))
    }
}

/// Where the data lives. On macOS a new install uses Application Support, as
/// a Mac app should; one that already has data under `~/.config` keeps it,
/// because worktrees and sessions record absolute paths inside it and a move
/// would break them. An explicit `XDG_CONFIG_HOME` always wins, which is how a
/// test or a second copy is kept apart. Elsewhere nothing changes.
pub fn choose_root(
    macos: bool,
    xdg: bool,
    home: &Path,
    legacy: PathBuf,
    legacy_exists: bool,
) -> PathBuf {
    if macos && !xdg && !legacy_exists {
        return home
            .join("Library")
            .join("Application Support")
            .join(MACOS_STORAGE_NAME);
    }
    legacy
}

impl Storage {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Storage { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn workspace_file(&self) -> PathBuf {
        self.root.join("workspace.json")
    }

    /// Bounded plain-text excerpts of terminal output, one file per session.
    pub fn history(&self) -> PathBuf {
        self.root.join("TerminalHistory")
    }

    /// Hook settings and the state each agent reports back.
    pub fn telemetry(&self) -> PathBuf {
        self.root.join("telemetry")
    }

    /// Isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME` trees, one per profile.
    pub fn accounts(&self) -> PathBuf {
        self.root.join("accounts")
    }

    /// Worktrees Convoy created itself, and may therefore remove.
    pub fn integrations(&self) -> PathBuf {
        self.root.join("integrations.json")
    }

    /// QA verdicts the QA agents write, one file per run.
    pub fn qa(&self) -> PathBuf {
        self.root.join("qa")
    }

    /// Which workspace and project each project imports from.
    pub fn integration_links(&self) -> PathBuf {
        self.root.join("integration-links.json")
    }

    /// Scheduled automations, kept apart from the workspace file, which the
    /// macOS app rewrites without them.
    pub fn automations(&self) -> PathBuf {
        self.root.join("automations.json")
    }

    /// The skills library, kept apart from the workspace file for the same
    /// reason as the automations.
    pub fn skills(&self) -> PathBuf {
        self.root.join("skills.json")
    }

    pub fn worktrees(&self) -> PathBuf {
        self.root.join("worktrees")
    }

    /// Token counts read from the agents' transcripts, per file, so a rescan
    /// reads only what was added. Safe to delete: it is rebuilt.
    pub fn usage_cache(&self) -> PathBuf {
        self.root.join("usage-cache.json")
    }

    /// The editable price table the Usage page estimates cost from.
    pub fn usage_prices(&self) -> PathBuf {
        self.root.join("usage-prices.json")
    }

    /// Earlier conversations written out for a session to read, one
    /// `<session id>.md` each.
    pub fn knowledge(&self) -> PathBuf {
        self.root.join("knowledge")
    }

    /// Chats with ACP agents, one file per session: those agents keep their
    /// transcripts where Convoy cannot read them.
    pub fn acp_chats(&self) -> PathBuf {
        self.root.join("acp-chats")
    }

    /// The tokens ACP agents reported, a ledger per agent: they keep no
    /// transcript the Usage page could read (see `usage::ledger`).
    pub fn acp_usage(&self) -> PathBuf {
        self.root.join("acp-usage")
    }

    /// ACP agents Convoy downloads itself, the registry's last copy, and
    /// the registry's icons.
    pub fn acp_agents(&self) -> PathBuf {
        self.root.join("acp-agents")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_matches_the_electron_preview() {
        let storage = Storage::new("/home/example/.config/Convoy Desktop Preview");
        assert_eq!(
            storage.workspace_file(),
            Path::new("/home/example/.config/Convoy Desktop Preview/workspace.json")
        );
        assert!(storage.history().ends_with("TerminalHistory"));
        assert!(storage.accounts().ends_with("accounts"));
    }

    #[test]
    fn a_new_mac_install_uses_application_support_and_an_old_one_stays() {
        let home = Path::new("/Users/example");
        let legacy = PathBuf::from("/Users/example/.config/Convoy Desktop Preview");
        assert_eq!(
            choose_root(true, false, home, legacy.clone(), false),
            Path::new("/Users/example/Library/Application Support/Convoy Desktop")
        );
        assert_eq!(
            choose_root(true, false, home, legacy.clone(), true),
            legacy,
            "existing data stays"
        );
        assert_eq!(
            choose_root(true, true, home, legacy.clone(), false),
            legacy,
            "XDG wins"
        );
        assert_eq!(
            choose_root(false, false, home, legacy.clone(), false),
            legacy,
            "not a Mac"
        );
    }

    #[test]
    fn config_root_follows_the_xdg_variable_only_when_absolute() {
        let root = config_root_for(Platform::Unix);
        assert!(root.to_string_lossy().starts_with('/'), "{root:?}");
        match std::env::var_os("XDG_CONFIG_HOME") {
            Some(value) if rooted(Path::new(&value), Platform::Unix) => {
                assert_eq!(root, PathBuf::from(value))
            }
            _ => assert!(root.ends_with(".config")),
        }
    }

    /// Each platform's idea of a rooted path, judged from either of them.
    #[test]
    fn rootedness_is_decided_by_the_named_platform_not_the_host() {
        assert!(rooted(Path::new("/home/me"), Platform::Unix));
        assert!(!rooted(Path::new("home/me"), Platform::Unix));
        assert!(!rooted(Path::new("C:\\Users\\me"), Platform::Unix));

        assert!(rooted(Path::new("C:\\Users\\me"), Platform::Windows));
        assert!(rooted(Path::new("D:/Users/me"), Platform::Windows));
        assert!(rooted(Path::new("\\\\server\\share"), Platform::Windows));
        assert!(!rooted(Path::new("/home/me"), Platform::Windows));
        assert!(!rooted(Path::new("C:relative"), Platform::Windows));

        // A workspace file travels between builds; both spellings are a path.
        assert!(rooted_anywhere(Path::new("/home/me/project")));
        assert!(rooted_anywhere(Path::new("C:\\Users\\me\\project")));
        assert!(!rooted_anywhere(Path::new("project")));
    }
}
