//! The steps that confine the job child before `exec` (ADR-079, decisions 2,
//! 3 and 5): the job uid, `RLIMIT_NPROC`, `no_new_privs`, Landlock and the
//! seccomp filter.

use landlock::{
    ABI, Access, AccessFs, BitFlags, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset,
    RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope,
};

use super::check;
use crate::filter;
use crate::grants::{Grants, SCRATCH_DIR};

/// The minimum Landlock ABI (ADR-079, decision 8).
pub const MIN_ABI: i32 = 2;

/// The Landlock ABI of the running kernel, or 0 when the kernel has no
/// Landlock.
pub fn landlock_abi() -> i32 {
    // LANDLOCK_CREATE_RULESET_VERSION
    let version = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            1u32,
        )
    };
    version.max(0) as i32
}

/// The message of a kernel without the minimum ABI.
pub fn abi_message(abi: i32) -> String {
    let mut uname: libc::utsname = unsafe { std::mem::zeroed() };
    let release = if unsafe { libc::uname(&mut uname) } == 0 {
        unsafe { std::ffi::CStr::from_ptr(uname.release.as_ptr()) }
            .to_string_lossy()
            .into_owned()
    } else {
        "unknown".into()
    };
    format!(
        "Landlock ABI {abi} on kernel {release}; codesearch needs Landlock ABI {MIN_ABI} (Linux 5.19 or later with landlock in the LSM list)"
    )
}

/// Clears the ambient capabilities, sets the supplementary groups to
/// `groups`, then sets the uids and the gids. The job (with its scope gid)
/// and the reaper (with no group) both use it.
pub fn set_identity(
    (ruid, euid, suid): (u32, u32, u32),
    gid: u32,
    groups: &[u32],
) -> Result<(), String> {
    unsafe {
        check(
            libc::prctl(
                libc::PR_CAP_AMBIENT,
                libc::PR_CAP_AMBIENT_CLEAR_ALL,
                0,
                0,
                0,
            ) as _,
            "clear the ambient capabilities",
        )?;
        check(
            libc::setgroups(groups.len(), groups.as_ptr()) as _,
            "setgroups",
        )?;
        check(libc::setresgid(gid, gid, gid) as _, "setresgid")?;
        check(libc::setresuid(ruid, euid, suid) as _, "setresuid")?;
        let (mut r, mut e, mut s) = (0, 0, 0);
        libc::getresuid(&mut r, &mut e, &mut s);
        let (mut rg, mut eg, mut sg) = (0, 0, 0);
        libc::getresgid(&mut rg, &mut eg, &mut sg);
        if (r, e, s) != (ruid, euid, suid) || (rg, eg, sg) != (gid, gid, gid) {
            return Err("the uids or the gids did not change".into());
        }
    }
    Ok(())
}

/// Changes to the job uid. The caller is root. It drops each capability from
/// the bounding set first, so that no `exec` can get one back.
pub fn become_job_user(grants: &Grants) -> Result<(), String> {
    /// The process limit of a job uid (`RLIMIT_NPROC`). It caps the processes
    /// that a job can start, so that a fork loop cannot fill the process table.
    const JOB_PROCESS_LIMIT: libc::rlim_t = 512;
    unsafe {
        let mut cap = 0;
        while libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0) == 0 {
            cap += 1;
        }
        if cap == 0 {
            return Err("drop the bounding capabilities: no capability was dropped".into());
        }
        let limit = libc::rlimit {
            rlim_cur: JOB_PROCESS_LIMIT,
            rlim_max: JOB_PROCESS_LIMIT,
        };
        check(
            libc::setrlimit(libc::RLIMIT_NPROC, &limit) as _,
            "set RLIMIT_NPROC",
        )?;
    }
    set_identity(
        (grants.uid, grants.uid, grants.uid),
        grants.uid,
        &[grants.group],
    )?;
    check(
        unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } as _,
        "set no_new_privs",
    )?;
    Ok(())
}

