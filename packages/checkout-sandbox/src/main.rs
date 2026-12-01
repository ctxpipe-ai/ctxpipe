//! `checkout-sandbox`: runs one codesearch job (a SCIP indexer, a
//! `zoekt-index` run or an `ast-grep` request) in a sandbox (ADR-079).
//!
//! ```text
//! checkout-sandbox run -- <command> [args...]   grants on fd 3
//! checkout-sandbox reap <job uid>
//! checkout-sandbox self-test --uid <job uid>
//! ```
//!
//! Exit codes: the exit code of the job (128 + the signal when a signal
//! ended it); 125 when the sandbox cannot start, and then the job did not
//! run; 124 when the reaper could not end the processes of the job uid
//! within its time limit.

// Off Linux, the binary only reports that the sandbox is unavailable; the
// filter and the grants are still built for their tests.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

mod filter;
mod grants;
#[cfg(target_os = "linux")]
mod linux;

pub const EXIT_UNAVAILABLE: i32 = 125;
pub const EXIT_REAPER_TIMEOUT: i32 = 124;

const USAGE: &str = "usage: checkout-sandbox run -- <command> [args...] (grants on fd 3)
       checkout-sandbox reap <job uid>
       checkout-sandbox self-test --uid <job uid>";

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
