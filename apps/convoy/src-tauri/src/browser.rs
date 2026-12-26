//! The window's side of the browser beside a session (convoy_core::browser).
//! Its DevTools socket passes through here: Chrome takes no web page on it,
//! and a web view may not let its page open a local socket at all.

use crate::commands::Workspace;
use crate::remote::Remote;
use convoy_core::browser::{self, control::Control};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

/// What a window sends to the browser goes in here, by the window's label.
#[derive(Default)]
pub struct Browser(Mutex<HashMap<String, UnboundedSender<String>>>);

/// The label of the window that shows one page, before the page's id.
const WINDOW: &str = "browser-";

/// Starts the browser unless it runs and connects the window to it. Its
/// messages arrive on `messages`; an empty one says it is gone. Connecting
/// again ends the connection before. Who drives the browser and which pages
/// have windows of their own is told the same way, as messages of Convoy's.
#[tauri::command]
pub async fn browser_open(
    messages: Channel<String>,
    workspace: State<'_, Workspace>,
    browser: State<'_, Browser>,
    window: tauri::Window,
) -> Result<(), String> {
    let profile = browser::profile(workspace.storage.root());
    let starting = profile.clone();
    let socket = tauri::async_runtime::spawn_blocking(move || browser::ensure_running(&starting))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let (stream, _) = connect_async(socket)
        .await
        .map_err(|error| error.to_string())?;
    let (mut sink, mut source) = stream.split();
    let (sender, mut outbox) = unbounded_channel();
    let label = window.label().to_string();
    let mut senders = browser.0.lock().unwrap_or_else(|e| e.into_inner());
    senders.insert(label.clone(), sender);
    drop(senders);
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut look = tokio::time::interval(Duration::from_millis(200));
        let mut told = None;
        let mut shown = None;
        loop {
            let going = tokio::select! {
                _ = look.tick() => {
                    if app.get_webview_window(&label).is_none() {
                        break;
                    }
                    let control = Some(driver(&app, &profile));
                    let pages = Some(pages_in_windows(&app));
                    let mut news = Vec::new();
                    if control != told {
                        news.push(json!({"method": "Convoy.control", "params": control}));
                    }
                    if pages != shown {
                        news.push(json!({"method": "Convoy.windows", "params": pages}));
                    }
                    (told, shown) = (control, pages);
                    news.into_iter().all(|text| messages.send(text.to_string()).is_ok())
                }
                text = outbox.recv() => match text {
                    Some(text) => sink.send(Message::text(text)).await.is_ok(),
                    None => false,
                },
                message = source.next() => match message {
                    Some(Ok(Message::Text(text))) => messages.send(text.to_string()).is_ok(),
                    Some(Ok(Message::Close(_)) | Err(_)) | None => false,
                    Some(Ok(_)) => true,
                },
            };
            if !going {
                break;
            }
        }
        let _ = messages.send(String::new());
    });
    Ok(())
}

/// Who drives. An agent whose turn is over, or that asks something, is not at
/// work, whatever its last call said.
fn driver<R: Runtime>(app: &AppHandle<R>, profile: &std::path::Path) -> Control {
    match browser::control::read(profile) {
        Control::Agent { session } if app.state::<Arc<Remote>>().at_rest(&session) => Control::Free,
        control => control,
    }
}

fn pages_in_windows<R: Runtime>(app: &AppHandle<R>) -> Vec<String> {
    let mut pages: Vec<String> = app
        .webview_windows()
        .keys()
        .filter_map(|label| label.strip_prefix(WINDOW).map(Into::into))
        .collect();
    pages.sort();
    pages
}

/// Opens one page in a window of its own, or brings that window forward.
#[tauri::command(async)]
pub fn browser_window(page: String, app: AppHandle) -> Result<(), String> {
    // Chrome's ids are hexadecimal; anything else has no place in a label.
    if page.is_empty() || !page.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("There is no such page.".into());
    }
    let label = format!("{WINDOW}{page}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|error| error.to_string());
    }
    let address = tauri::WebviewUrl::App(format!("browser.html?page={page}").into());
    tauri::WebviewWindowBuilder::new(&app, label, address)
        .title("Convoy")
        .inner_size(1000.0, 760.0)
        .min_inner_size(360.0, 320.0)
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Closes the windows that show one page.
pub fn close_windows<R: Runtime>(app: &AppHandle<R>) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(WINDOW) {
            let _ = window.close();
        }
    }
}

/// One DevTools message from the window. Dropped when the browser is gone,
/// which the window hears by itself.
#[tauri::command]
pub fn browser_send(text: String, browser: State<'_, Browser>, window: tauri::Window) {
    let senders = browser.0.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sender) = senders.get(window.label()) {
        let _ = sender.send(text);
    }
}

/// The user takes the browser over from the agents, or lets them go on.
#[tauri::command]
pub fn browser_control(take: bool, workspace: State<'_, Workspace>) -> Result<(), String> {
    let profile = browser::profile(workspace.storage.root());
    let done = if take {
        browser::control::take(&profile)
    } else {
        browser::control::give_back(&profile)
    };
    done.map_err(|error| error.to_string())
}

/// Ends the browser as Convoy quits: it has no window to close it by. Asked
/// rather than killed, so it saves its sign-ins.
pub fn close<R: Runtime>(app: &AppHandle<R>) {
    let Some(workspace) = app.try_state::<Workspace>() else {
        return;
    };
    let profile = browser::profile(workspace.storage.root());
    // Nobody is left to give it back.
    let _ = browser::control::give_back(&profile);
    let Some(socket) = browser::running(&profile) else {
        return;
    };
    tauri::async_runtime::block_on(async {
        let ask = async {
            let (mut stream, _) = connect_async(socket).await.ok()?;
            let close = Message::text(r#"{"id":1,"method":"Browser.close"}"#);
            stream.send(close).await.ok()?;
            stream.next().await
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), ask).await;
    });
}
