//! The reaper (ADR-079, decision 2): it ends each process of a job uid.
//!
//! It runs in its own process with the reaper uid of the job uid as its real
//! and saved uid, and the job uid as its effective uid. The kernel lets a
//! signal through when the real or effective uid of the sender is the real or
//! saved uid of the target. Thus the reaper reaches only the processes of the
//! job uid, and a job process cannot signal the reaper.

use std::time::{Duration, Instant};

use std::os::unix::fs::MetadataExt;

use super::{check, confine, proc_status_field};
use crate::grants::{SCRATCH_DIR, is_job_id, reaper_uid};
use crate::{EXIT_REAPER_TIMEOUT, EXIT_UNAVAILABLE};

pub fn main(uid: &str) -> i32 {
    let Ok(uid) = uid.parse::<u32>() else {
        eprintln!("checkout-sandbox reap: {uid:?} is not a uid");
        return 2;
    };
    match reap(uid, super::run::REAP_LIMIT) {
        Ok(()) => 0,
        Err(Failure::Left(e)) => {
            eprintln!("checkout sandbox reaper: {e}");
            EXIT_REAPER_TIMEOUT
        }
        Err(Failure::Setup(e)) => super::unavailable(e),
    }
}

/// `reap-all`: the first step of the recovery at a start (ADR-079, decision
/// 2). A crash of codesearch frees the volume lock, but processes of a job
/// uid can still run. So before the recovery walks any file, this ends the
/// processes of each job uid that has one, removes the entries of each job
/// uid in the scratch folder, and then checks that no process and no scratch
/// entry of the job uid range is left. Only then it removes each folder that
/// a crashed self-test left in /tmp. An entry of another owner in the
/// scratch folder stays, and it stops each scratch job (`check_scratch`): a
/// `scratch blocked:` line on stderr names each one, and codesearch logs it.
pub fn main_all() -> i32 {
    let code = end_job_processes();
    if code != 0 {
        return code;
    }
    // `end_job_processes` listed the folder just now, so a list error here
    // is rare; it gives no line, as no entry is known.
    if let Ok(entries) = scratch_entries() {
        for (path, owner) in entries {
            eprintln!(
                "scratch blocked: {SCRATCH_DIR} holds {} of uid {owner}, so no scratch job starts until it is removed",
                path.display()
            );
        }
    }
    match super::self_test::remove_leftovers() {
        Ok(()) => 0,
        Err(e) => super::unavailable(e),
    }
}

/// Ends the processes of each job uid and removes its scratch entries, and
/// checks that none is left.
fn end_job_processes() -> i32 {
    // A job can fork while its uid is reaped, but only as its own uid: a few
    // rounds end each uid that a scan found. The last round only checks.
    for round in 0..4 {
        let mut uids = match job_uids_with_processes() {
            Ok(uids) => uids,
            Err(e) => return super::unavailable(e),
        };
        match scratch_owners() {
            Ok(owners) => uids.extend(owners),
            Err(e) => {
                eprintln!("checkout sandbox reaper: {e}");
                return EXIT_REAPER_TIMEOUT;
            }
        }
        if uids.is_empty() {
            return 0;
        }
        if round == 3 {
            eprintln!(
                "checkout sandbox reaper: processes or scratch entries of the job uids {uids:?} are left"
            );
            return EXIT_REAPER_TIMEOUT;
        }
        for uid in uids {
            match reap(uid, super::run::REAP_LIMIT) {
                Ok(()) => {}
                Err(Failure::Left(e)) => {
                    eprintln!("checkout sandbox reaper: {e}");
                    return EXIT_REAPER_TIMEOUT;
                }
                Err(Failure::Setup(e)) => return super::unavailable(e),
            }
        }
    }
    EXIT_REAPER_TIMEOUT
}

/// The job uids (100000 to 999999) that own an entry in the scratch folder.
fn scratch_owners() -> Result<std::collections::BTreeSet<u32>, String> {
    Ok(scratch_entries()?
        .into_iter()
        .map(|(_, owner)| owner)
        .filter(|owner| is_job_id(*owner))
        .collect())
}

/// The entries of the scratch folder with their owners. An image with no
/// scratch folder has none.
pub(super) fn scratch_entries() -> Result<Vec<(std::path::PathBuf, u32)>, String> {
    let dir = SCRATCH_DIR;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("list {dir}: {e}")),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("list {dir}: {e}"))?;
        // Not followed: the owner of the entry itself.
        match std::fs::symlink_metadata(entry.path()) {
            Ok(meta) => found.push((entry.path(), meta.uid())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("stat {}: {e}", entry.path().display())),
        }
    }
    Ok(found)
}

