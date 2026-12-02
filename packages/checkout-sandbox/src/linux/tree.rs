//! The tree walks of the broker (ADR-079, decision 2): the ownership walks
//! before and after a job, the recovery after a crash, and the removal of a
//! tree that a job wrote.
//!
//! A job can make a tree that is deeper than `PATH_MAX`. A walk by full path
//! fails on such a tree. Thus each walk here goes down and up with `fchdir`
//! and `chdir("..")`, and uses only names relative to the current folder.
//! It never follows a symlink: it opens each folder with `O_NOFOLLOW`, and it
//! changes owners with `AT_SYMLINK_NOFOLLOW`. No process of the job uid runs
//! during a walk, so no job can move a folder while the walk is in it.
//!
//! The container has no `DAC_OVERRIDE` or `DAC_READ_SEARCH`, so root reads a
//! folder of another owner only through its permission bits. Before a walk
//! goes into a folder that root cannot open, it makes root the owner
//! (`CHOWN`) with full access (`FOWNER`), when the walk may take that folder.

use std::ffi::{CStr, CString, OsStr};
use std::io::{Error, Read};
use std::os::unix::ffi::OsStrExt;

const USAGE: &str = "usage: checkout-sandbox chown-tree <uid> | recover | remove-tree (absolute paths on stdin, each ends with NUL)";

/// The job uids and gids (`grants.rs`): the recovery gives back only these.
const JOB_IDS: std::ops::RangeInclusive<u32> = 100_000..=999_999;

pub fn main(args: &[String]) -> i32 {
    let paths = match read_paths() {
        Ok(paths) => paths,
        Err(e) => {
            eprintln!("checkout-sandbox {}: {e}\n{USAGE}", args.join(" "));
            return 2;
        }
    };
    let result = match args {
        [command, uid] if command == "chown-tree" => match uid.parse::<u32>() {
            Ok(uid) => paths.iter().try_for_each(|path| chown_tree(path, uid)),
            Err(_) => {
                eprintln!("checkout-sandbox chown-tree: {uid:?} is not a uid\n{USAGE}");
                return 2;
            }
        },
        [command] if command == "recover" => paths
            .iter()
            .try_fold(0u64, |sum, path| recover(path).map(|count| sum + count))
            .map(|count| println!("{count}")),
        [command] if command == "remove-tree" => {
            paths.iter().try_for_each(|path| remove_tree(path))
        }
        _ => {
            eprintln!("{USAGE}");
            return 2;
        }
    };
    match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("checkout-sandbox {}: {e}", args[0]);
            1
        }
    }
}

/// The paths on stdin: absolute, each ends with NUL. Paths come through a
/// pipe, not argv, because they hold tenant ids (ADR-079, decision 7).
fn read_paths() -> Result<Vec<CString>, String> {
    let mut input = Vec::new();
    std::io::stdin()
        .read_to_end(&mut input)
        .map_err(|e| format!("read stdin: {e}"))?;
    input
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| {
            if path.first() != Some(&b'/') || path.len() < 2 {
                return Err(format!(
                    "{:?} is not an absolute path below /",
                    OsStr::from_bytes(path)
                ));
            }
            Ok(CString::new(path.strip_suffix(b"/").unwrap_or(path)).expect("split at NUL"))
        })
        .collect()
}

/// Gives each entry of the tree to `uid`, also its group.
fn chown_tree(path: &CStr, uid: u32) -> Result<(), String> {
    walk(path, |_| Take::WhenDenied, |name, _| chown(name, uid))
}

/// Gives each entry of the tree whose owner or group is a job id back to
/// root, and returns their count. Each other entry keeps its owner, and the
/// walk goes into a folder of another owner only when root can open it.
fn recover(path: &CStr) -> Result<u64, String> {
    let of_job =
        |stat: &libc::stat| JOB_IDS.contains(&stat.st_uid) || JOB_IDS.contains(&stat.st_gid);
    let mut count = 0;
    walk(
        path,
        |stat| {
            if of_job(stat) {
                Take::WhenDenied
            } else {
                Take::Never
            }
        },
        |name, stat| {
            if of_job(stat) {
                chown(name, 0)?;
                count += 1;
            }
            Ok(())
        },
    )?;
    Ok(count)
}

