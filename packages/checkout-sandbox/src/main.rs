//! `checkout-sandbox`: runs one codesearch job (a SCIP indexer, a
//! `zoekt-index` run or an `ast-grep` request) in a sandbox (ADR-079).
//!
//! ```text
//! checkout-sandbox run -- <command> [args...]   grants on fd 3, status pipe on fd 4
//! checkout-sandbox reap <job uid>
//! checkout-sandbox reap-all
//! checkout-sandbox self-test --uid <job uid>
//! checkout-sandbox chown-tree <uid> | recover | remove-tree   paths on stdin
//! ```
//!
//! `run` writes its result as one line on the status pipe: `exit <code>`,
//! `unavailable: <reason>` (the job did not run) or `reaper: <reason>`
//! (processes of the job uid can be left). The job can set any exit code,
//! so only that line is the result of the wrapper. For a person, the
//! wrapper also exits with 125 (`unavailable`) or 124 (`reaper`).

// Off Linux, the binary only reports that the sandbox is unavailable; the
// filter and the grants are still built for their tests.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

mod filter;
mod grants;
#[cfg(target_os = "linux")]
mod linux;

pub const EXIT_UNAVAILABLE: i32 = 125;
pub const EXIT_REAPER_TIMEOUT: i32 = 124;

const USAGE: &str =
    "usage: checkout-sandbox run -- <command> [args...] (grants on fd 3, status pipe on fd 4)
       checkout-sandbox reap <job uid>
       checkout-sandbox reap-all
       checkout-sandbox self-test --uid <job uid>
       checkout-sandbox chown-tree <uid> | recover | remove-tree (absolute paths on stdin, each ends with NUL)";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(dispatch(&args));
}

#[cfg(target_os = "linux")]
fn dispatch(args: &[String]) -> i32 {
    linux::dispatch(args)
}

#[cfg(not(target_os = "linux"))]
fn dispatch(_args: &[String]) -> i32 {
    eprintln!("checkout sandbox unavailable: it needs Linux\n{USAGE}");
    EXIT_UNAVAILABLE
}
