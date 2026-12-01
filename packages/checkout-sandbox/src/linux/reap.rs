//! The reaper (ADR-079, decision 2): it ends each process of a job uid.
//!
//! It runs in its own process with the reaper uid of the job uid as its real
//! and saved uid, and the job uid as its effective uid. The kernel lets a
//! signal through when the real or effective uid of the sender is the real or
//! saved uid of the target. Thus the reaper reaches only the processes of the
//! job uid, and a job process cannot signal the reaper.

use std::time::{Duration, Instant};

use super::check;
use crate::EXIT_REAPER_TIMEOUT;
use crate::grants::reaper_uid;

pub fn main(uid: &str) -> i32 {
    let Ok(uid) = uid.parse::<u32>() else {
        eprintln!("checkout-sandbox reap: {uid:?} is not a uid");
        return 2;
    };
    match reap(uid, super::run::REAP_LIMIT) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("checkout sandbox reaper: {e}");
            EXIT_REAPER_TIMEOUT
        }
    }
}

/// Ends each process of the job uid. It fails when a process of the uid is
/// left after the time limit.
pub fn reap(job_uid: u32, limit: Duration) -> Result<(), String> {
    let reaper = reaper_uid(job_uid)?;
    let pid = check(unsafe { libc::fork() } as _, "fork the reaper")? as libc::pid_t;
    if pid == 0 {
        let code = match sweep(job_uid, reaper, limit) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("checkout sandbox reaper: {e}");
                1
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
            return Err("wait for the reaper".into());
        }
    }
    if libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0 {
        Ok(())
    } else {
        Err(format!(
            "processes of uid {job_uid} are left after {} s",
            limit.as_secs()
        ))
    }
}

/// The reaper process: changes its uids, then sends SIGKILL to each process
/// of the job uid until none is left.
fn sweep(job_uid: u32, reaper: u32, limit: Duration) -> Result<(), String> {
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
        check(libc::setgroups(0, std::ptr::null()) as _, "setgroups")?;
        // All three uids are not root, so the process has no capability.
        check(
            libc::setresuid(reaper, job_uid, reaper) as _,
            "setresuid of the reaper",
        )?;
    }
    let me = std::process::id() as i32;
    let deadline = Instant::now() + limit;
    loop {
        unsafe { libc::kill(-1, libc::SIGKILL) };
        if live_processes(job_uid, me) == 0 {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(format!("uid {job_uid} still has processes"));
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
            let field = |name: &str| {
                status
                    .lines()
                    .find_map(|line| line.strip_prefix(name))
                    .unwrap_or("")
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            };
            let state = field("State:");
            let uids = field("Uid:");
            let dead = matches!(state.first().map(String::as_str), Some("Z" | "X"));
            !dead && uids.iter().take(3).any(|u| *u == uid)
        })
        .count()
}