/// Removes each entry of the job uid in the scratch folder (ADR-079,
/// decision 6). The reaper runs it as the job uid after the last process of
/// the uid ended, so the sticky bit of the folder lets it remove only the
/// entries of the job, and no new entry can appear.
fn clear_scratch(job_uid: u32) -> Result<(), Failure> {
    for (path, owner) in scratch_entries().map_err(Failure::Left)? {
        if owner != job_uid {
            continue;
        }
        // The grant makes no folder, so a folder of the job uid is a failure
        // too.
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(Failure::Left(format!(
                    "remove the scratch entry {}: {e}",
                    path.display()
                )));
            }
        }
    }
    Ok(())
}

/// The job uids (100000 to 999999) that are the real, effective or saved
/// uid of a process that is not a zombie. It fails when it cannot list
/// `/proc`: the recovery must not walk a file then.
fn job_uids_with_processes() -> Result<std::collections::BTreeSet<u32>, String> {
    let mut uids = std::collections::BTreeSet::new();
    let entries = std::fs::read_dir("/proc").map_err(|e| format!("list /proc: {e}"))?;
    for pid in entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
    {
        let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) else {
            continue;
        };
        if matches!(
            proc_status_field(&status, "State:").chars().next(),
            Some('Z' | 'X')
        ) {
            continue;
        }
        uids.extend(
            proc_status_field(&status, "Uid:")
                .split_whitespace()
                .take(3)
                .filter_map(|uid| uid.parse::<u32>().ok())
                .filter(|uid| is_job_id(*uid)),
        );
    }
    Ok(uids)
}

/// Why the reaper failed.
#[derive(Debug)]
pub enum Failure {
    /// Processes of the job uid are left after the time limit.
    Left(String),
    /// The reaper could not start (a wrong uid, a failed fork or setresuid).
    Setup(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Left(e) | Failure::Setup(e) => f.write_str(e),
        }
    }
}

/// Ends each process of the job uid. It fails when a process of the uid is
/// left after the time limit.
pub fn reap(job_uid: u32, limit: Duration) -> Result<(), Failure> {
    let reaper = reaper_uid(job_uid).map_err(Failure::Setup)?;
    let pid = check(unsafe { libc::fork() } as _, "fork the reaper").map_err(Failure::Setup)?
        as libc::pid_t;
    if pid == 0 {
        let code = match sweep(job_uid, reaper, limit) {
            Ok(()) => 0,
            Err(Failure::Left(e)) => {
                eprintln!("checkout sandbox reaper: {e}");
                1
            }
            Err(Failure::Setup(e)) => {
                eprintln!("checkout sandbox reaper: {e}");
                EXIT_UNAVAILABLE
            }
        };
        unsafe { libc::_exit(code) };
    }
    let mut status = 0;
    loop {
        let ret = unsafe { libc::waitpid(pid, &mut status, 0) };
        if ret == pid {
            break;
        }
        if ret < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return Err(Failure::Setup("wait for the reaper".into()));
        }
    }
    if libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0 {
        Ok(())
    } else if libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == EXIT_UNAVAILABLE {
        Err(Failure::Setup(format!(
            "the reaper of uid {job_uid} could not start"
        )))
    } else {
        Err(Failure::Left(format!(
            "processes or scratch entries of uid {job_uid} are left after {} s",
            limit.as_secs()
        )))
    }
}

/// The reaper process: changes its uids, then sends SIGKILL to each process
/// of the job uid until none is left.
fn sweep(job_uid: u32, reaper: u32, limit: Duration) -> Result<(), Failure> {
    // All three uids are not root, so the process has no capability.
    confine::set_identity((reaper, job_uid, reaper), job_uid, &[]).map_err(Failure::Setup)?;
    let me = std::process::id() as i32;
    let deadline = Instant::now() + limit;
    loop {
        unsafe { libc::kill(-1, libc::SIGKILL) };
        if live_processes(job_uid, me) == 0 {
            return clear_scratch(job_uid);
        }
        if Instant::now() > deadline {
            return Err(Failure::Left(format!("uid {job_uid} still has processes")));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The number of processes whose real, effective or saved uid is `uid`, apart
/// from zombies and from `except`.
pub fn live_processes(uid: u32, except: i32) -> usize {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return usize::MAX;
    };
    let uid = uid.to_string();
    entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .filter(|pid| *pid != except)
        .filter(|pid| {
            let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) else {
                return false;
            };
            let field = |name: &str| -> Vec<String> {
                proc_status_field(&status, name)
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect()
            };
            let state = field("State:");
            let uids = field("Uid:");
            let dead = matches!(state.first().map(String::as_str), Some("Z" | "X"));
            !dead && uids.iter().take(3).any(|u| *u == uid)
        })
        .count()
}