/// Removes the tree. Root takes each folder first, so that it can remove
/// the entries of a read-only folder too.
fn remove_tree(path: &CStr) -> Result<(), String> {
    walk(
        path,
        |_| Take::Always,
        |name, stat| {
            let flags = if is_dir(stat) { libc::AT_REMOVEDIR } else { 0 };
            if unsafe { libc::unlinkat(libc::AT_FDCWD, name.as_ptr(), flags) } != 0 {
                let error = Error::last_os_error();
                if error.raw_os_error() != Some(libc::ENOENT) {
                    return Err(format!("remove {name:?}: {error}"));
                }
            }
            Ok(())
        },
    )
}

/// When the walk makes root the owner of a folder, with full access.
#[derive(Clone, Copy, PartialEq)]
enum Take {
    Never,
    /// Only when root cannot open the folder or go into it.
    WhenDenied,
    Always,
}

/// A folder that the walk is in, with the entries that it did not visit yet.
struct Frame {
    name: CString,
    /// The folder that holds this one: the walk checks that `..` is still
    /// that folder, so a folder that moves during the walk stops it.
    parent: (libc::dev_t, libc::ino_t),
    /// The stat before the walk took the folder.
    stat: libc::stat,
    rest: Vec<CString>,
}

/// Visits each entry of the tree at `path`, children first, then the folder
/// itself. `visit` gets a name in the current folder and the stat of the
/// entry before the walk took it. A missing `path` is no error.
fn walk(
    path: &CStr,
    take: impl Fn(&libc::stat) -> Take,
    mut visit: impl FnMut(&CStr, &libc::stat) -> Result<(), String>,
) -> Result<(), String> {
    let bytes = path.to_bytes();
    let slash = bytes
        .iter()
        .rposition(|byte| *byte == b'/')
        .expect("an absolute path");
    let parent = CString::new(if slash == 0 {
        &b"/"[..]
    } else {
        &bytes[..slash]
    })
    .expect("no NUL");
    let base = CString::new(&bytes[slash + 1..]).expect("no NUL");
    if unsafe { libc::chdir(parent.as_ptr()) } != 0 {
        let error = Error::last_os_error();
        if error.raw_os_error() == Some(libc::ENOENT) {
            return Ok(());
        }
        return Err(format!("go into the parent of the tree: {error}"));
    }
    let mut frames: Vec<Frame> = Vec::new();
    let mut next = Some(base);
    loop {
        if let Some(name) = next.take() {
            let Some(stat) = lstat(&name)? else {
                if frames.is_empty() {
                    return Ok(());
                }
                next = frames.last_mut().and_then(|frame| frame.rest.pop());
                continue;
            };
            let parent = current_folder()?;
            if is_dir(&stat) && enter(&name, take(&stat))? {
                let rest = names()?;
                frames.push(Frame {
                    name,
                    parent,
                    stat,
                    rest,
                });
            } else {
                visit(&name, &stat)?;
                if frames.is_empty() {
                    return Ok(());
                }
            }
        } else {
            let frame = frames.pop().expect("a frame");
            if unsafe { libc::chdir(c"..".as_ptr()) } != 0 {
                return Err(format!(
                    "go up from {:?}: {}",
                    frame.name,
                    Error::last_os_error()
                ));
            }
            if current_folder()? != frame.parent {
                return Err(format!(
                    "the folder of {:?} moved during the walk",
                    frame.name
                ));
            }
            visit(&frame.name, &frame.stat)?;
            if frames.is_empty() {
                return Ok(());
            }
        }
        next = frames.last_mut().and_then(|frame| frame.rest.pop());
    }
}

