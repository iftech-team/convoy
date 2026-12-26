//! The browser inside Convoy: a Chrome without a window, shown in the panel
//! beside a session and driven by the user there and by the agents. It has one
//! profile, apart from the user's own, so a site is signed in to once.
//!
//! A session gets it as the MCP server `convoy-browser`, which is this binary
//! run as `--browser <profile> <session>`. That starts `chrome-devtools-mcp` and passes
//! everything through, but for who may drive ([`control`]); Chrome itself starts only when an agent first uses a
//! tool, or when the panel opens. Chrome picks a free port and writes it into
//! its profile, where `chrome-devtools-mcp` reads it.
//!
//! While that Chrome runs, any program of this user can drive it through that
//! port. It is why the profile is never the user's own.

pub mod control;

use crate::provider::mcp::LocalServer;
use crate::{ensure, Result};
use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Pinned: `npx` would otherwise run whatever was published last.
const SERVER: &str = "chrome-devtools-mcp@1.17.0";
/// Put into that version as Node loads it.
const FIXES: &str = include_str!("browser/server-fixes.mjs");
/// The tools a session may use on this computer's sites without being asked
/// (`allow_site` is not one). One missing here is asked about.
/// test/browser-agent.mjs compares the list with the server's.
const TOOLS: &[&str] = &[
    "browser_control",
    "click",
    "close_page",
    "drag",
    "emulate",
    "evaluate_script",
    "fill",
    "fill_form",
    "get_console_message",
    "get_css_styles",
    "get_devtools_comments",
    "get_network_request",
    "handle_dialog",
    "hover",
    "lighthouse_audit",
    "list_console_messages",
    "list_network_requests",
    "list_pages",
    "navigate_page",
    "new_page",
    "open_devtools",
    "performance_analyze_custom_track",
    "performance_analyze_insight",
    "performance_start_trace",
    "performance_stop_trace",
    "press_key",
    "resize_page",
    "resolve_devtools_comment",
    "reveal_in_devtools",
    "screencast_start",
    "screencast_stop",
    "select_page",
    "set_logpoints",
    "take_heapsnapshot",
    "take_screenshot",
    "take_snapshot",
    "type_text",
    "upload_file",
    "wait_for",
];
/// The last argument of a server that keeps to this computer's sites.
const LOCAL: &str = "local";
const START_LIMIT: Duration = Duration::from_secs(20);
const TOO_SLOW: &str = "The browser did not start in time. Try again.";
const NOT_FOUND: &str = "Google Chrome was not found. Install it, then try again.";

/// The profile, in Convoy's data folder. Chrome creates it, for this user only.
pub fn profile(root: &Path) -> PathBuf {
    root.join("browser")
}

/// The MCP server `session` is given. `executable` is this binary. With
/// `local` its agent does not ask about the tools, and the server refuses any
/// site not of this computer until the agent has asked for that one.
pub fn server(executable: &Path, root: &Path, session: &str, local: bool) -> LocalServer {
    LocalServer {
        name: "convoy-browser".into(),
        command: executable.to_string_lossy().into_owned(),
        args: vec![
            "--browser".into(),
            profile(root).to_string_lossy().into_owned(),
            session.into(),
        ]
        .into_iter()
        .chain(local.then(|| LOCAL.into()))
        .collect(),
        allowed: if local { TOOLS } else { &[] },
    }
}

/// Chrome, else Chromium or Edge, where each platform installs them.
fn find() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        ["Google Chrome", "Chromium", "Microsoft Edge"]
            .iter()
            .flat_map(|name| {
                let inside = format!("Applications/{name}.app/Contents/MacOS/{name}");
                [
                    Some(Path::new("/").join(&inside)),
                    home.as_ref().map(|home| home.join(&inside)),
                ]
            })
            .flatten()
            .collect()
    } else if cfg!(windows) {
        [
            "Google/Chrome/Application/chrome.exe",
            "Microsoft/Edge/Application/msedge.exe",
        ]
        .iter()
        .flat_map(|inside| {
            ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
                .iter()
                .filter_map(std::env::var_os)
                .map(move |folder| Path::new(&folder).join(inside))
        })
        .collect()
    } else {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let folders: Vec<PathBuf> = std::env::split_paths(&path).collect();
        [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
        ]
        .iter()
        .flat_map(|name| folders.iter().map(move |folder| folder.join(name)))
        .collect()
    };
    candidates.into_iter().find(|path| path.is_file())
}

