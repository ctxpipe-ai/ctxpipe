//! The Linux side of the wrapper: the job setup, the reaper, the tree walks
//! and the self-test.

mod confine;
mod probe;
mod reap;
mod run;
mod self_test;
mod tree;

use std::io::Error;

use crate::{EXIT_UNAVAILABLE, USAGE};

pub fn dispatch(args: &[String]) -> i32 {
    match args.first().map(String::as_str) {
        Some("run") if args.get(1).map(String::as_str) == Some("--") && args.len() > 2 => {
            run::main(&args[2..])
        }
        Some("reap") if args.len() == 2 => reap::main(&args[1]),
        Some("reap-all") if args.len() == 1 => reap::main_all(),
        Some("self-test") if args.len() == 3 && args[1] == "--uid" => self_test::main(&args[2]),
        Some("probe") => probe::main(&args[1..]),
        Some("chown-tree" | "recover" | "remove-tree") => tree::main(args),
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

/// Prints the reason and returns the exit code of an unavailable sandbox.
fn unavailable(reason: impl std::fmt::Display) -> i32 {
    eprintln!("checkout sandbox unavailable: {reason}");
    EXIT_UNAVAILABLE
}

/// The value of a field of a `/proc/<pid>/status` file, trimmed.
fn proc_status_field<'a>(status: &'a str, name: &str) -> &'a str {
    status
        .lines()
        .find_map(|line| line.strip_prefix(name))
        .map(str::trim)
        .unwrap_or("")
}

/// Turns the return value of a libc call into a result.
fn check(ret: libc::c_long, what: &str) -> Result<libc::c_long, String> {
    if ret < 0 {
        Err(format!("{what}: {}", Error::last_os_error()))
    } else {
        Ok(ret)
    }
}
