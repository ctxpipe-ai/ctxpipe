//! The reaper (ADR-079, decision 2): it ends each process of a job uid.
//!
//! It runs in its own process with the reaper uid of the job uid as its real
//! and saved uid, and the job uid as its effective uid. The kernel lets a
//! signal through when the real or effective uid of the sender is the real or
//! saved uid of the target. Thus the reaper reaches only the processes of the
//! job uid, and a job process cannot signal the reaper.

use std::time::{Duration, Instant};

use super::{check, confine, proc_status_field};
use crate::grants::{is_job_id, reaper_uid};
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
/// processes of each job uid that has one, and then checks that no process
/// of the job uid range is left. Only then it removes each folder that a
/// crashed self-test left in /tmp.
pub fn main_all() -> i32 {
    let code = end_job_processes();
    if code != 0 {
        return code;
    }
    match super::self_test::remove_leftovers() {
        Ok(()) => 0,
        Err(e) => super::unavailable(e),
    }
}

/// Ends the processes of each job uid, and checks that none is left.
fn end_job_processes() -> i32 {
    // A job can fork while its uid is reaped, but only as its own uid: a few
    // rounds end each uid that a scan found.
    for _ in 0..3 {
        let uids = match job_uids_with_processes() {
            Ok(uids) => uids,
            Err(e) => return super::unavailable(e),
        };
        if uids.is_empty() {
            return 0;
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
    let left = match job_uids_with_processes() {
        Ok(left) => left,
        Err(e) => return super::unavailable(e),
    };
    if left.is_empty() {
        return 0;
    }
    eprintln!("checkout sandbox reaper: processes of the job uids {left:?} are left");
    EXIT_REAPER_TIMEOUT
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
            "processes of uid {job_uid} are left after {} s",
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
            return Ok(());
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
