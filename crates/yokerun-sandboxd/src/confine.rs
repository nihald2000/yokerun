//! Landlock filesystem confinement.
//!
//! Call `apply` once, on the main thread, before the async runtime starts: a Landlock domain is
//! inherited by threads and processes created afterwards, but not by threads that already exist.
//!
//! What this does and does not do:
//! * Commands can read the system directories below, read and write the workspace and the private
//!   tmp directory, and use a few safe device files. Everything else is denied.
//! * Landlock rules only add access, so a path inside the workspace cannot be made read-only.
//!   Files such as `.git/hooks/*` stay writable.
//! * Network access is not restricted.

use std::path::{Path, PathBuf};

/// Read-only system locations. Missing ones are skipped.
const READ_ONLY: &[&str] = &["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/proc"];
const DEVICES: &[&str] = &["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom"];

pub struct Layout<'a> {
    pub workspace: &'a Path,
    pub tmp: &'a Path,
    pub extra_read_only: &'a [PathBuf],
}

#[cfg(target_os = "linux")]
pub fn apply(layout: &Layout<'_>) -> Result<(), String> {
    use landlock::{
        Access, AccessFs, BitFlags, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreatedAttr,
        RulesetStatus, ABI,
    };

    let abi = ABI::V3;
    let all = AccessFs::from_all(abi);
    let read = AccessFs::from_read(abi);
    let device: BitFlags<AccessFs> = AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::Truncate;

    let mut ruleset = Ruleset::default()
        .handle_access(all)
        .map_err(|e| format!("cannot declare Landlock rules: {e}"))?
        .create()
        .map_err(|e| format!("cannot create Landlock ruleset: {e}"))?;

    for dir in [layout.workspace, layout.tmp] {
        let fd = PathFd::new(dir).map_err(|e| format!("cannot open {}: {e}", dir.display()))?;
        ruleset = ruleset
            .add_rule(PathBeneath::new(fd, all))
            .map_err(|e| format!("cannot allow {}: {e}", dir.display()))?;
    }
    let optional = READ_ONLY
        .iter()
        .map(PathBuf::from)
        .chain(layout.extra_read_only.iter().cloned());
    for path in optional {
        if let Ok(fd) = PathFd::new(&path) {
            ruleset = ruleset
                .add_rule(PathBeneath::new(fd, read))
                .map_err(|e| format!("cannot allow {}: {e}", path.display()))?;
        }
    }
    for path in DEVICES {
        if let Ok(fd) = PathFd::new(path) {
            ruleset = ruleset
                .add_rule(PathBeneath::new(fd, device))
                .map_err(|e| format!("cannot allow {path}: {e}"))?;
        }
    }

    // restrict_self also sets no_new_privs, so setuid binaries cannot undo the restriction.
    let status = ruleset
        .restrict_self()
        .map_err(|e| format!("cannot enforce Landlock: {e}"))?;
    match status.ruleset {
        RulesetStatus::FullyEnforced => Ok(()),
        other => Err(format!(
            "Landlock is not fully enforced ({other:?}); this kernel needs Landlock ABI v3 (Linux 6.2+) with the LSM enabled"
        )),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn apply(_layout: &Layout<'_>) -> Result<(), String> {
    Err("Landlock is only available on Linux".into())
}
