use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

// The usage toolbar asks for a fresh report every minute while the session
// logs it reads only grow at their tail and add up to gigabytes. Each file is
// therefore parsed once and read again only when its size or mtime changes.

struct Entry<T> {
    len: u64,
    modified: SystemTime,
    value: T,
}

pub(super) struct FileCache<T> {
    entries: HashMap<PathBuf, Entry<T>>,
}

impl<T> Default for FileCache<T> {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }
}

impl<T> FileCache<T> {
    /// Parses the files that are new or changed, keeps the rest and forgets
    /// the ones no longer listed. `usable` can reject a cached value that does
    /// not cover what this call needs. Unreadable files are left out.
    pub(super) fn sync(
        &mut self,
        files: &[PathBuf],
        usable: impl Fn(&T) -> bool,
        parse: impl Fn(&Path) -> T,
    ) {
        let mut kept = HashMap::with_capacity(files.len());
        for path in files {
            // Read before parsing: a file that grows meanwhile is seen as
            // changed on the next call instead of being trusted as current.
            let Ok(meta) = std::fs::metadata(path) else {
                continue;
            };
            let len = meta.len();
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let entry = match self.entries.remove(path) {
                Some(entry)
                    if entry.len == len && entry.modified == modified && usable(&entry.value) =>
                {
                    entry
                }
                _ => Entry {
                    len,
                    modified,
                    value: parse(path),
                },
            };
            kept.insert(path.clone(), entry);
        }
        self.entries = kept;
    }

    /// The parsed value and mtime of each listed file, in the order given.
    pub(super) fn values<'a>(
        &'a self,
        files: &'a [PathBuf],
    ) -> impl Iterator<Item = (&'a T, SystemTime)> + 'a {
        files
            .iter()
            .filter_map(|path| self.entries.get(path))
            .map(|entry| (&entry.value, entry.modified))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::io::Write;

    fn append(path: &Path, text: &str) {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap_or_default()
    }

    #[test]
    fn parses_a_file_once_until_it_changes() {
        let temp = tempfile::tempdir().unwrap();
        let (a, b) = (temp.path().join("a"), temp.path().join("b"));
        append(&a, "one");
        append(&b, "two");
        let files = vec![a.clone(), b.clone()];
        let parsed = Cell::new(0);
        let parse = |path: &Path| {
            parsed.set(parsed.get() + 1);
            read(path)
        };
        let mut cache = FileCache::default();

        cache.sync(&files, |_| true, parse);
        cache.sync(&files, |_| true, parse);
        assert_eq!(parsed.get(), 2);

        append(&b, " more");
        cache.sync(&files, |_| true, parse);
        assert_eq!(parsed.get(), 3);
        let values: Vec<&String> = cache.values(&files).map(|(value, _)| value).collect();
        assert_eq!(values, ["one", "two more"]);
    }

    #[test]
    fn reparses_values_the_caller_cannot_use_and_forgets_missing_files() {
        let temp = tempfile::tempdir().unwrap();
        let (a, b) = (temp.path().join("a"), temp.path().join("b"));
        append(&a, "one");
        append(&b, "two");
        let parsed = Cell::new(0);
        let parse = |path: &Path| {
            parsed.set(parsed.get() + 1);
            read(path)
        };
        let mut cache = FileCache::default();
        cache.sync(&[a.clone(), b.clone()], |_| true, parse);

        cache.sync(&[a.clone(), b.clone()], |value| value != "one", parse);
        assert_eq!(parsed.get(), 3);

        std::fs::remove_file(&b).unwrap();
        let files = vec![a.clone(), b.clone()];
        cache.sync(&files, |_| true, parse);
        assert_eq!(parsed.get(), 3);
        assert_eq!(cache.values(&files).count(), 1);
        assert_eq!(cache.entries.len(), 1);
    }
}
