use super::{directory_or_project, Workspace};
use chardetng::EncodingDetector;
use convoy_core::files::paths::{relative, resolve_inside, trash_target};
use convoy_core::files::Content;
use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use tauri::State;

const EDIT_LIMIT: u64 = 32 * 1024 * 1024;
const HEX_LIMIT: usize = 256 * 1024;
const ENTRY_LIMIT: usize = 5000;
const HIDDEN: [&str; 2] = [".git", ".DS_Store"];

#[derive(Serialize, Debug, PartialEq)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Opened {
    Text {
        text: String,
        hash: String,
        markdown: bool,
        encoding: String,
        bom: bool,
    },
    Image {
        mime: String,
        data: String,
    },
    Binary {
        text: String,
        size: u64,
        shown: usize,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Written {
    Saved { hash: String },
    Conflict,
}

fn fail(error: impl ToString) -> String {
    error.to_string()
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn folder(root: &Path, path: &str) -> Result<PathBuf, String> {
    if path.is_empty() {
        return std::fs::canonicalize(root).map_err(fail);
    }
    resolve_inside(root, path).map_err(fail)
}

fn entries(root: &Path, path: &str) -> Result<Vec<Entry>, String> {
    let directory = folder(root, path)?;
    let mut found = Vec::new();
    for entry in std::fs::read_dir(&directory).map_err(fail)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if HIDDEN.contains(&name.as_str()) {
            continue;
        }
        let dir = std::fs::metadata(entry.path()).is_ok_and(|kind| kind.is_dir());
        found.push(Entry {
            path: if path.is_empty() {
                name.clone()
            } else {
                format!("{path}/{name}")
            },
            name,
            dir,
        });
        if found.len() >= ENTRY_LIMIT {
            break;
        }
    }
    found.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(found)
}

fn is_markdown(path: &str) -> bool {
    Path::new(path)
        .extension()
        .map(|value| value.to_string_lossy().to_lowercase())
        .is_some_and(|extension| extension == "md" || extension == "markdown")
}

fn decode(bytes: &[u8]) -> Option<(String, &'static Encoding, bool)> {
    if let Some((encoding, skip)) = Encoding::for_bom(bytes) {
        let (text, broken) = encoding.decode_without_bom_handling(&bytes[skip..]);
        return (!broken).then(|| (text.into_owned(), encoding, true));
    }
    if bytes.contains(&0) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some((text.to_string(), UTF_8, false));
    }
    let mut detector = EncodingDetector::new();
    detector.feed(bytes, true);
    let encoding = detector.guess(None, true);
    let (text, broken) = encoding.decode_without_bom_handling(bytes);
    (!broken).then(|| (text.into_owned(), encoding, false))
}