fn start(profile: &Path) -> Result<()> {
    let chrome = find();
    ensure!(chrome.is_some(), "{NOT_FOUND}");
    let mut command = Command::new(chrome.unwrap_or_default());
    command
        .args(["--headless=new", "--remote-debugging-port=0"])
        .arg(format!("--user-data-dir={}", profile.to_string_lossy()))
        .args(["--no-first-run", "--no-default-browser-check"])
        // The size an agent's page has while the panel does not show it, and
        // frames sharp on a dense screen. Nobody asks for this width, so the
        // panel can tell a page no agent gave a size.
        .args(["--window-size=1283,900", "--force-device-scale-factor=2"])
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Stopping the agent that started it signals the agent's process group,
    // and other sessions may be using this Chrome.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        command.creation_flags(0x0000_0008 | 0x0000_0200);
    }
    command.spawn()?;
    Ok(())
}

/// The port and the browser's address in Chrome's `DevToolsActivePort`.
fn endpoint(text: &str) -> Option<(u16, &str)> {
    let mut lines = text.lines().map(str::trim);
    let port = lines.next()?.parse().ok().filter(|port| *port != 0)?;
    let path = lines.next().filter(|path| path.starts_with('/'))?;
    Some((port, path))
}

/// The socket the profile's Chrome is driven through, when it runs. The file
/// outlives a crash and its port may since belong to another program, so the
/// answer has to name the same browser.
pub fn running(profile: &Path) -> Option<String> {
    let text = std::fs::read_to_string(profile.join("DevToolsActivePort")).ok()?;
    let (port, path) = endpoint(&text)?;
    let limit = Duration::from_secs(1);
    let mut stream =
        TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), limit).ok()?;
    stream.set_read_timeout(Some(limit)).ok()?;
    let request = format!(
        "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut answer = Vec::new();
    let mut chunk = [0u8; 4096];
    while answer.len() < 64 * 1024 {
        let count = stream.read(&mut chunk).ok().filter(|count| *count > 0)?;
        answer.extend_from_slice(&chunk[..count]);
        if String::from_utf8_lossy(&answer).contains(path) {
            return Some(format!("ws://127.0.0.1:{port}{path}"));
        }
    }
    None
}

/// Starts Chrome unless it runs, waits until it can be driven, and answers
/// its socket.
pub fn ensure_running(profile: &Path) -> Result<String> {
    if let Some(socket) = running(profile) {
        return Ok(socket);
    }
    start(profile)?;
    let started = Instant::now();
    loop {
        if let Some(socket) = running(profile) {
            return Ok(socket);
        }
        ensure!(started.elapsed() < START_LIMIT, "{TOO_SLOW}");
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Passes the client's messages on. `gate` sees each tool call first and may
/// answer it here, or refuse it with the reason.
fn pump(
    input: impl BufRead,
    mut server: impl Write,
    mut client: impl Write,
    mut gate: impl FnMut(&Value) -> Result<Option<String>>,
) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        let call = serde_json::from_str::<Value>(&line)
            .ok()
            .filter(|message| message["method"] == "tools/call");
        let answer = match &call {
            Some(call) => gate(&call["params"]).transpose(),
            None => None,
        };
        if let (Some(call), Some(answer)) = (call, answer) {
            let failed = answer.is_err();
            let text = answer.unwrap_or_else(|error| error.to_string());
            let text = json!({"type": "text", "text": text});
            let result = json!({"content": [text], "isError": failed});
            // One write: the server's messages go to the same stream.
            let reply = json!({"jsonrpc": "2.0", "id": call["id"], "result": result});
            client.write_all(format!("{reply}\n").as_bytes())?;
            client.flush()?;
            continue;
        }
        server.write_all(format!("{line}\n").as_bytes())?;
        server.flush()?;
    }
    Ok(())
}