/// Goes into the folder `name`. It returns false when root cannot go in and
/// `take` does not let the walk take the folder.
fn enter(name: &CStr, take: Take) -> Result<bool, String> {
    if take == Take::Always {
        take_folder(name)?;
    }
    match go_into(name) {
        Ok(()) => Ok(true),
        Err(error) if error.raw_os_error() == Some(libc::EACCES) => {
            if take == Take::Never {
                return Ok(false);
            }
            take_folder(name)?;
            go_into(name)
                .map(|()| true)
                .map_err(|e| format!("go into {name:?}: {e}"))
        }
        Err(error) => Err(format!("go into {name:?}: {error}")),
    }
}

/// Makes root the owner of the folder, with full access for root. It acts
/// on a descriptor that it opened with `O_NOFOLLOW`, never on a name that a
/// symlink could replace, and it drops the setuid, setgid and sticky bits.
fn take_folder(name: &CStr) -> Result<(), String> {
    let fd = unsafe {
        libc::openat(
            libc::AT_FDCWD,
            name.as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(format!("open {name:?}: {}", Error::last_os_error()));
    }
    let taken = (|| {
        if unsafe { libc::fchownat(fd, c"".as_ptr(), 0, 0, libc::AT_EMPTY_PATH) } != 0 {
            return Err(format!("chown {name:?}: {}", Error::last_os_error()));
        }
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut stat) } != 0 {
            return Err(format!("stat {name:?}: {}", Error::last_os_error()));
        }
        // An O_PATH descriptor takes no fchmod: its /proc link names the
        // same folder, not a path that can change.
        let link = CString::new(format!("/proc/self/fd/{fd}")).expect("no NUL");
        if unsafe { libc::chmod(link.as_ptr(), (stat.st_mode & 0o777) | 0o700) } != 0 {
            return Err(format!("chmod {name:?}: {}", Error::last_os_error()));
        }
        Ok(())
    })();
    unsafe { libc::close(fd) };
    taken
}

/// The device and inode of the current folder. `AT_EMPTY_PATH` reads the
/// current folder itself, with no lookup, so it needs no permission on it.
fn current_folder() -> Result<(libc::dev_t, libc::ino_t), String> {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(libc::AT_FDCWD, c"".as_ptr(), &mut stat, libc::AT_EMPTY_PATH) } != 0 {
        return Err(format!(
            "stat the current folder: {}",
            Error::last_os_error()
        ));
    }
    Ok((stat.st_dev, stat.st_ino))
}

/// Opens the folder `name` with no symlink followed, and makes it the
/// current folder.
fn go_into(name: &CStr) -> Result<(), Error> {
    let fd = unsafe {
        libc::openat(
            libc::AT_FDCWD,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(Error::last_os_error());
    }
    let changed = unsafe { libc::fchdir(fd) };
    let error = Error::last_os_error();
    unsafe { libc::close(fd) };
    if changed != 0 { Err(error) } else { Ok(()) }
}

/// The names in the current folder.
fn names() -> Result<Vec<CString>, String> {
    std::fs::read_dir(".")
        .and_then(|entries| {
            entries
                .map(|entry| {
                    entry.map(|entry| {
                        CString::new(entry.file_name().as_bytes()).expect("no NUL in a name")
                    })
                })
                .collect()
        })
        .map_err(|e| format!("list a folder: {e}"))
}

/// The stat of `name` in the current folder, with no symlink followed.
/// `None` when it is gone.
fn lstat(name: &CStr) -> Result<Option<libc::stat>, String> {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe {
        libc::fstatat(
            libc::AT_FDCWD,
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        let error = Error::last_os_error();
        if error.raw_os_error() == Some(libc::ENOENT) {
            return Ok(None);
        }
        return Err(format!("stat {name:?}: {error}"));
    }
    Ok(Some(stat))
}

fn chown(name: &CStr, uid: u32) -> Result<(), String> {
    if unsafe {
        libc::fchownat(
            libc::AT_FDCWD,
            name.as_ptr(),
            uid,
            uid,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(format!("chown {name:?}: {}", Error::last_os_error()));
    }
    Ok(())
}

fn is_dir(stat: &libc::stat) -> bool {
    stat.st_mode & libc::S_IFMT == libc::S_IFDIR
}
