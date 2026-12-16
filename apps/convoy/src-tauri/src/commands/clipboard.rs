//! The clipboard, set for a program in a terminal (OSC 52).
//!
//! The webview lets the page write the clipboard only while it handles a click
//! or a key, and a program's request arrives later, as output. On Linux GTK
//! sets it instead, as the window that has the focus: that works on X11, on
//! Wayland, and through waypipe, where the clipboard tools a program would run
//! itself are out of reach. Elsewhere the page writes it.

/// Whether the text went onto the clipboard here; false leaves it to the page.
#[tauri::command]
pub fn clipboard_write(app: tauri::AppHandle, text: String) -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    {
        app.run_on_main_thread(move || {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_text(&text);
        })
        .map_err(|error| error.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, text);
        Ok(false)
    }
}