/// Applies the Landlock ruleset of the grants. Each right of ABI 2 is a hard
/// requirement; the rights and scopes of a higher ABI are added when the
/// kernel has them.
pub fn apply_landlock(grants: &Grants) -> Result<(), String> {
    let all = AccessFs::from_all(ABI::V10);
    let read = AccessFs::from_read(ABI::V10);
    let special: BitFlags<AccessFs> =
        AccessFs::MakeFifo | AccessFs::MakeBlock | AccessFs::MakeChar | AccessFs::MakeSock;
    let write = all & !special;
    let error = |e: landlock::RulesetError| format!("Landlock: {e}");
    /// The system paths that each job may read and execute (ADR-079, decision 3).
    const SYSTEM_READ: &[&str] = &[
        "/usr",
        "/lib",
        "/lib64",
        "/bin",
        "/sbin",
        "/opt",
        "/etc",
        "/proc",
        "/sys",
        "/dev/zero",
        "/dev/urandom",
        "/dev/random",
    ];
    let mut rules: Vec<(&std::path::Path, BitFlags<AccessFs>)> = SYSTEM_READ
        .iter()
        .map(std::path::Path::new)
        .filter(|path| path.exists())
        .map(|path| (path, read))
        .collect();
    rules.push((
        std::path::Path::new("/dev/null"),
        AccessFs::ReadFile | AccessFs::WriteFile,
    ));
    rules.extend(grants.read.iter().map(|path| (path.as_path(), read)));
    rules.extend(grants.write.iter().map(|path| (path.as_path(), write)));
    // The scratch folder is shared by all jobs of the container, so it gets
    // only what scip-clang needs there: no folder, symlink, FIFO, socket,
    // device or link (`Refer`). Landlock needs no right for a path lookup;
    // Execute only runs a file, and scratch must not run files.
    if grants.scratch {
        rules.push((
            std::path::Path::new(SCRATCH_DIR),
            AccessFs::MakeReg
                | AccessFs::ReadFile
                | AccessFs::WriteFile
                | AccessFs::Truncate
                | AccessFs::RemoveFile,
        ));
    }
    let mut ruleset = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(ABI::V2))
        .map_err(error)?
        .set_compatibility(CompatLevel::BestEffort)
        .handle_access(all)
        .map_err(error)?
        .scope(Scope::from_all(ABI::V10))
        .map_err(error)?
        .create()
        .map_err(error)?;
    for (path, access) in rules {
        let fd = PathFd::new(path).map_err(|e| format!("open {}: {e}", path.display()))?;
        ruleset = ruleset
            .add_rule(PathBeneath::new(fd, access))
            .map_err(|e| format!("Landlock rule for {}: {e}", path.display()))?;
    }
    let status = ruleset.restrict_self().map_err(error)?;
    if status.ruleset == RulesetStatus::NotEnforced {
        return Err("Landlock is not enforced".into());
    }
    Ok(())
}

/// A scratch grant is safe only in a folder of root with mode 1777, where
/// the sticky bit keeps each entry of another uid (ADR-079, decision 6), on a
/// tmpfs of its own, whose `statfs` the memory watch counts, and only when
/// the folder is empty: the grant can read each file there. All SCIP jobs
/// share one uid, so an entry of the job uid is a leftover of an earlier job.
/// Only one SCIP job runs at a time, and only a scratch job can make an entry
/// there, so no other entry can appear while the job runs. A runtime can
/// mount /dev/shm in another way, so the wrapper checks.
pub fn check_scratch() -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let meta =
        std::fs::symlink_metadata(SCRATCH_DIR).map_err(|e| format!("lstat {SCRATCH_DIR}: {e}"))?;
    if !(meta.is_dir() && meta.uid() == 0 && meta.mode() & 0o7777 == 0o1777) {
        return Err(format!(
            "{SCRATCH_DIR} is not a folder of root with mode 1777"
        ));
    }
    check_tmpfs(SCRATCH_DIR)?;
    match super::reap::scratch_entries()?.into_iter().next() {
        Some((path, owner)) => Err(format!(
            "{SCRATCH_DIR} holds {} of uid {owner}, so a scratch job does not start",
            path.display()
        )),
        None => Ok(()),
    }
}

/// Checks that `dir` is the root or a folder of a tmpfs.
fn check_tmpfs(dir: &str) -> Result<(), String> {
    let path = std::ffi::CString::new(dir).map_err(|_| format!("{dir:?} holds a NUL byte"))?;
    let mut stats: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(path.as_ptr(), &mut stats) } != 0 {
        return Err(format!("statfs {dir}: {}", std::io::Error::last_os_error()));
    }
    // The types of `f_type` and `TMPFS_MAGIC` differ by target and C library.
    #[allow(clippy::unnecessary_cast)]
    if stats.f_type as i64 != libc::TMPFS_MAGIC as i64 {
        return Err(format!("{dir} is not a tmpfs"));
    }
    Ok(())
}

/// Loads the seccomp filter of decision 5. `no_new_privs` is already set.
pub fn load_filter() -> Result<(), String> {
    let program = filter::program(filter::Arch::NATIVE);
    let fprog = libc::sock_fprog {
        len: program.len() as u16,
        filter: program.as_ptr() as *mut libc::sock_filter,
    };
    // SECCOMP_SET_MODE_FILTER
    check(
        unsafe { libc::syscall(libc::SYS_seccomp, 1u32, 0u32, &fprog as *const _) },
        "load the seccomp filter",
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    // The memory watch counts /dev/shm with `statfs`, which is right only
    // for a tmpfs of its own. On another file system, the wrapper refuses a
    // scratch job.
    #[test]
    fn the_scratch_folder_must_be_a_tmpfs() {
        assert_eq!(super::check_tmpfs("/dev/shm"), Ok(()));
        let error = super::check_tmpfs("/proc").unwrap_err();
        assert!(error.contains("/proc is not a tmpfs"), "{error}");
    }
}