/// The server's list of tools with Convoy's own added; any other line as it is.
fn with_control(line: String) -> String {
    if !line.contains("\"tools\"") {
        return line;
    }
    let mut message: Value = serde_json::from_str(&line).unwrap_or_default();
    match message.pointer_mut("/result/tools") {
        Some(Value::Array(tools)) => {
            tools.push(control::tool());
            message.to_string()
        }
        _ => line,
    }
}

/// `NODE_OPTIONS` that load [`FIXES`] first, after the user's own. A `data:`
/// address needs no file, and escaped whole, no quoting.
fn node_options(own: &str) -> String {
    let mut options = format!("{own} --import=data:text/javascript,");
    for byte in FIXES.bytes() {
        if byte.is_ascii_alphanumeric() {
            options.push(byte.into());
        } else {
            options.push_str(&format!("%{byte:02X}"));
        }
    }
    options.trim_start().to_string()
}

/// `--browser <profile> <session> [local]`: the MCP server a session's agent
/// starts.
pub fn run_stdio(profile: &Path, session: &str, rest: &[String]) -> i32 {
    let mut command = Command::new(if cfg!(windows) { "npx.cmd" } else { "npx" });
    command
        .args(["-y", SERVER, "--auto-connect", "--user-data-dir"])
        .arg(profile)
        // Both send data to Google unless told not to.
        .args(["--no-usage-statistics", "--no-performance-crux"])
        .env("CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS", "1")
        .env(
            "NODE_OPTIONS",
            node_options(&std::env::var("NODE_OPTIONS").unwrap_or_default()),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    if rest.iter().any(|argument| argument == LOCAL) {
        command.env("CONVOY_LOCAL_SITES", "1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!("The browser needs Node.js 22.15 or newer (npx): {error}");
            return 1;
        }
    };
    let state = Arc::new(Mutex::new(Driving::default()));
    if let Some(server) = child.stdin.take() {
        let (profile, session) = (profile.to_path_buf(), session.to_string());
        let state = state.clone();
        // Its end closes the server's input, which ends the server.
        std::thread::spawn(move || {
            let _ = pump(
                std::io::stdin().lock(),
                server,
                std::io::stdout(),
                |params| {
                    if params["name"] == control::TOOL {
                        let mut sharing = lock(&state).sharing;
                        let input = &params["arguments"];
                        let answer = control::act(&profile, &session, input, &mut sharing);
                        lock(&state).sharing = sharing;
                        return answer.map(Some);
                    }
                    control::allowed(&profile, &session)?;
                    ensure_running(&profile)?;
                    let mut state = lock(&state);
                    state.calling = true;
                    if !state.sharing {
                        control::work(&profile, &session, control::CALLING);
                    }
                    Ok(None)
                },
            );
        });
    }
    let (done, ended) = std::sync::mpsc::channel::<()>();
    if let Some(messages) = child.stdout.take() {
        let (profile, session) = (profile.to_path_buf(), session.to_string());
        std::thread::spawn(move || {
            let _done = done;
            for line in std::io::BufReader::new(messages).lines() {
                let Ok(line) = line else { break };
                let mut state = lock(&state);
                if std::mem::take(&mut state.calling) && !state.sharing {
                    control::work(&profile, &session, control::THINKING);
                }
                drop(state);
                let line = with_control(line);
                if std::io::stdout()
                    .write_all(format!("{line}\n").as_bytes())
                    .is_err()
                {
                    break;
                }
            }
        });
    }
    let code = child.wait().ok().and_then(|status| status.code());
    // Its last messages; a process it left behind may keep the pipe open.
    let _ = ended.recv_timeout(Duration::from_secs(1));
    control::rest(profile, session);
    code.unwrap_or(1)
}

/// What this session's agent is doing with the browser.
#[derive(Default)]
struct Driving {
    /// A call is under way.
    calling: bool,
    /// The agent lets the user click and type while it works.
    sharing: bool,
}

fn lock(state: &Mutex<Driving>) -> std::sync::MutexGuard<'_, Driving> {
    state.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ConvoyError;

    #[test]
    fn the_port_file_is_read_only_when_whole() {
        assert_eq!(
            endpoint("59936\n/devtools/browser/ac02"),
            Some((59936, "/devtools/browser/ac02"))
        );
        for broken in [
            "",
            "59936",
            "0\n/devtools",
            "x\n/devtools",
            "70000\n/a",
            "1\nno",
        ] {
            assert_eq!(endpoint(broken), None, "{broken:?}");
        }
    }

    #[test]
    fn the_fixes_fit_into_an_environment_variable() {
        let options = node_options("--no-warnings");
        assert!(options.starts_with("--no-warnings --import=data:text/javascript,"));
        assert_eq!(options.split(' ').count(), 2);
        assert!(!node_options("").starts_with(' '));
        // Windows takes 32,767 characters.
        assert!(options.len() < 30_000, "{}", options.len());
    }

    #[test]
    fn a_port_that_is_now_another_programs_is_not_chrome() {
        let folder = tempfile::tempdir().unwrap();
        assert_eq!(running(folder.path()), None, "no file");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            folder.path().join("DevToolsActivePort"),
            format!("{port}\n/devtools/browser/mine"),
        )
        .unwrap();
        let answers = std::thread::spawn(move || {
            for id in ["other", "mine"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 512];
                let _ = stream.read(&mut request);
                let url = format!("ws://127.0.0.1:{port}/devtools/browser/{id}");
                write!(stream, "HTTP/1.1 200 OK\r\n\r\n{url}").unwrap();
            }
        });
        assert_eq!(running(folder.path()), None, "another browser");
        let socket = format!("ws://127.0.0.1:{port}/devtools/browser/mine");
        assert_eq!(running(folder.path()), Some(socket));
        answers.join().unwrap();
    }

    #[test]
    fn chrome_is_only_needed_for_a_tool_call() {
        let list = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
        let call = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{}}"#;
        let input = format!("{list}\n{call}\n");
        let (mut server, mut client) = (Vec::new(), Vec::new());
        pump(input.as_bytes(), &mut server, &mut client, |_| {
            Err(ConvoyError::message(NOT_FOUND))
        })
        .unwrap();
        assert_eq!(String::from_utf8(server).unwrap(), format!("{list}\n"));
        let reply: Value = serde_json::from_slice(&client).unwrap();
        assert_eq!(reply["id"], 2);
        assert_eq!(reply["result"]["isError"], true);
        assert_eq!(reply["result"]["content"][0]["text"], NOT_FOUND);

        let (mut server, mut client) = (Vec::new(), Vec::new());
        pump(input.as_bytes(), &mut server, &mut client, |_| Ok(None)).unwrap();
        assert_eq!(String::from_utf8(server).unwrap(), input);
        assert!(client.is_empty());

        let (mut server, mut client) = (Vec::new(), Vec::new());
        pump(input.as_bytes(), &mut server, &mut client, |_| {
            Ok(Some("Done".into()))
        })
        .unwrap();
        let reply: Value = serde_json::from_slice(&client).unwrap();
        assert_eq!(reply["result"]["isError"], false);
    }

    #[test]
    fn the_control_tool_joins_the_servers_own() {
        let list = r#"{"id":1,"result":{"tools":[{"name":"click"}]}}"#;
        let listed: Value = serde_json::from_str(&with_control(list.into())).unwrap();
        assert_eq!(listed["result"]["tools"][0]["name"], "click");
        assert_eq!(listed["result"]["tools"][1]["name"], control::TOOL);
        for other in [
            r#"{"id":2,"result":{"content":[{"text":"\"tools\""}]}}"#,
            "\"tools\" not json",
        ] {
            assert_eq!(with_control(other.into()), other);
        }
    }
}
