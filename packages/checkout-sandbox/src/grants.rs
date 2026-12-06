//! The grants of one job: the job uid and the paths that the job may use.
//!
//! The broker writes them to file descriptor 3 of `checkout-sandbox run`, one
//! grant on each line, and closes the pipe. Tenant paths never go into argv
//! (ADR-079, decision 7).
//!
//! ```text
//! uid 100000
//! group 2000001
//! read /data/repo-cache/<scope name>/checkouts/default
//! write /data/indexer-cache/<scope name>/cache
//! scratch /dev/shm
//! env PATH=/usr/local/bin:/usr/bin:/bin
//! ```
//!
//! - `uid`: the job uid, also the job gid. It is required, from 100000 (no
//!   user or group of the image), and below the reaper uids.
//! - `group`: the scope gid of the repository (CTX-1893), the one
//!   supplementary group of the job. It is required, from 2000000. Only a job
//!   of the scope can pass through its folders (`root:<gid> 0710`), so a job
//!   cannot `stat` or `readlink` a path of another scope.
//! - `read`: read and execute below this path.
//! - `write`: read, write, make and remove below this path, but no FIFO,
//!   device or UNIX socket file. A job makes no socket at all (`filter.rs`).
//! - `scratch`: [`SCRATCH_DIR`], a folder that all jobs of the container
//!   share, with the few rights that the wrapper gives it (CTX-1928). It is
//!   given once. Only the SCIP job uid ([`SCRATCH_JOB_UID`]) gets it, so the
//!   wrapper itself keeps the rule that only one SCIP job uses the folder at
//!   a time. The wrapper starts the job only when the folder is empty. The
//!   reaper removes each entry of the job uid in this folder before the uid
//!   is free again.
//! - `env`: a `NAME=value` variable of the job. The job gets only these
//!   variables, never the env of the broker.
//!
//! `uid` and `group` are given once. No grant holds a carriage return or a
//! NUL byte: a path or a value can come from repository content.

use std::path::PathBuf;

/// The reaper uid of a job uid is the job uid plus this offset. A job uid
/// is below the offset, so no job uid is the reaper uid of another job, and
/// the reaper can signal only the processes of its job (ADR-079, decision 2).
pub const REAPER_UID_OFFSET: u32 = 1_000_000;

/// The scope gids: above the job uids and the reaper uids, so that no scope
/// gid is the gid of a job or of a reaper.
pub const SCOPE_GIDS: std::ops::RangeInclusive<u32> = 2_000_000..=2_147_483_647;

/// The one folder that a `scratch` grant can name. scip-clang makes its
/// worker queues in `/dev/shm`, a fixed path that no setting moves (ADR-079,
/// decision 6). `/tmp` is not a scratch folder: the MSBuild build host of
/// scip-dotnet needs a socket there, and a job makes no socket (`filter.rs`).
pub const SCRATCH_DIR: &str = "/dev/shm";

/// The one job uid that can get the scratch grant: the one uid of the SCIP
/// part of the job uid pool (`JOB_UID_PARTS.scip` in codesearch). Only one
/// job of this uid runs at a time, so no two jobs share the scratch folder.
pub const SCRATCH_JOB_UID: u32 = 100_000;

#[derive(Debug, PartialEq, Eq)]
pub struct Grants {
    pub uid: u32,
    pub group: u32,
    pub read: Vec<PathBuf>,
    pub write: Vec<PathBuf>,
    pub scratch: bool,
    pub env: Vec<(String, String)>,
}

/// Whether `id` is a job uid or gid. A job id is from 100000, so that no
/// user or group of the image has it, and below the range of the reaper uids.
pub fn is_job_id(id: u32) -> bool {
    (100_000..REAPER_UID_OFFSET).contains(&id)
}

/// The reaper uid of a job uid.
pub fn reaper_uid(job_uid: u32) -> Result<u32, String> {
    if !is_job_id(job_uid) {
        return Err(format!(
            "the job uid {job_uid} must be from 100000 and below {REAPER_UID_OFFSET}"
        ));
    }
    Ok(job_uid + REAPER_UID_OFFSET)
}

