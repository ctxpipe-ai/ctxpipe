//! `checkout-sandbox run`: reads the grants, starts the job child in the
//! sandbox, waits for it, runs the reaper, and writes its result on the
//! status pipe (ADR-079, decision 2).
//!
//! The job keeps stderr and sets its own exit code, so a job can print any
//! line and exit with 124 or 125. Thus the broker reads the result only from
//! the status pipe (fd 4), which the job does not get.

use std::ffi::CString;
use std::io::Read;
use std::os::fd::FromRawFd;
use std::time::Duration;

use super::{check, confine, reap, unavailable};
use crate::grants::{self, Grants};
use crate::{EXIT_REAPER_TIMEOUT, EXIT_UNAVAILABLE};

/// The file descriptor of the status pipe.
const STATUS_FD: libc::c_int = 4;

/// The time limit of the reaper after a job.
pub const REAP_LIMIT: Duration = Duration::from_secs(10);

pub fn main(command: &[String]) -> i32 {
    // The status pipe stays open in this process and closes at the exec of
    // the job. Without it, the broker could not trust the result.
    if unsafe { libc::fcntl(STATUS_FD, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
        return unavailable(format!(
            "the status pipe (fd {STATUS_FD}): {}",
            std::io::Error::last_os_error()
        ));
    }
    let outcome = start(command);
    let line = match &outcome {
        Outcome::Exit(code) => format!("exit {code}\n"),
        Outcome::Unavailable(reason) => format!("unavailable: {reason}\n"),
        Outcome::Reaper(reason) => format!("reaper: {reason}\n"),
    };
    unsafe { libc::write(STATUS_FD, line.as_ptr().cast(), line.len()) };
    match outcome {
        Outcome::Exit(code) => code,
        Outcome::Unavailable(reason) => unavailable(reason),
        Outcome::Reaper(reason) => {
            eprintln!("checkout sandbox reaper: {reason}");
            EXIT_REAPER_TIMEOUT
        }
    }
}

/// The result of the wrapper (ADR-079, decision 2, "The result").
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The job ran, and the reaper ended each process of the job uid: the
    /// exit code of the job, or 128 + the signal that ended it.
    Exit(i32),
    /// A step before the exec failed, and the job did not run.
    Unavailable(String),
    /// Processes of the job uid can be left.
    Reaper(String),
}

fn start(command: &[String]) -> Outcome {
    let mut text = String::new();
    // SAFETY: the broker gives the grants pipe as fd 3; this process takes it.
    let mut pipe = unsafe { std::fs::File::from_raw_fd(3) };
    if let Err(e) = pipe.read_to_string(&mut text) {
        return Outcome::Unavailable(format!("read the grants from fd 3: {e}"));
    }
    drop(pipe);
    let grants = match grants::parse(&text) {
        Ok(grants) => grants,
        Err(e) => return Outcome::Unavailable(e),
    };
    // Close each descriptor above the status pipe, so that the job gets no
    // socket or file of the server (close_range(5, ~0U, 0)).
    if let Err(e) = check(
        unsafe { libc::syscall(libc::SYS_close_range, 5u32, u32::MAX, 0u32) },
        "close_range",
    ) {
        return Outcome::Unavailable(e);
    }
    run_job(&grants, command)
}

/// The signals that the parent waits for with `sigwaitinfo`.
fn wait_set() -> libc::sigset_t {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [libc::SIGCHLD, libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&mut set, signal);
        }
        set
    }
}

