use super::Transformer;
use rayon::prelude::*;
use std::path::{Path, PathBuf};

pub(crate) const PRELOAD_LIMIT: usize = 512;
const MAX_FILE: u64 = 256 * 1024;
const MAX_BYTES: usize = 8 * 1024 * 1024;

// Only paths are persisted here. Source and code come from a fresh read and
// a matching native cache entry, and are checked again at require time.
pub(crate) type Preload = Vec<(PathBuf, String, String)>;

fn key(entry: &Path) -> Vec<u8> {
    [
        b"\0deps-v1:".as_slice(),
        entry.as_os_str().as_encoded_bytes(),
    ]
    .concat()
}

impl Transformer {
    pub(crate) fn remember(&self, entry: &Path, paths: &[PathBuf]) {
        let Some(cache) = &self.cache else { return };
        if let Ok(bytes) = serde_json::to_vec(&paths[..paths.len().min(PRELOAD_LIMIT)]) {
            let _ = cache.db.insert(key(entry), bytes);
        }
    }

    pub(crate) fn preload(&self, entry: &Path, root: &Path) -> Preload {
        let Some(cache) = &self.cache else {
            return Vec::new();
        };
        let Some(paths) = cache
            .db
            .get(key(entry))
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_slice::<Vec<PathBuf>>(&v).ok())
        else {
            return Vec::new();
        };
        let Ok(root) = root.canonicalize() else {
            return Vec::new();
        };
        let load = |path: &PathBuf| {
            if !path.canonicalize().ok()?.starts_with(&root) {
                return None;
            }
            let meta = path.metadata().ok()?;
            if !meta.is_file() || meta.len() > MAX_FILE {
                return None;
            }
            let (contents, result) = self.load(path).ok()?;
            // These modules must revalidate their type declarations at require time.
            if !result.metadata_inputs.is_empty() {
                return None;
            }
            Some((path.clone(), contents, result.code?))
        };
        let mut output = Vec::new();
        let mut budget = MAX_BYTES;
        for batch in paths[..paths.len().min(PRELOAD_LIMIT)].chunks(32) {
            let ready: Vec<_> = batch.par_iter().filter_map(load).collect();
            for item in ready {
                let bytes = item.0.as_os_str().len() + item.1.len() + item.2.len();
                if bytes > budget {
                    return output;
                }
                budget -= bytes;
                output.push(item);
            }
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn hints_survive_restart_and_only_return_current_local_cached_code() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir(&root).unwrap();
        let entry = root.join("entry.test.ts");
        let cache = tmp.path().join("cache");
        let a = root.join("a.ts");
        let b = root.join("b.ts");
        let outside = tmp.path().join("external.ts");
        let old = "export const n: number = 1;";
        {
            let t = Transformer::new(&cache).unwrap();
            for path in [&a, &b, &outside] {
                fs::write(path, old).unwrap();
                t.transform(path).unwrap();
            }
            t.remember(
                &entry,
                &[a.clone(), b.clone(), outside, root.join("missing.ts")],
            );
        }
        fs::write(&b, old.replace('1', "2")).unwrap();
        let t = Transformer::new(&cache).unwrap();
        let prepared = t.preload(&entry, &root);
        assert_eq!(prepared.len(), 1);
        assert_eq!(prepared[0].0, a);
        assert_eq!(prepared[0].1, old);
        assert_eq!(prepared[0].2, t.transform(&a).unwrap().code.unwrap());
        fs::remove_file(a).unwrap();
        assert!(t.preload(&entry, &root).is_empty());
        t.cache
            .as_ref()
            .unwrap()
            .db
            .insert(key(&entry), b"bad".as_slice())
            .unwrap();
        assert!(t.preload(&entry, &root).is_empty());
    }
}