pub fn parse(text: &str) -> Result<Grants, String> {
    let mut uid = None;
    let mut group = None;
    let (mut read, mut write, mut env) = (Vec::new(), Vec::new(), Vec::new());
    let mut scratch = false;
    // A path or an env value can come from repository content, so a grant
    // must hold no control character that could split or end a line.
    if text.contains(['\r', '\0']) {
        return Err("the grants hold a control character (CR or NUL)".into());
    }
    for (index, line) in text.split('\n').enumerate() {
        if line.is_empty() {
            continue;
        }
        let at = || format!("grant line {}", index + 1);
        let (key, value) = line
            .split_once(' ')
            .ok_or_else(|| format!("{}: no value", at()))?;
        match key {
            "uid" => {
                if uid.is_some() {
                    return Err(format!("{}: a second uid line", at()));
                }
                let number = value.parse::<u32>();
                uid = Some(number.map_err(|_| format!("{}: {value:?} is not a number", at()))?);
            }
            "group" => {
                if group.is_some() {
                    return Err(format!("{}: a second group line", at()));
                }
                let number = value
                    .parse::<u32>()
                    .map_err(|_| format!("{}: {value:?} is not a number", at()))?;
                if !SCOPE_GIDS.contains(&number) {
                    return Err(format!(
                        "{}: the group {number} must be from {} to {}",
                        at(),
                        SCOPE_GIDS.start(),
                        SCOPE_GIDS.end()
                    ));
                }
                group = Some(number);
            }
            "read" => read.push(path(value).map_err(|e| format!("{}: {e}", at()))?),
            "write" => write.push(path(value).map_err(|e| format!("{}: {e}", at()))?),
            "scratch" => {
                if value != SCRATCH_DIR {
                    return Err(format!(
                        "{}: the scratch folder is {SCRATCH_DIR}, not {value:?}",
                        at()
                    ));
                }
                if scratch {
                    return Err(format!("{}: a second scratch line", at()));
                }
                scratch = true;
            }
            "env" => env.push(variable(value).map_err(|e| format!("{}: {e}", at()))?),
            _ => return Err(format!("{}: unknown grant {key:?}", at())),
        }
    }
    let uid = uid.ok_or("the grants have no uid")?;
    reaper_uid(uid)?;
    if scratch && uid != SCRATCH_JOB_UID {
        return Err(format!(
            "only the SCIP job uid {SCRATCH_JOB_UID} gets the scratch grant, not the uid {uid}"
        ));
    }
    let group = group.ok_or("the grants have no group")?;
    Ok(Grants {
        uid,
        group,
        read,
        write,
        scratch,
        env,
    })
}

