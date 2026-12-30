use super::*;
use std::collections::BTreeSet;
use std::io::Cursor;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 256;

struct Bundle {
    writer: ZipWriter<Cursor<Vec<u8>>>,
    names: BTreeSet<String>,
    remaining: u64,
}

pub(super) fn archive(root: &Path) -> Result<Vec<u8>> {
    let mut bundle = Bundle {
        writer: ZipWriter::new(Cursor::new(Vec::new())),
        names: BTreeSet::new(),
        remaining: MAX_BYTES,
    };
    bundle.visit(root, "", 0)?;
    ensure!(bundle.remaining < MAX_BYTES, "empty output bundle");
    let bytes = bundle.writer.finish()?.into_inner();
    ensure!(bytes.len() as u64 <= MAX_BYTES, "output ZIP too large");
    Ok(bytes)
}

impl Bundle {
    fn visit(&mut self, path: &Path, prefix: &str, depth: usize) -> Result<()> {
        ensure!(depth <= 8, "output nesting limit exceeded");
        checked_directory(path)?;
        // Keep every ancestor open during traversal; Windows must not follow
        // reparse points or allow a directory to be renamed out from under us.
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x02000000 | 0x00200000).share_mode(1);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
        }
        let handle = options.open(path)?;
        let meta = handle.metadata()?;
        ensure!(
            meta.is_dir() && !paths::is_link(&meta),
            "unexpected output directory"
        );
        let mut children = Vec::new();
        for item in std::fs::read_dir(path)? {
            let name = item?
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid output name"))?;
            let relative = format!("{prefix}{name}");
            ensure!(
                self.names.len() < MAX_ENTRIES
                    && relative.len() <= 240
                    && paths::portable_segment(&name)
                    && !name.starts_with('.')
                    && self.names.insert(relative.to_lowercase()),
                "unsafe, duplicate or excessive output entries"
            );
            children.push((name, relative));
        }
        children.sort();
        for (name, relative) in children {
            let child = path.join(name);
            if metadata_without_link(&child)?
                .context("missing output entry")?
                .is_dir()
            {
                self.visit(&child, &format!("{relative}/"), depth + 1)?;
            } else {
                let (file, size) = Output::open(&child, self.remaining)?;
                self.writer.start_file(
                    relative,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
                )?;
                let copied = std::io::copy(&mut file.take(size + 1), &mut self.writer)?;
                ensure!(copied == size, "output changed during capture");
                self.remaining -= size;
            }
        }
        checked_directory(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let after = std::fs::symlink_metadata(path)?;
            ensure!(
                after.ino() == meta.ino() && after.dev() == meta.dev(),
                "output directory changed"
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::{OsRng, RngCore};
    use std::fs;

    #[test]
    fn round_trip_only_the_fresh_tree_and_reject_unsafe_entries() {
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let root = tmp.join(format!("orch-zip-{:016x}", OsRng.next_u64()));
        fs::create_dir(&root).unwrap();
        let out = root.join("orch-out");
        let dir = out.join("a中文");
        fs::create_dir_all(&dir).unwrap();
        assert!(archive(&out).is_err());
        let input = root.join("secret");
        fs::write(&input, b"outside").unwrap();
        fs::write(dir.join("demo.obj"), b"compiled").unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(archive(&out).unwrap())).unwrap();
        assert_eq!(zip.len(), 1);
        let mut data = Vec::new();
        zip.by_name("a中文/demo.obj")
            .unwrap()
            .read_to_end(&mut data)
            .unwrap();
        assert_eq!(data, b"compiled");
        fs::hard_link(&input, dir.join("alias")).unwrap();
        assert!(archive(&out).is_err());
        let hidden = root.join("hidden");
        fs::create_dir(&hidden).unwrap();
        fs::write(hidden.join(".env"), b"hidden").unwrap();
        assert!(archive(&hidden).is_err());
        let large = root.join("large");
        fs::create_dir(&large).unwrap();
        fs::File::create(large.join("oversized"))
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(archive(&large).is_err());
        assert_eq!(root.canonicalize().unwrap().parent(), Some(tmp.as_path()));
        fs::remove_dir_all(root).unwrap();
    }
}
