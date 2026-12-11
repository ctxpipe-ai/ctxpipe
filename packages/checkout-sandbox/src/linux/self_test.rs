//! `checkout-sandbox self-test --uid <job uid>`: codesearch runs it at each
//! start, and does not start when it fails (ADR-079, decision 8). It runs the
//! traps of the platform probes as jobs in the sandbox.

use std::ffi::CString;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use super::{confine, reap, run, unavailable};
use crate::grants::{Grants, SCOPE_GIDS, reaper_uid};

/// The scope gid of the self-test job.
const GROUP: u32 = *SCOPE_GIDS.end() - 1;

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
    // A folder of the job uid is in the base, so the tree walk takes each
    // folder for root first: root has no DAC_OVERRIDE.
    let removed = remove_base(&base);
    let _ = std::fs::remove_file(ESCAPE_FILE);
    match (result, removed) {
        (Ok(()), Ok(())) => {
            println!("checkout sandbox self-test passed: Landlock ABI {abi}");
            0
        }
        (Err(e), Ok(())) => unavailable(format!("self-test failed: {e}")),
        (Ok(()), Err(e)) => unavailable(format!("self-test: {e}")),
        (Err(e), Err(removal)) => unavailable(format!("self-test failed: {e}; {removal}")),
    }
}

const ESCAPE_FILE: &str = "/tmp/checkout-sandbox-self-test-escape";
/// The name of each folder of the self-test in /tmp starts with this.
const BASE_PREFIX: &str = "checkout-sandbox-self-test-";

/// Removes the folder of the self-test, with each file of its job uid.
fn remove_base(base: &std::path::Path) -> Result<(), String> {
    let path = CString::new(base.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
    super::tree::remove_tree(&path).map_err(|e| format!("remove {}: {e}", base.display()))
}

/// Removes each folder that a self-test left in /tmp: a crash during the
/// self-test leaves it, with files of a job uid in it. Each self-test and
/// `reap-all` run under the volume lock, so no self-test runs meanwhile.
pub fn remove_leftovers() -> Result<(), String> {
    let entries = std::fs::read_dir("/tmp").map_err(|e| format!("list /tmp: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("list /tmp: {e}"))?;
        let ours = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(BASE_PREFIX));
        if ours && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            remove_base(&entry.path())?;
        }
    }
    Ok(())
}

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
    // A folder of the own scope and one of another scope (CTX-1893): only
    // the scope gid lets a job pass through, as the broker layout does.
    // The other scope has the last scope gid, which the job does not have.
    for (dir, group) in [("scope-own", GROUP), ("scope-other", *SCOPE_GIDS.end())] {
        let folder = base.join(dir);
        std::fs::create_dir(&folder).map_err(io)?;
        std::fs::write(folder.join("file"), b"scope").map_err(io)?;
        std::fs::set_permissions(folder.join("file"), std::fs::Permissions::from_mode(0o644))
            .map_err(io)?;
        std::os::unix::fs::chown(&folder, Some(0), Some(group)).map_err(io)?;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o710)).map_err(io)?;
    }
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
        group: GROUP,
        read: vec![
            base.join("ws-a"),
            base.join("scope-own"),
            base.join("scope-other"),
        ],
        write: vec![job.clone()],
        scratch: false,
        env: vec![],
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
            "open a unix stream socket pair",
            vec!["socketpair".into(), "stream".into()],
            true,
        ),
        (
            "open a unix datagram socket pair",
            vec!["socketpair".into(), "dgram".into()],
            false,
        ),
        (
            "open a unix socket",
            vec!["socket".into(), "unix".into()],
            false,
        ),
        ("make a memfd", vec!["memfd".into()], false),
        (
            "run as the job uid with no capability",
            vec!["identity".into(), format!("{uid}:{GROUP}")],
            true,
        ),
        (
            "read a file through a folder of the own scope",
            vec!["read".into(), p("scope-own/file")],
            true,
        ),
        (
            "stat a path in a folder of another scope",
            vec!["stat".into(), p("scope-other/file")],
            false,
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
        let outcome = run::run_job(&grants, &command);
        let expected = run::Outcome::Exit(if works { 0 } else { 1 });
        if outcome != expected {
            return Err(format!(
                "{name}: the probe gave {outcome:?}, expected {expected:?}"
            ));
        }
    }
    let command = vec![
        exe.to_string_lossy().into_owned(),
        "probe".into(),
        "leave-process".into(),
    ];
    if run::run_job(&grants, &command) != run::Outcome::Exit(0) {
        return Err("leave a process: the probe failed".into());
    }
    if reap::live_processes(uid, -1) != 0 {
        return Err("leave a process: a process of the job uid is left".into());
    }
    Ok(())
}