/// Runs one job in the sandbox.
pub fn run_job(grants: &Grants, command: &[String]) -> Outcome {
    let abi = confine::landlock_abi();
    if abi < confine::MIN_ABI {
        return Outcome::Unavailable(confine::abi_message(abi));
    }
    for path in &grants.scratch {
        if let Err(e) = confine::check_scratch(path) {
            return Outcome::Unavailable(e);
        }
    }
    let to_c = |text: &str| CString::new(text).map_err(|_| "a NUL byte");
    let argv: Result<Vec<CString>, &str> = command.iter().map(|arg| to_c(arg)).collect();
    let env: Result<Vec<(CString, CString)>, &str> = grants
        .env
        .iter()
        .map(|(name, value)| Ok((to_c(name)?, to_c(value)?)))
        .collect();
    let (Ok(argv), Ok(env)) = (argv, env) else {
        return Outcome::Unavailable("an argument holds a NUL byte".into());
    };
    // The child writes the reason of a failed step here. The pipe closes at
    // the exec, so the parent reads nothing when the job started.
    let mut failure = [0 as libc::c_int; 2];
    if unsafe { libc::pipe2(failure.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return Outcome::Unavailable("make the failure pipe".into());
    }
    let set = wait_set();
    unsafe {
        // The orphans of the job become children of this process, so that it
        // can collect them after the reaper.
        if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0 {
            return Outcome::Unavailable("set the child subreaper".into());
        }
        libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
    }
    let child = unsafe { libc::fork() };
    if child < 0 {
        return Outcome::Unavailable("fork".into());
    }
    if child == 0 {
        // Only a failed step returns. One write call, so that no lock of the
        // parent is needed.
        let reason = confine_and_exec(grants, &argv, &env, &set);
        unsafe {
            libc::write(failure[1], reason.as_ptr().cast(), reason.len());
            libc::_exit(EXIT_UNAVAILABLE);
        }
    }
    unsafe { libc::close(failure[1]) };
    let mut reason = String::new();
    // SAFETY: this process owns the read end of the failure pipe.
    let _ = unsafe { std::fs::File::from_raw_fd(failure[0]) }.read_to_string(&mut reason);

    let mut status = None;
    let mut stopped_by = None;
    while status.is_none() && stopped_by.is_none() {
        let signal = unsafe { libc::sigwaitinfo(&set, std::ptr::null_mut()) };
        match signal {
            libc::SIGCHLD => status = collect(child),
            libc::SIGTERM | libc::SIGINT | libc::SIGHUP => stopped_by = Some(signal),
            _ => {}
        }
    }
    let reaped = reap::reap(grants.uid, REAP_LIMIT);
    while let Some(late) = collect(child) {
        status.get_or_insert(late);
    }
    // The child changed its uid before a step could fail, so the reaper runs
    // in each case. A reaper that could not start can also leave processes.
    if let Err(e) = reaped {
        return Outcome::Reaper(e.to_string());
    }
    if !reason.is_empty() {
        return Outcome::Unavailable(reason);
    }
    Outcome::Exit(match (stopped_by, status) {
        (Some(signal), _) => 128 + signal,
        (None, Some(status)) if libc::WIFEXITED(status) => libc::WEXITSTATUS(status),
        (None, Some(status)) if libc::WIFSIGNALED(status) => 128 + libc::WTERMSIG(status),
        _ => 1,
    })
}

/// Collects each child that has ended, and returns the status of the job
/// child when it is one of them.
fn collect(child: libc::pid_t) -> Option<libc::c_int> {
    let mut job = None;
    loop {
        let mut status = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid <= 0 {
            return job;
        }
        if pid == child {
            job = Some(status);
        }
    }
}

/// The steps of the job child, in the order of ADR-079 decision 2. It returns
/// only when a step fails.
fn confine_and_exec(
    grants: &Grants,
    argv: &[CString],
    env: &[(CString, CString)],
    set: &libc::sigset_t,
) -> String {
    unsafe {
        libc::sigprocmask(libc::SIG_UNBLOCK, set, std::ptr::null_mut());
        // Rust ignores SIGPIPE; the job gets the default.
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        // A new session: a signal to the process group of the job does not
        // reach the wrapper, and the reverse.
        if libc::setsid() < 0 {
            return "setsid failed".into();
        }
    }
    if let Err(e) = confine::become_job_user(grants) {
        return e;
    }
    if let Err(e) = confine::apply_landlock(grants) {
        return e;
    }
    if let Err(e) = confine::load_filter() {
        return e;
    }
    // The job gets only the env of the grants. This process has one thread,
    // so the env calls are safe after the fork.
    unsafe {
        libc::clearenv();
        for (name, value) in env {
            if libc::setenv(name.as_ptr(), value.as_ptr(), 1) != 0 {
                return format!("set the env variable {}", name.to_string_lossy());
            }
        }
    }
    let mut pointers: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    pointers.push(std::ptr::null());
    unsafe { libc::execvp(pointers[0], pointers.as_ptr()) };
    format!(
        "exec {}: {}",
        argv[0].to_string_lossy(),
        std::io::Error::last_os_error()
    )
}
