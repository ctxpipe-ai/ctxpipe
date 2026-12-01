//! The grants of one job: the job uid and the paths that the job may use.
//!
//! The broker writes them to file descriptor 3 of `checkout-sandbox run`, one
//! grant on each line, and closes the pipe. Tenant paths never go into argv
//! (ADR-079, decision 7).
//!
//! ```text
//! uid 60001
//! gid 60001
//! nproc 512
//! read /data/repos/<org>/<repo>/checkouts/default
//! write /data/indexer-cache/<org>/<repo>/cache
//! sockets /data/indexer-cache/<org>/<repo>/jobs/<job>/tmp
//! ```
//!
//! - `uid`: the job uid. It is required, and it is never root.
//! - `gid`: the job gid. The default is the job uid.
//! - `nproc`: the `RLIMIT_NPROC` of the job uid. The default is 512.
//! - `read`: read and execute below this path.
//! - `write`: read, write, make and remove below this path, but no FIFO,
//!   device or UNIX socket file.
//! - `sockets`: a `write` path where the job may also make UNIX socket files.

use std::path::PathBuf;

/// The reaper uid of a job uid is the job uid plus this offset. No other
/// process uses it, so the reaper can signal only the job (ADR-079,
/// decision 2).
pub const REAPER_UID_OFFSET: u32 = 1_000_000;

const DEFAULT_NPROC: u64 = 512;

#[derive(Debug, PartialEq, Eq)]
pub struct Grants {
    pub uid: u32,
    pub gid: u32,
    pub nproc: u64,
    pub read: Vec<PathBuf>,
    pub write: Vec<PathBuf>,
    pub sockets: Vec<PathBuf>,
}

/// The reaper uid of a job uid. A job uid is never root, and the reaper uid
/// must not wrap around.
pub fn reaper_uid(job_uid: u32) -> Result<u32, String> {
    if job_uid == 0 {
        return Err("the job uid must not be 0".into());
    }
    job_uid
        .checked_add(REAPER_UID_OFFSET)
        .filter(|uid| *uid != u32::MAX)
        .ok_or_else(|| format!("the job uid {job_uid} is too large for a reaper uid"))
}

pub fn parse(text: &str) -> Result<Grants, String> {
    let mut uid = None;
    let mut gid = None;
    let mut nproc = DEFAULT_NPROC;
    let (mut read, mut write, mut sockets) = (Vec::new(), Vec::new(), Vec::new());
    for (index, line) in text.lines().enumerate() {
        if line.is_empty() {
            continue;
        }
        let at = || format!("grant line {}", index + 1);
        let (key, value) = line
            .split_once(' ')
            .ok_or_else(|| format!("{}: no value", at()))?;
        match key {
            "uid" => uid = Some(number(value).map_err(|e| format!("{}: {e}", at()))?),
            "gid" => gid = Some(number(value).map_err(|e| format!("{}: {e}", at()))?),
            "nproc" => {
                nproc = value
                    .parse::<u64>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| format!("{}: nproc must be a positive number", at()))?
            }
            "read" => read.push(path(value).map_err(|e| format!("{}: {e}", at()))?),
            "write" => write.push(path(value).map_err(|e| format!("{}: {e}", at()))?),
            "sockets" => sockets.push(path(value).map_err(|e| format!("{}: {e}", at()))?),
            _ => return Err(format!("{}: unknown grant {key:?}", at())),
        }
    }
    let uid = uid.ok_or("the grants have no uid")?;
    reaper_uid(uid)?;
    let gid = gid.unwrap_or(uid);
    if gid == 0 {
        return Err("the job gid must not be 0".into());
    }
    Ok(Grants {
        uid,
        gid,
        nproc,
        read,
        write,
        sockets,
    })
}

fn number(value: &str) -> Result<u32, String> {
    value
        .parse::<u32>()
        .map_err(|_| format!("{value:?} is not a number"))
}

fn path(value: &str) -> Result<PathBuf, String> {
    if !value.starts_with('/') {
        return Err(format!("{value:?} is not an absolute path"));
    }
    if value.split('/').any(|part| part == "..") {
        return Err(format!("{value:?} has a \"..\" part"));
    }
    Ok(PathBuf::from(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_full_grant_set() {
        let grants = parse(
            "uid 60001\ngid 60002\nnproc 64\nread /data/a/checkout\nwrite /data/a/cache\nsockets /data/a/job/tmp\n",
        )
        .unwrap();
        assert_eq!(
            grants,
            Grants {
                uid: 60001,
                gid: 60002,
                nproc: 64,
                read: vec!["/data/a/checkout".into()],
                write: vec!["/data/a/cache".into()],
                sockets: vec!["/data/a/job/tmp".into()],
            }
        );
    }

    #[test]
    fn the_gid_defaults_to_the_uid_and_nproc_to_512() {
        let grants = parse("uid 60001\n").unwrap();
        assert_eq!((grants.gid, grants.nproc), (60001, 512));
    }

    #[test]
    fn refuses_root_and_a_missing_uid() {
        assert!(parse("uid 0\n").unwrap_err().contains("must not be 0"));
        assert!(parse("uid 60001\ngid 0\n").unwrap_err().contains("gid"));
        assert!(parse("read /a\n").unwrap_err().contains("no uid"));
    }

    #[test]
    fn refuses_relative_paths_dot_dot_and_unknown_keys() {
        assert!(parse("uid 1\nread a/b\n").unwrap_err().contains("absolute"));
        assert!(parse("uid 1\nwrite /a/../b\n").unwrap_err().contains(".."));
        assert!(parse("uid 1\nexec /a\n").unwrap_err().contains("unknown"));
        assert!(parse("uid 1\nnproc 0\n").unwrap_err().contains("positive"));
    }

    #[test]
    fn the_reaper_uid_is_the_job_uid_plus_one_million() {
        assert_eq!(reaper_uid(60001), Ok(1_060_001));
        assert!(reaper_uid(0).is_err());
        assert!(reaper_uid(u32::MAX - 1_000_000).is_err());
        assert!(reaper_uid(u32::MAX - 1_000_001).is_ok());
    }
}