fn encode(text: &str, label: &str, bom: bool) -> Result<Vec<u8>, String> {
    let encoding = Encoding::for_label(label.as_bytes())
        .ok_or_else(|| format!("Unknown encoding: {label}."))?;
    let mut bytes = Vec::with_capacity(text.len() + 3);
    if encoding == UTF_16LE || encoding == UTF_16BE {
        if bom {
            bytes.extend(if encoding == UTF_16LE {
                [0xff, 0xfe]
            } else {
                [0xfe, 0xff]
            });
        }
        for unit in text.encode_utf16() {
            bytes.extend(if encoding == UTF_16LE {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        return Ok(bytes);
    }
    if bom && encoding == UTF_8 {
        bytes.extend([0xef, 0xbb, 0xbf]);
    }
    let (encoded, _, unmappable) = encoding.encode(text);
    if unmappable {
        return Err(format!(
            "Some characters cannot be saved as {}.",
            encoding.name()
        ));
    }
    bytes.extend_from_slice(&encoded);
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(16) * 79);
    for (index, row) in bytes.chunks(16).enumerate() {
        let _ = write!(out, "{:08x} ", index * 16);
        for column in 0..16 {
            if column == 8 {
                out.push(' ');
            }
            match row.get(column) {
                Some(byte) => {
                    let _ = write!(out, " {byte:02x}");
                }
                None => out.push_str("   "),
            }
        }
        out.push_str("  |");
        out.extend(row.iter().map(|byte| {
            if byte.is_ascii_graphic() || *byte == b' ' {
                *byte as char
            } else {
                '.'
            }
        }));
        out.push_str("|\n");
    }
    out
}

fn open(root: &Path, path: &str) -> Result<Opened, String> {
    let resolved = resolve_inside(root, path).map_err(fail)?;
    let metadata = std::fs::metadata(&resolved).map_err(fail)?;
    if !metadata.is_file() {
        return Ok(Opened::Unavailable {
            reason: "This is not a regular file.".into(),
        });
    }
    if let Ok(Content::Image { mime, bytes }) = convoy_core::files::file_content(root, path) {
        return Ok(Opened::Image {
            mime: mime.to_string(),
            data: super::files::base64(&bytes),
        });
    }
    if metadata.len() > EDIT_LIMIT {
        return Ok(Opened::Unavailable {
            reason: "This file is larger than 32 MB.".into(),
        });
    }
    let bytes = std::fs::read(&resolved).map_err(fail)?;
    Ok(match decode(&bytes) {
        Some((text, encoding, bom)) => Opened::Text {
            hash: digest(&bytes),
            markdown: is_markdown(path),
            encoding: encoding.name().to_string(),
            bom,
            text,
        },
        None => {
            let shown = bytes.len().min(HEX_LIMIT);
            Opened::Binary {
                text: hex(&bytes[..shown]),
                size: metadata.len(),
                shown,
            }
        }
    })
}

struct Save<'a> {
    text: &'a str,
    hash: &'a str,
    encoding: &'a str,
    bom: bool,
    force: bool,
}

fn write(root: &Path, path: &str, save: Save) -> Result<Written, String> {
    let bytes = encode(save.text, save.encoding, save.bom)?;
    if bytes.len() as u64 > EDIT_LIMIT {
        return Err("That text is too large to save.".into());
    }
    let resolved = resolve_inside(root, path).map_err(fail)?;
    if !std::fs::metadata(&resolved).is_ok_and(|kind| kind.is_file()) {
        return Err("That file is no longer there.".into());
    }
    if !save.force && digest(&std::fs::read(&resolved).map_err(fail)?) != save.hash {
        return Ok(Written::Conflict);
    }
    std::fs::write(&resolved, &bytes).map_err(fail)?;
    Ok(Written::Saved {
        hash: digest(&bytes),
    })
}

fn fresh(root: &Path, path: &str, replacing: bool) -> Result<PathBuf, String> {
    relative(path).map_err(fail)?;
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == ".git")
    {
        return Err("That name cannot be used.".into());
    }
    let base = std::fs::canonicalize(root).map_err(fail)?;
    let target = parts.iter().fold(base.clone(), |at, part| at.join(part));
    if !replacing && target.symlink_metadata().is_ok() {
        return Err("Something with that name is already there.".into());
    }
    let mut above = target.parent();
    while let Some(directory) = above {
        if directory.exists() {
            let real = std::fs::canonicalize(directory).map_err(fail)?;
            if !real.starts_with(&base) || !real.is_dir() {
                return Err("That path leads outside this folder.".into());
            }
            break;
        }
        above = directory.parent();
    }
    Ok(target)
}

