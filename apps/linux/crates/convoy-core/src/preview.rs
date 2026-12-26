//! Running the app a session works on, to look at it: each folder gets a
//! port of its own (`CONVOY_PORT`, and `PORT` for tools that read that), so
//! two worktrees of one project can run side by side. The run command is
//! `run` in the repository's `convoy.json`.
//!
//! The app may print another address than the port it was given — a
//! framework that ignores the variable, or picks the next port when one is
//! taken — so the address it prints wins.

use std::collections::VecDeque;
use std::path::Path;

/// The range ports are taken from.
pub const FIRST_PORT: u16 = 41_000;
pub const PORTS: u16 = 1_000;
/// Lines of the app's output kept.
pub const LOG_LINES: usize = 400;

/// The port this folder starts from: the same each time, so a bookmark or
/// an OAuth callback keeps working.
pub fn home_port(folder: &Path) -> u16 {
    // FNV-1a: stable across runs and builds, unlike the std hasher.
    let mut hash: u32 = 0x811c_9dc5;
    for byte in folder.to_string_lossy().bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    FIRST_PORT + (hash % u32::from(PORTS)) as u16
}

/// The folder's port, or the next one free after it.
pub fn port_for(folder: &Path, taken: &[u16]) -> u16 {
    let home = home_port(folder);
    (0..PORTS)
        .map(|step| FIRST_PORT + (home - FIRST_PORT + step) % PORTS)
        .find(|port| !taken.contains(port) && free(*port))
        .unwrap_or(home)
}

fn free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// The first local address the app printed, as a browser opens it.
pub fn printed_url(lines: &VecDeque<String>) -> Option<String> {
    for line in lines {
        let line = crate::ansi::strip(line);
        for start in [
            "http://localhost:",
            "http://127.0.0.1:",
            "http://0.0.0.0:",
            "http://[::1]:",
        ] {
            if let Some(at) = line.find(start) {
                let rest = &line[at..];
                let end = rest
                    .find(|c: char| {
                        c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ']' | ',' | '>')
                    })
                    .unwrap_or(rest.len());
                let url = rest[..end].trim_end_matches(['.', ';']);
                // 0.0.0.0 is where it listens, not an address to open.
                return Some(url.replacen("0.0.0.0", "localhost", 1));
            }
        }
    }
    None
}

/// Whether something listens at a local address. Some servers listen on IPv4
/// alone and some on IPv6 alone.
pub fn answers(url: &str) -> bool {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
    let port = url
        .split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
        .and_then(|host| host.rsplit_once(':'))
        .and_then(|(_, port)| port.parse().ok());
    let Some(port) = port else { return false };
    [
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
    ]
    .iter()
    .any(|at| TcpStream::connect_timeout(at, std::time::Duration::from_millis(150)).is_ok())
}

/// The output kept: the newest lines, ANSI colours stripped.
#[derive(Debug, Default, Clone)]
pub struct Log {
    pub lines: VecDeque<String>,
}

impl Log {
    pub fn push(&mut self, line: &str) {
        if self.lines.len() == LOG_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(crate::ansi::strip(line).into_owned());
    }

    pub fn tail(&self, count: usize) -> String {
        let skip = self.lines.len().saturating_sub(count);
        self.lines
            .iter()
            .skip(skip)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn an_app_answers_once_it_listens() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(answers(&format!("http://localhost:{port}/tasks?a=1")));
        assert!(answers(&format!("http://127.0.0.1:{port}")));
        drop(listener);
        assert!(!answers(&format!("http://localhost:{port}/")));
        assert!(!answers("http://localhost/"));
    }

    #[test]
    fn a_folder_keeps_its_port_and_two_folders_differ() {
        let a = PathBuf::from("/work/convoy-worktrees/app-login");
        let b = PathBuf::from("/work/convoy-worktrees/app-billing");
        assert_eq!(home_port(&a), home_port(&a));
        assert_ne!(home_port(&a), home_port(&b));
        assert!((FIRST_PORT..FIRST_PORT + PORTS).contains(&home_port(&a)));
        let port = port_for(&a, &[]);
        assert_ne!(port_for(&a, &[port]), port);
    }

    #[test]
    fn reads_the_address_the_app_printed() {
        let mut log = Log::default();
        log.push("> vite");
        log.push("\u{1b}[32m  ➜  Local:   http://localhost:5174/\u{1b}[0m");
        assert_eq!(
            printed_url(&log.lines).as_deref(),
            Some("http://localhost:5174/")
        );
        let mut other = Log::default();
        other.push("Server running on [http://0.0.0.0:8000].");
        assert_eq!(
            printed_url(&other.lines).as_deref(),
            Some("http://localhost:8000")
        );
        assert_eq!(printed_url(&Log::default().lines), None);
    }

    #[test]
    fn keeps_the_newest_lines() {
        let mut log = Log::default();
        for n in 0..LOG_LINES + 5 {
            log.push(&format!("line {n}"));
        }
        assert_eq!(log.lines.len(), LOG_LINES);
        assert_eq!(
            log.tail(2),
            format!("line {}\nline {}", LOG_LINES + 3, LOG_LINES + 4)
        );
    }
}
