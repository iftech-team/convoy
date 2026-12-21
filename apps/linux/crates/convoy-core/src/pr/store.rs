//! `pull-requests.json` beside the workspace: every watched request and
//! what was last seen of it. Kept apart from `workspace.json` so the other
//! clients, which do not watch, read nothing new.

use super::watch::{Owner, Watch};
use crate::Result;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Store {
    pub watches: Vec<Watch>,
}

pub fn file(folder: &Path) -> PathBuf {
    folder.join("pull-requests.json")
}

impl Store {
    /// The file's watches; a missing or damaged file is an empty store.
    pub fn load(folder: &Path) -> Store {
        std::fs::read(file(folder))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, folder: &Path) -> Result<()> {
        std::fs::create_dir_all(folder)?;
        let target = file(folder);
        let temporary = folder.join(format!("pull-requests.{}.json", uuid::Uuid::new_v4()));
        let body = serde_json::to_vec_pretty(self)
            .map_err(|error| crate::ConvoyError::message(error.to_string()))?;
        let written = (|| -> std::io::Result<()> {
            let mut handle = crate::fs::create_private(&temporary)?;
            handle.write_all(&body)?;
            drop(handle);
            std::fs::rename(&temporary, &target)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        Ok(written?)
    }

    pub fn get(&self, owner: Owner, id: &str) -> Option<&Watch> {
        self.watches
            .iter()
            .find(|watch| watch.owner == owner && watch.id == id)
    }

    pub fn get_mut(&mut self, owner: Owner, id: &str) -> Option<&mut Watch> {
        self.watches
            .iter_mut()
            .find(|watch| watch.owner == owner && watch.id == id)
    }

    /// The watch for this owner, made for `url` when there is none. A new
    /// link starts afresh: what was seen of the old request means nothing.
    pub fn ensure(&mut self, owner: Owner, id: &str, url: &str, on: bool) -> &mut Watch {
        let at = self
            .watches
            .iter()
            .position(|watch| watch.owner == owner && watch.id == id);
        match at {
            Some(index) => {
                if self.watches[index].url != url {
                    let keep = self.watches[index].on;
                    self.watches[index] = Watch::new(id, owner, url, keep);
                }
                &mut self.watches[index]
            }
            None => {
                self.watches.push(Watch::new(id, owner, url, on));
                self.watches.last_mut().expect("just pushed")
            }
        }
    }

    /// Drops watches whose task or session is gone.
    pub fn retain(&mut self, alive: impl Fn(Owner, &str) -> bool) {
        self.watches.retain(|watch| alive(watch.owner, &watch.id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_watches_and_starts_afresh_for_a_new_link() {
        let folder = tempfile::tempdir().unwrap();
        let mut store = Store::load(folder.path());
        store
            .ensure(Owner::Task, "t1", "https://github.com/o/r/pull/1", true)
            .failures = 3;
        store.save(folder.path()).unwrap();
        let mut again = Store::load(folder.path());
        assert_eq!(again.get(Owner::Task, "t1").unwrap().failures, 3);
        assert!(again.get(Owner::Session, "t1").is_none());
        let renewed = again.ensure(Owner::Task, "t1", "https://github.com/o/r/pull/2", false);
        assert_eq!(renewed.failures, 0);
        assert!(renewed.on, "the switch is the person's and stays");
        again.retain(|_, id| id != "t1");
        assert!(again.watches.is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(file(folder.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
