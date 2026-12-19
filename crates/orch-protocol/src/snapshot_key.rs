//! Logical keys, before percent encoding. Reject aliases rather than letting a
//! URL parser, reverse proxy or Windows filesystem silently pick another key.
pub const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

pub fn portable_file_segment(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with(['.', ' '])
        || part.contains(['/', '\\', ':', '?', '<', '>', '"', '|', '*'])
        || part.chars().any(char::is_control)
    {
        return false;
    }
    let stem = part.split('.').next().unwrap().trim_end();
    if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"]
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return false;
    }
    if stem.len() >= 4 {
        let (prefix, suffix) = stem.split_at(3);
        if (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
            && matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        {
            return false;
        }
    }
    true
}

fn portable_segment(part: &str) -> bool {
    const UPLOAD_PREFIX: &str = ".orch-upload-";
    portable_file_segment(part)
        && part.trim() == part
        && !part.contains(['#', '%'])
        && !part
            .get(..UPLOAD_PREFIX.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(UPLOAD_PREFIX))
}

pub fn valid_snapshot_key(key: &str) -> bool {
    key.len() <= 1024 && key.split('/').all(portable_segment)
}

pub fn latest_snapshot_key(project: &str) -> Result<String, &'static str> {
    if !portable_segment(project) || project.len() > 255 {
        return Err("invalid snapshot project id");
    }
    Ok(format!("snapshots/{project}/latest.bundle.json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_portable_project_segment() {
        assert_eq!(
            latest_snapshot_key("项目 A+1").unwrap(),
            "snapshots/项目 A+1/latest.bundle.json"
        );
        for part in [
            "",
            " ",
            "..",
            "a/../b",
            "a\\b",
            "x?",
            "y#",
            "%2e",
            "end.",
            "CON.txt",
            "lpt2",
            "COM¹.txt",
            "AUX .log",
            ".ORCH-upload-1",
            "name:",
            "x\n",
        ] {
            assert!(latest_snapshot_key(part).is_err(), "{part}");
        }
        assert!(!valid_snapshot_key("folder//file"));
    }
}
