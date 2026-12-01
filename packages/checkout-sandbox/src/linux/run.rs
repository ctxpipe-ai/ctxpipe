//! `checkout-sandbox run`: reads the grants, starts the job child in the
//! sandbox, waits for it, and runs the reaper (ADR-079, decision 2).

use std::ffi::CString;
use std::io::Read;
use std::os::fd::FromRawFd;
use std::time::Duration;

use super::{check, confine, reap, unavailable};
use crate::grants::{self, Grants};
use crate::{EXIT_REAPER_TIMEOUT, EXIT_UNAVAILABLE};

/// The time limit of the reaper after a job.
pub const REAP_LIMIT: Duration = Duration::from_secs(10);

pub fn main(command: &[String]) -> i32 {
    let mut text = String::new();
    // SAFETY: the broker gives the grants pipe as fd 3; this process takes it.
    let mut pipe = unsafe { std::fs::File::from_raw_fd(3) };
    if let Err(e) = pipe.read_to_string(&mut text) {
        return unavailable(format!("read the grants from fd 3: {e}"));
    }
    drop(pipe);
    let grants = match grants::parse(&text) {
        Ok(grants) => grants,
        Err(e) => return unavailable(e),
    };
    // Close each descriptor above stderr, so that the job gets no socket or
    // file of the server (close_range(3, ~0U, 0)).
    if let Err(e) = check(
        unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) },
        "close_range",
    ) {
        return unavailable(e);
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

/// Runs one job in the sandbox and returns the exit code of `run`.
pub fn run_job(grants: &Grants, command: &[String]) -> i32 {
    let abi = confine::landlock_abi();
    if abi < confine::MIN_ABI {
        return unavailable(confine::abi_message(abi));
    }
    let argv: Vec<CString> = match command
        .iter()
        .map(|arg| CString::new(arg.as_bytes()))
        .collect()
    {
        Ok(argv) => argv,
        Err(_) => return unavailable("an argument holds a NUL byte"),
    };
    let set = wait_set();
    let mut error_pipe = [0; 2];
    unsafe {
        // The orphans of the job become children of this process, so that it
        // can collect them after the reaper.
        if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0 {
            return unavailable("set the child subreaper");
        }
        libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        if libc::pipe2(error_pipe.as_mut_ptr(), libc::O_CLOEXEC) != 0 {
            return unavailable("make the error pipe");
        }
    }
    let child = unsafe { libc::fork() };
    if child < 0 {
        return unavailable("fork");
    }
    if child == 0 {
        unsafe { libc::close(error_pipe[0]) };
        let error = confine_and_exec(grants, &argv, &set);
        // Only a failed step comes here. The parent reads the reason.
        let message = error.into_bytes();
        unsafe {
            libc::write(error_pipe[1], message.as_ptr().cast(), message.len());
            libc::_exit(EXIT_UNAVAILABLE);
        }
    }
    unsafe { libc::close(error_pipe[1]) };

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
    let mut message = Vec::new();
    // SAFETY: the read end of the error pipe belongs to this process.
    let _ = unsafe { std::fs::File::from_raw_fd(error_pipe[0]) }.read_to_end(&mut message);

    let reaped = reap::reap(grants.uid, REAP_LIMIT);
    while let Some(late) = collect(child) {
        status.get_or_insert(late);
    }
    if let Err(e) = reaped {
        eprintln!("checkout sandbox reaper: {e}");
        return EXIT_REAPER_TIMEOUT;
    }
    if !message.is_empty() {
        return unavailable(String::from_utf8_lossy(&message));
    }
    if let Some(signal) = stopped_by {
        return 128 + signal;
    }
    match status {
        Some(status) if libc::WIFEXITED(status) => libc::WEXITSTATUS(status),
        Some(status) if libc::WIFSIGNALED(status) => 128 + libc::WTERMSIG(status),
        _ => 1,
    }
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
fn confine_and_exec(grants: &Grants, argv: &[CString], set: &libc::sigset_t) -> String {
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
    let mut pointers: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    pointers.push(std::ptr::null());
    unsafe { libc::execvp(pointers[0], pointers.as_ptr()) };
    format!(
        "exec {}: {}",
        argv[0].to_string_lossy(),
        std::io::Error::last_os_error()
    )
}
