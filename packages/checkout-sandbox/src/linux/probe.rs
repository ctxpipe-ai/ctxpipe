//! `checkout-sandbox probe <name> [arg]`: one action of the self-test, run
//! as a job in the sandbox. It exits 0 when the action works and 1 when the
//! system refuses it. The self-test decides which result each probe must
//! give.

use std::ffi::CString;

pub fn main(args: &[String]) -> i32 {
    let arg = args.get(1).map(String::as_str).unwrap_or("");
    let works = match args.first().map(String::as_str) {
        Some("read") => std::fs::read(arg).is_ok(),
        Some("stat") => std::fs::symlink_metadata(arg).is_ok(),
        Some("write") => std::fs::write(arg, b"x").is_ok(),
        Some("socket") => {
            let (family, kind) = match arg {
                "inet" => (libc::AF_INET, libc::SOCK_STREAM),
                "inet6-udp" => (libc::AF_INET6, libc::SOCK_DGRAM),
                "netlink" => (libc::AF_NETLINK, libc::SOCK_RAW),
                "unix" => (libc::AF_UNIX, libc::SOCK_STREAM),
                _ => return 2,
            };
            unsafe { libc::socket(family, kind, 0) >= 0 }
        }
        Some("socketpair") => {
            let kind = match arg {
                "stream" => libc::SOCK_STREAM,
                "dgram" => libc::SOCK_DGRAM,
                _ => return 2,
            };
            let mut fds = [0; 2];
            unsafe { libc::socketpair(libc::AF_UNIX, kind, 0, fds.as_mut_ptr()) == 0 }
        }
        Some("memfd") => {
            let name = c"probe";
            unsafe { libc::syscall(libc::SYS_memfd_create, name.as_ptr(), 0u32) >= 0 }
        }
        Some("signal") => match arg.parse::<i32>() {
            Ok(pid) => unsafe { libc::kill(pid, 0) == 0 },
            Err(_) => return 2,
        },
        Some("unshare") => unsafe { libc::unshare(libc::CLONE_NEWUSER) == 0 },
        Some("io-uring") => {
            let mut params = [0u8; 120];
            unsafe { libc::syscall(libc::SYS_io_uring_setup, 1u32, params.as_mut_ptr()) >= 0 }
        }
        Some("inotify") => unsafe { libc::inotify_init1(0) >= 0 },
        Some("mkfifo") => match CString::new(arg) {
            Ok(path) => unsafe { libc::mkfifo(path.as_ptr(), 0o600) == 0 },
            Err(_) => return 2,
        },
        Some("identity") => identity(arg),
        Some("leave-process") => leave_process(),
        _ => return 2,
    };
    if works { 0 } else { 1 }
}

/// The job runs as `<uid>:<group>`: each uid and gid is `uid`, its one
/// supplementary group is the scope gid `group`, with no capability and
/// `no_new_privs`.
fn identity(arg: &str) -> bool {
    let Some((uid, group)) = arg.split_once(':') else {
        return false;
    };
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return false;
    };
    let field = |name: &str| super::proc_status_field(&status, name);
    let ids: Vec<&str> = field("Uid:")
        .split_whitespace()
        .chain(field("Gid:").split_whitespace())
        .collect();
    ids.len() == 8
        && ids.iter().all(|id| *id == uid)
        && field("Groups:") == group
        && field("CapEff:") == "0000000000000000"
        && field("CapPrm:") == "0000000000000000"
        && field("CapBnd:") == "0000000000000000"
        && field("NoNewPrivs:") == "1"
}

/// Leaves a process behind in a new session, as a daemon does.
fn leave_process() -> bool {
    unsafe {
        match libc::fork() {
            0 => {
                libc::setsid();
                if libc::fork() == 0 {
                    loop {
                        libc::sleep(60);
                    }
                }
                libc::_exit(0);
            }
            pid if pid > 0 => {
                let mut status = 0;
                libc::waitpid(pid, &mut status, 0);
                true
            }
            _ => false,
        }
    }
}
