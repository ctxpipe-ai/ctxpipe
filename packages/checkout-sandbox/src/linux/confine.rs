//! The steps that confine the job child before `exec` (ADR-079, decisions 2,
//! 3 and 5): the job uid, `RLIMIT_NPROC`, `no_new_privs`, Landlock and the
//! seccomp filter.

use landlock::{
    ABI, Access, AccessFs, BitFlags, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset,
    RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope,
};

use super::check;
use crate::filter;
use crate::grants::Grants;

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

/// Changes to the job uid. The caller is root. It drops each capability from
/// the bounding and the ambient set first, so that no `exec` can get one back.
pub fn become_job_user(grants: &Grants) -> Result<(), String> {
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
        let mut cap = 0;
        while libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0) == 0 {
            cap += 1;
        }
        if cap == 0 {
            return Err("drop the bounding capabilities: no capability was dropped".into());
        }
        let limit = libc::rlimit {
            rlim_cur: grants.nproc,
            rlim_max: grants.nproc,
        };
        check(
            libc::setrlimit(libc::RLIMIT_NPROC, &limit) as _,
            "set RLIMIT_NPROC",
        )?;
        check(libc::setgroups(0, std::ptr::null()) as _, "setgroups")?;
        check(
            libc::setresgid(grants.gid, grants.gid, grants.gid) as _,
            "setresgid",
        )?;
        check(
            libc::setresuid(grants.uid, grants.uid, grants.uid) as _,
            "setresuid",
        )?;
        if libc::getuid() != grants.uid || libc::geteuid() != grants.uid {
            return Err("the uid did not change".into());
        }
        check(
            libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) as _,
            "set no_new_privs",
        )?;
    }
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
    rules.extend(
        grants
            .sockets
            .iter()
            .map(|path| (path.as_path(), write | AccessFs::MakeSock)),
    );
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
