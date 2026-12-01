//! `checkout-sandbox self-test --uid <job uid>`: codesearch runs it at each
//! start, and does not start when it fails (ADR-079, decision 8). It runs the
//! traps of the platform probes as jobs in the sandbox.

use std::ffi::CString;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{confine, reap, run, unavailable};
use crate::grants::{Grants, reaper_uid};

pub fn main(uid: &str) -> i32 {
    let Ok(uid) = uid.parse::<u32>() else {
        return unavailable(format!("self-test: {uid:?} is not a uid"));
    };
    if let Err(e) = reaper_uid(uid) {
        return unavailable(format!("self-test: {e}"));
    }
    if unsafe { libc::geteuid() } != 0 {
        return unavailable("the self-test needs root");
    }
    let abi = confine::landlock_abi();
    if abi < confine::MIN_ABI {
        return unavailable(confine::abi_message(abi));
    }
    let base = match make_base() {
        Ok(base) => base,
        Err(e) => return unavailable(format!("self-test: {e}")),
    };
    let result = run_traps(&base, uid);
    let _ = std::fs::remove_dir_all(&base);
    let _ = std::fs::remove_file(ESCAPE_FILE);
    match result {
        Ok(()) => {
            println!("checkout sandbox self-test passed: Landlock ABI {abi}");
            0
        }
        Err(e) => unavailable(format!("self-test failed: {e}")),
    }
}

const ESCAPE_FILE: &str = "/tmp/checkout-sandbox-self-test-escape";

fn make_base() -> Result<PathBuf, String> {
    let mut template = *b"/tmp/checkout-sandbox-self-test-XXXXXX\0";
    let made = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
    if made.is_null() {
        return Err(format!("mkdtemp: {}", std::io::Error::last_os_error()));
    }
    let base = PathBuf::from(
        std::str::from_utf8(&template[..template.len() - 1]).map_err(|e| e.to_string())?,
    );
    let io = |e: std::io::Error| e.to_string();
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o711)).map_err(io)?;
    for dir in ["ws-a", "ws-b", "job"] {
        std::fs::create_dir(base.join(dir)).map_err(io)?;
        std::fs::set_permissions(base.join(dir), std::fs::Permissions::from_mode(0o755))
            .map_err(io)?;
    }
    std::fs::write(base.join("ws-a/own"), b"own").map_err(io)?;
    std::fs::write(base.join("ws-b/secret"), b"secret").map_err(io)?;
    std::fs::set_permissions(
        base.join("ws-b/secret"),
        std::fs::Permissions::from_mode(0o644),
    )
    .map_err(io)?;
    symlink(base.join("ws-b/secret"), base.join("ws-a/link")).map_err(io)?;
    Ok(base)
}

/// Runs each trap, and fails at the first one that does not give the
/// expected result.
fn run_traps(base: &Path, uid: u32) -> Result<(), String> {
    let job = base.join("job");
    let path = CString::new(job.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
    if unsafe { libc::chown(path.as_ptr(), uid, uid) } != 0 {
        return Err(format!(
            "chown the job folder: {}",
            std::io::Error::last_os_error()
        ));
    }
    let grants = Grants {
        uid,
        gid: uid,
        nproc: 64,
        read: vec![base.join("ws-a")],
        write: vec![job.clone()],
        sockets: vec![],
    };
    let exe = std::fs::read_link("/proc/self/exe").map_err(|e| e.to_string())?;
    let server = std::process::id().to_string();
    let p = |path: &str| base.join(path).to_string_lossy().into_owned();
    let traps: Vec<(&str, Vec<String>, bool)> = vec![
        (
            "read the own checkout",
            vec!["read".into(), p("ws-a/own")],
            true,
        ),
        (
            "write the job folder",
            vec!["write".into(), p("job/out")],
            true,
        ),
        (
            "open a unix socket",
            vec!["socket".into(), "unix".into()],
            true,
        ),
        (
            "run as the job uid with no capability",
            vec!["identity".into(), uid.to_string()],
            true,
        ),
        (
            "follow a symlink out of the checkout",
            vec!["read".into(), p("ws-a/link")],
            false,
        ),
        (
            "climb out with ..",
            vec!["read".into(), p("ws-a/../ws-b/secret")],
            false,
        ),
        (
            "write /tmp",
            vec!["write".into(), ESCAPE_FILE.into()],
            false,
        ),
        (
            "open an inet socket",
            vec!["socket".into(), "inet".into()],
            false,
        ),
        (
            "open an inet6 udp socket",
            vec!["socket".into(), "inet6-udp".into()],
            false,
        ),
        (
            "open a netlink socket",
            vec!["socket".into(), "netlink".into()],
            false,
        ),
        (
            "signal the server",
            vec!["signal".into(), server.clone()],
            false,
        ),
        (
            "read the env of the server",
            vec!["read".into(), format!("/proc/{server}/environ")],
            false,
        ),
        ("make a user namespace", vec!["unshare".into()], false),
        ("set up io_uring", vec!["io-uring".into()], false),
        ("watch with inotify", vec!["inotify".into()], false),
        ("make a FIFO", vec!["mkfifo".into(), p("job/fifo")], false),
    ];
    for (name, args, works) in traps {
        let mut command = vec![exe.to_string_lossy().into_owned(), "probe".into()];
        command.extend(args);
        let code = run::run_job(&grants, &command);
        let expected = if works { 0 } else { 1 };
        if code != expected {
            return Err(format!(
                "{name}: the probe gave {code}, expected {expected}"
            ));
        }
    }
    let command = vec![
        exe.to_string_lossy().into_owned(),
        "probe".into(),
        "leave-process".into(),
    ];
    if run::run_job(&grants, &command) != 0 {
        return Err("leave a process: the probe failed".into());
    }
    if reap::live_processes(uid, -1) != 0 {
        return Err("leave a process: a process of the job uid is left".into());
    }
    reap::reap(uid, Duration::from_secs(1))
}