fn create(root: &Path, path: &str, dir: bool) -> Result<(), String> {
    let target = fresh(root, path, false)?;
    if dir {
        return std::fs::create_dir_all(&target).map_err(fail);
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(fail)?;
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map(drop)
        .map_err(fail)
}

fn existing(root: &Path, path: &str) -> Result<PathBuf, String> {
    let target = trash_target(root, path).map_err(fail)?;
    if target.symlink_metadata().is_err() {
        return Err("That file is no longer there.".into());
    }
    Ok(target)
}

fn rename(root: &Path, from: &str, to: &str) -> Result<(), String> {
    let source = existing(root, from)?;
    let recased = from != to && from.to_lowercase() == to.to_lowercase();
    let target = fresh(root, to, recased)?;
    if target.starts_with(&source) && target != source {
        return Err("A folder cannot be moved into itself.".into());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(fail)?;
    }
    std::fs::rename(&source, &target).map_err(fail)
}

#[tauri::command]
pub fn files_tree(
    id: String,
    path: String,
    workspace: State<'_, Workspace>,
) -> Result<Vec<Entry>, String> {
    entries(&directory_or_project(&workspace, &id)?, &path)
}

#[tauri::command]
pub fn files_tree_read(
    id: String,
    path: String,
    workspace: State<'_, Workspace>,
) -> Result<Opened, String> {
    open(&directory_or_project(&workspace, &id)?, &path)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn files_tree_write(
    id: String,
    path: String,
    text: String,
    hash: String,
    encoding: String,
    bom: bool,
    force: bool,
    workspace: State<'_, Workspace>,
) -> Result<Written, String> {
    write(
        &directory_or_project(&workspace, &id)?,
        &path,
        Save {
            text: &text,
            hash: &hash,
            encoding: &encoding,
            bom,
            force,
        },
    )
}

#[tauri::command]
pub fn files_tree_create(
    id: String,
    path: String,
    dir: bool,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    create(&directory_or_project(&workspace, &id)?, &path, dir)
}

#[tauri::command]
pub fn files_tree_rename(
    id: String,
    from: String,
    to: String,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    rename(&directory_or_project(&workspace, &id)?, &from, &to)
}

#[tauri::command]
pub fn files_tree_trash(
    id: String,
    path: String,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    let target = existing(&directory_or_project(&workspace, &id)?, &path)?;
    super::files::trash_file(&target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("convoy-tree-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn save<'a>(text: &'a str, hash: &'a str, force: bool) -> Save<'a> {
        Save {
            text,
            hash,
            encoding: "UTF-8",
            bom: false,
            force,
        }
    }

    #[test]
    fn a_folder_lists_its_folders_first_at_any_depth() {
        let root = scratch("list");
        std::fs::create_dir_all(root.join("a/b/c/d/e")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("Zed.txt"), "z").unwrap();
        std::fs::write(root.join(".env"), "KEY=1").unwrap();
        std::fs::write(root.join("a/b/c/d/e/deep.rs"), "fn main() {}").unwrap();

        let names = |path: &str| {
            entries(&root, path)
                .unwrap()
                .into_iter()
                .map(|entry| (entry.path, entry.dir))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(""),
            vec![
                ("a".to_string(), true),
                ("node_modules".to_string(), true),
                (".env".to_string(), false),
                ("Zed.txt".to_string(), false),
            ]
        );
        assert_eq!(names("a/b/c/d"), vec![("a/b/c/d/e".to_string(), true)]);
        assert_eq!(
            names("a/b/c/d/e"),
            vec![("a/b/c/d/e/deep.rs".to_string(), false)]
        );
        assert!(entries(&root, "../").is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_save_replaces_only_what_was_opened() {
        let root = scratch("write");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let file = root.join("src/main.py");
        std::fs::write(&file, "print(1)\n").unwrap();

        let Opened::Text { text, hash, .. } = open(&root, "src/main.py").unwrap() else {
            panic!("a text file did not open as text");
        };
        assert_eq!(text, "print(1)\n");

        let Written::Saved { hash: saved } =
            write(&root, "src/main.py", save("print(2)\n", &hash, false)).unwrap()
        else {
            panic!("an unchanged file was not saved");
        };
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "print(2)\n");

        std::fs::write(&file, "print('agent')\n").unwrap();
        assert!(matches!(
            write(&root, "src/main.py", save("print(3)\n", &saved, false)).unwrap(),
            Written::Conflict
        ));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "print('agent')\n");
        assert!(matches!(
            write(&root, "src/main.py", save("print(3)\n", &saved, true)).unwrap(),
            Written::Saved { .. }
        ));
        assert!(write(&root, "src/new.py", save("", "", true)).is_err());
        assert!(write(&root, "../outside.txt", save("", "", true)).is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_file_is_saved_in_the_encoding_it_was_read_in() {
        let root = scratch("encoding");
        let cyrillic = [
            0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x2c, 0x20, 0xec, 0xe8, 0xf0, 0x21, 0x20, 0xdd,
            0xf2, 0xee, 0x20, 0xf2, 0xe5, 0xea, 0xf1, 0xf2, 0x20, 0xed, 0xe0, 0x20, 0xf0, 0xf3,
            0xf1, 0xf1, 0xea, 0xee, 0xec, 0x20, 0xff, 0xe7, 0xfb, 0xea, 0xe5, 0x2e, 0x0a,
        ];
        std::fs::write(root.join("old.txt"), cyrillic).unwrap();
        let Opened::Text {
            text,
            hash,
            encoding,
            bom,
            ..
        } = open(&root, "old.txt").unwrap()
        else {
            panic!("a windows-1251 file did not open as text");
        };
        assert_eq!(text, "Привет, мир! Это текст на русском языке.\n");
        assert_eq!(encoding, "windows-1251");
        let edited = text.replace("мир", "дом");
        write(
            &root,
            "old.txt",
            Save {
                text: &edited,
                hash: &hash,
                encoding: &encoding,
                bom,
                force: false,
            },
        )
        .unwrap();
        let bytes = std::fs::read(root.join("old.txt")).unwrap();
        assert_eq!(bytes.len(), cyrillic.len());
        assert_eq!(&bytes[8..11], &[0xe4, 0xee, 0xec]);
        assert!(write(
            &root,
            "old.txt",
            Save {
                text: "日本",
                hash: "",
                encoding: &encoding,
                bom,
                force: true,
            },
        )
        .is_err());

        let wide: Vec<u8> = [0xff, 0xfe]
            .into_iter()
            .chain("hi\n".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        std::fs::write(root.join("wide.txt"), &wide).unwrap();
        let Opened::Text {
            text,
            hash,
            encoding,
            bom,
            ..
        } = open(&root, "wide.txt").unwrap()
        else {
            panic!("a UTF-16 file did not open as text");
        };
        assert_eq!(
            (text.as_str(), encoding.as_str(), bom),
            ("hi\n", "UTF-16LE", true)
        );
        write(
            &root,
            "wide.txt",
            Save {
                text: &text,
                hash: &hash,
                encoding: &encoding,
                bom,
                force: false,
            },
        )
        .unwrap();
        assert_eq!(std::fs::read(root.join("wide.txt")).unwrap(), wide);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_binary_file_opens_as_bytes() {
        let root = scratch("binary");
        std::fs::write(root.join("blob.bin"), [0u8, 159, 146, 150, b'o', b'k']).unwrap();
        let Opened::Binary { text, size, shown } = open(&root, "blob.bin").unwrap() else {
            panic!("a binary file did not open as bytes");
        };
        assert_eq!((size, shown), (6, 6));
        assert_eq!(
            text,
            format!("00000000  00 9f 92 96 6f 6b{}  |....ok|\n", " ".repeat(31))
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn files_and_folders_are_created_renamed_and_kept_inside() {
        let root = scratch("manage");
        let outside = scratch("manage-outside");
        std::fs::create_dir_all(root.join(".git")).unwrap();

        create(&root, "src/api/routes.py", false).unwrap();
        create(&root, "docs/guides", true).unwrap();
        assert!(root.join("src/api/routes.py").is_file());
        assert!(root.join("docs/guides").is_dir());
        assert!(create(&root, "src/api/routes.py", false).is_err());
        assert!(create(&root, "../escape.txt", false).is_err());
        assert!(create(&root, "/tmp/escape.txt", false).is_err());
        assert!(create(&root, ".git/hooks/pre-commit", false).is_err());
        assert!(create(&root, "src//x", false).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            assert!(create(&root, "link/escape.txt", false).is_err());
            assert!(rename(&root, "docs/guides", "link/guides").is_err());
        }

        std::fs::write(root.join("src/api/routes.py"), "routes").unwrap();
        rename(&root, "src/api/routes.py", "src/api/v2/urls.py").unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("src/api/v2/urls.py")).unwrap(),
            "routes"
        );
        assert!(!root.join("src/api/routes.py").exists());
        rename(&root, "src/api", "src/http").unwrap();
        assert!(root.join("src/http/v2/urls.py").is_file());
        assert!(rename(&root, "src/http", "docs").is_err());
        assert!(rename(&root, "src/http", "src/http/inner").is_err());
        assert!(rename(&root, "src/missing", "src/found").is_err());
        assert!(rename(&root, "src/http", "../http").is_err());
        assert!(existing(&root, "../outside").is_err());
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&outside).ok();
    }
}
