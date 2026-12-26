//! Images dropped onto a chat. The webview hands a drop over as paths, and the
//! page has no access to files, so the image is read here.

use convoy_core::chat::Image;
use std::io::Read;
use std::path::Path;

/// As the composer allows for a pasted one.
const LIMIT: u64 = 5 * 1024 * 1024;

/// The image a dropped file holds, or nothing when it is not one an agent
/// takes in a message or is too large: its path goes there instead.
#[tauri::command]
pub async fn image_read(path: String) -> Result<Option<Image>, String> {
    tauri::async_runtime::spawn_blocking(move || read(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())
}

fn read(path: &Path) -> Option<Image> {
    // Asked before opening: a pipe would be waited on for ever.
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    let file = std::fs::File::open(path).ok()?;
    file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    Some(Image {
        media_type: media_type(&bytes)?.into(),
        data: convoy_core::integrations::base64(&bytes),
    })
}

/// By content, not by name: what is no image is never handed to the page, and
/// a wrong type would be refused by the agent's provider.
fn media_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_image_an_agent_takes_is_read() {
        let folder = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = folder.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let png = b"\x89PNG\r\n\x1a\nrest";
        let image = read(&file("shot.png", png)).unwrap();
        assert_eq!(image.media_type, "image/png");
        assert_eq!(image.data, convoy_core::integrations::base64(png));
        // The content decides, not the name.
        let named = read(&file("photo.png", b"\xff\xd8\xff\xe0rest")).unwrap();
        assert_eq!(named.media_type, "image/jpeg");
        let webp = read(&file("a.webp", b"RIFF\x04\0\0\0WEBPVP8 ")).unwrap();
        assert_eq!(webp.media_type, "image/webp");

        assert!(read(&file("secret.png", b"API_KEY=1")).is_none());
        assert!(read(&file("empty.png", b"")).is_none());
        let mut large = png.to_vec();
        large.resize(LIMIT as usize + 1, 0);
        assert!(read(&file("large.png", &large)).is_none());
        assert!(read(folder.path()).is_none());
        assert!(read(&folder.path().join("missing.png")).is_none());
    }
}