fn variable(value: &str) -> Result<(String, String), String> {
    let (name, value) = value.split_once('=').ok_or("an env grant is NAME=value")?;
    let mut chars = name.chars();
    let first = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    if !first || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(format!("{name:?} is not a variable name"));
    }
    if value.contains('\0') {
        return Err(format!("the value of {name} holds a NUL byte"));
    }
    Ok((name.to_owned(), value.to_owned()))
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
            "uid 100000\ngroup 2000001\nread /data/a/checkout\nwrite /data/a/cache\nscratch /dev/shm\nenv PATH=/usr/bin:/bin\nenv EMPTY=\n",
        )
        .unwrap();
        assert_eq!(
            grants,
            Grants {
                uid: 100000,
                group: 2000001,
                read: vec!["/data/a/checkout".into()],
                write: vec!["/data/a/cache".into()],
                scratch: true,
                env: vec![
                    ("PATH".into(), "/usr/bin:/bin".into()),
                    ("EMPTY".into(), String::new()),
                ],
            }
        );
    }

    #[test]
    fn a_scratch_grant_needs_the_scip_job_uid() {
        for uid in [100001, 100010, 100100, 160001] {
            let error =
                parse(&format!("uid {uid}\ngroup 2000001\nscratch /dev/shm\n")).unwrap_err();
            assert!(
                error.contains("only the SCIP job uid 100000 gets the scratch grant"),
                "{uid}: {error}"
            );
        }
        // The uid line can come after the scratch line.
        assert!(
            parse("scratch /dev/shm\nuid 100000\ngroup 2000001\n")
                .unwrap()
                .scratch
        );
    }

    #[test]
    fn a_scratch_grant_names_only_dev_shm_once() {
        let head = "uid 100000\ngroup 2000001\n";
        for other in ["/tmp", "/var/tmp", "/tmp/x", "/dev/shm/", "/data", "/"] {
            let error = parse(&format!("{head}scratch {other}\n")).unwrap_err();
            assert!(
                error.contains("the scratch folder is /dev/shm"),
                "{other}: {error}"
            );
        }
        assert!(
            parse(&format!("{head}scratch /dev/shm\nscratch /dev/shm\n"))
                .unwrap_err()
                .contains("a second scratch line")
        );
    }

    #[test]
    fn requires_a_scope_group_in_the_range_of_the_scope_gids() {
        assert!(parse("uid 100001\n").unwrap_err().contains("no group"));
        for gid in ["0", "100001", "1999999", "2147483648"] {
            assert!(
                parse(&format!("uid 100001\ngroup {gid}\n"))
                    .unwrap_err()
                    .contains("from 2000000"),
                "{gid}"
            );
        }
        assert_eq!(
            parse("uid 100001\ngroup 2147483647\n").unwrap().group,
            2_147_483_647
        );
    }

    #[test]
    fn refuses_a_second_uid_or_group_line() {
        assert!(
            parse("uid 100001\nuid 100002\ngroup 2000001\n")
                .unwrap_err()
                .contains("second uid")
        );
        assert!(
            parse("uid 100001\ngroup 2000001\nread /a\ngroup 2000002\n")
                .unwrap_err()
                .contains("second group")
        );
    }

    #[test]
    fn refuses_a_sockets_grant() {
        // No job makes a socket, so no grant gives a socket folder.
        assert!(
            parse("uid 100001\ngroup 2000001\nsockets /a\n")
                .unwrap_err()
                .contains("unknown grant")
        );
    }

    #[test]
    fn refuses_a_carriage_return_or_a_nul_byte_in_any_grant() {
        for text in [
            "uid 100001\ngroup 2000001\nread /a\r\n",
            "uid 100001\r\ngroup 2000001\n",
            "uid 100001\ngroup 2000001\nwrite /a\rb\n",
            "uid 100001\ngroup 2000001\nread /a\0b\n",
            "uid 100001\ngroup 2000001\nenv A=b\rc\n",
        ] {
            assert!(
                parse(text).unwrap_err().contains("control character"),
                "{text:?}"
            );
        }
    }

    #[test]
    fn refuses_root_a_reaper_uid_and_a_missing_uid() {
        assert!(parse("uid 0\n").unwrap_err().contains("from 100000"));
        assert!(parse("uid 42\n").unwrap_err().contains("from 100000"));
        assert!(parse("uid 99999\n").unwrap_err().contains("from 100000"));
        assert!(parse("uid 1000000\n").unwrap_err().contains("from 100000"));
        assert!(
            parse("uid 4294967295\n")
                .unwrap_err()
                .contains("from 100000")
        );
        assert!(parse("read /a\n").unwrap_err().contains("no uid"));
        assert!(
            parse("uid 100001\ngroup 2000001\ngid 1\n")
                .unwrap_err()
                .contains("unknown")
        );
    }

    #[test]
    fn refuses_relative_paths_dot_dot_and_unknown_keys() {
        assert!(
            parse("uid 100001\nread a/b\n")
                .unwrap_err()
                .contains("absolute")
        );
        assert!(
            parse("uid 100001\nwrite /a/../b\n")
                .unwrap_err()
                .contains("..")
        );
        assert!(
            parse("uid 100001\nexec /a\n")
                .unwrap_err()
                .contains("unknown")
        );
    }

    #[test]
    fn refuses_an_env_grant_with_no_name_or_a_bad_name() {
        assert!(
            parse("uid 100001\nenv PATH\n")
                .unwrap_err()
                .contains("NAME=value")
        );
        assert!(
            parse("uid 100001\nenv =x\n")
                .unwrap_err()
                .contains("not a variable name")
        );
        assert!(
            parse("uid 100001\nenv A-B=x\n")
                .unwrap_err()
                .contains("not a variable name")
        );
        assert!(
            parse("uid 100001\nenv A=x\0y\n")
                .unwrap_err()
                .contains("NUL")
        );
    }

    #[test]
    fn the_reaper_uid_is_the_job_uid_plus_one_million() {
        assert_eq!(reaper_uid(100_000), Ok(1_100_000));
        assert_eq!(reaper_uid(160_001), Ok(1_160_001));
        assert_eq!(reaper_uid(999_999), Ok(1_999_999));
        assert!(reaper_uid(0).is_err());
        assert!(reaper_uid(99_999).is_err());
        assert!(reaper_uid(1_000_000).is_err());
    }
}
