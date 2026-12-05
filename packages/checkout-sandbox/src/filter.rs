//! The seccomp filter of a job (ADR-079, decision 5), as a classic BPF
//! program. The builder is portable, so the host tests check the program of
//! each architecture.

/// One BPF instruction (`struct sock_filter`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct Instruction {
    pub code: u16,
    pub jt: u8,
    pub jf: u8,
    pub k: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arch {
    X86_64,
    Aarch64,
}

impl Arch {
    #[cfg(target_arch = "x86_64")]
    pub const NATIVE: Arch = Arch::X86_64;
    #[cfg(target_arch = "aarch64")]
    pub const NATIVE: Arch = Arch::Aarch64;

    /// The `AUDIT_ARCH_*` value of `seccomp_data.arch`.
    pub fn audit(self) -> u32 {
        match self {
            Arch::X86_64 => 0xC000_003E,
            Arch::Aarch64 => 0xC000_00B7,
        }
    }
}

// BPF opcodes.
// BPF_LD | BPF_W | BPF_ABS
const LD_W_ABS: u16 = 0x20;
const JMP_JEQ_K: u16 = 0x15;
const JMP_JGE_K: u16 = 0x35;
const ALU_AND_K: u16 = 0x54;
const RET_K: u16 = 0x06;

// seccomp return values.
pub const RET_KILL_PROCESS: u32 = 0x8000_0000;
pub const RET_ERRNO: u32 = 0x0005_0000;
pub const RET_ALLOW: u32 = 0x7fff_0000;

// Offsets in `struct seccomp_data` (little endian: the low word of an
// argument comes first).
const OFFSET_NR: u32 = 0;
const OFFSET_ARCH: u32 = 4;
/// The low word of argument `n` is at `16 + 8 * n`.
const fn arg_low(n: u32) -> u32 {
    16 + 8 * n
}

pub const EPERM: u32 = 1;
pub const EACCES: u32 = 13;
pub const ENOSYS: u32 = 38;

/// On x86_64, an x32 system call sets this bit of the number.
const X32_SYSCALL_BIT: u32 = 0x4000_0000;

/// What the filter does with a system call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rule {
    /// Refuse each call with this errno.
    Always(u32),
    /// Refuse the call with EACCES when its first argument (the address
    /// family) is not AF_UNIX, or its second argument (the type) is not
    /// SOCK_STREAM with at most SOCK_NONBLOCK and SOCK_CLOEXEC.
    UnixStreamOnly,
    /// Refuse the call with EPERM when its first argument (the flags) has a
    /// namespace flag.
    NoNamespaceFlags,
    /// Refuse the call with EPERM when its flags argument (the index) has
    /// O_TRUNC with an access mode other than O_WRONLY or O_RDWR. Landlock
    /// below ABI 3 checks only the access mode, so such an open could empty a
    /// file with only the read right (O_RDONLY) or no right (access mode 3).
    NoTruncWithoutWrite(u32),
}

/// The refused system calls, with their numbers on x86_64 and aarch64 (None:
/// the architecture has no such call).
const RULES: &[(&str, Option<u32>, Option<u32>, Rule)] = &[
    // No job makes a socket: a socket of a path or an abstract name could
    // reach a socket of another job or of the server. A connected stream
    // pair of the job itself stays: a datagram end could send to, or
    // connect to, another socket.
    ("socket", Some(41), Some(198), Rule::Always(EACCES)),
    ("socketpair", Some(53), Some(199), Rule::UnixStreamOnly),
    // No job makes a memfd: a page of a memfd that no process maps is in no
    // RSS and on no folder that the memory watch counts, so a job could hold
    // memory past its limit.
    ("memfd_create", Some(319), Some(279), Rule::Always(EACCES)),
    ("memfd_secret", Some(447), Some(447), Rule::Always(EACCES)),
    ("io_uring_setup", Some(425), Some(425), Rule::Always(ENOSYS)),
    ("io_uring_enter", Some(426), Some(426), Rule::Always(ENOSYS)),
    (
        "io_uring_register",
        Some(427),
        Some(427),
        Rule::Always(ENOSYS),
    ),
    ("ptrace", Some(101), Some(117), Rule::Always(EPERM)),
    (
        "process_vm_readv",
        Some(310),
        Some(270),
        Rule::Always(EPERM),
    ),
    (
        "process_vm_writev",
        Some(311),
        Some(271),
        Rule::Always(EPERM),
    ),
    ("bpf", Some(321), Some(280), Rule::Always(EPERM)),
    ("perf_event_open", Some(298), Some(241), Rule::Always(EPERM)),
    ("userfaultfd", Some(323), Some(282), Rule::Always(EPERM)),
    ("keyctl", Some(250), Some(219), Rule::Always(EPERM)),
    ("add_key", Some(248), Some(217), Rule::Always(EPERM)),
    ("request_key", Some(249), Some(218), Rule::Always(EPERM)),
    ("shmget", Some(29), Some(194), Rule::Always(EPERM)),
    ("shmat", Some(30), Some(196), Rule::Always(EPERM)),
    ("shmctl", Some(31), Some(195), Rule::Always(EPERM)),
    ("msgget", Some(68), Some(186), Rule::Always(EPERM)),
    ("msgsnd", Some(69), Some(189), Rule::Always(EPERM)),
    ("msgrcv", Some(70), Some(188), Rule::Always(EPERM)),
    ("msgctl", Some(71), Some(187), Rule::Always(EPERM)),
    ("semget", Some(64), Some(190), Rule::Always(EPERM)),
    ("semop", Some(65), Some(193), Rule::Always(EPERM)),
    ("semtimedop", Some(220), Some(192), Rule::Always(EPERM)),
    ("semctl", Some(66), Some(191), Rule::Always(EPERM)),
    ("mq_open", Some(240), Some(180), Rule::Always(EPERM)),
    ("mq_unlink", Some(241), Some(181), Rule::Always(EPERM)),
    ("truncate", Some(76), Some(45), Rule::Always(EPERM)),
    ("open", Some(2), None, Rule::NoTruncWithoutWrite(1)),
    ("openat", Some(257), Some(56), Rule::NoTruncWithoutWrite(2)),
    // ENOSYS: the flags of openat2 are in memory, which the filter cannot
    // read. The C library opens files with openat.
    ("openat2", Some(437), Some(437), Rule::Always(ENOSYS)),
    ("unshare", Some(272), Some(97), Rule::Always(EPERM)),
    ("setns", Some(308), Some(268), Rule::Always(EPERM)),
    ("mount", Some(165), Some(40), Rule::Always(EPERM)),
    ("umount2", Some(166), Some(39), Rule::Always(EPERM)),
    ("pivot_root", Some(155), Some(41), Rule::Always(EPERM)),
    ("open_tree", Some(428), Some(428), Rule::Always(EPERM)),
    ("move_mount", Some(429), Some(429), Rule::Always(EPERM)),
    ("fsopen", Some(430), Some(430), Rule::Always(EPERM)),
    ("fsconfig", Some(431), Some(431), Rule::Always(EPERM)),
    ("fsmount", Some(432), Some(432), Rule::Always(EPERM)),
    ("fspick", Some(433), Some(433), Rule::Always(EPERM)),
    ("mount_setattr", Some(442), Some(442), Rule::Always(EPERM)),
    ("clone", Some(56), Some(220), Rule::NoNamespaceFlags),
    // ENOSYS, so that the C library falls back to `clone`, whose flags the
    // filter can read.
    ("clone3", Some(435), Some(435), Rule::Always(ENOSYS)),
    ("inotify_init", Some(253), None, Rule::Always(ENOSYS)),
    ("inotify_init1", Some(294), Some(26), Rule::Always(ENOSYS)),
    ("fanotify_init", Some(300), Some(262), Rule::Always(ENOSYS)),
];

/// The refused calls of an architecture, with their numbers.
fn numbered(arch: Arch) -> impl Iterator<Item = (&'static str, u32, Rule)> {
    RULES
        .iter()
        .filter_map(move |(name, x86_64, aarch64, rule)| {
            match arch {
                Arch::X86_64 => *x86_64,
                Arch::Aarch64 => *aarch64,
            }
            .map(|nr| (*name, nr, *rule))
        })
}

fn stmt(code: u16, k: u32) -> Instruction {
    Instruction {
        code,
        jt: 0,
        jf: 0,
        k,
    }
}

fn jump(code: u16, k: u32, jt: u8, jf: u8) -> Instruction {
    Instruction { code, jt, jf, k }
}

/// The filter program of an architecture.
pub fn program(arch: Arch) -> Vec<Instruction> {
    let mut p = vec![
        stmt(LD_W_ABS, OFFSET_ARCH),
        jump(JMP_JEQ_K, arch.audit(), 1, 0),
        stmt(RET_K, RET_KILL_PROCESS),
        stmt(LD_W_ABS, OFFSET_NR),
    ];
    if arch == Arch::X86_64 {
        p.push(jump(JMP_JGE_K, X32_SYSCALL_BIT, 0, 1));
        p.push(stmt(RET_K, RET_KILL_PROCESS));
    }
    for (_, nr, rule) in numbered(arch) {
        // Each block ends in a return, so the accumulator holds the number
        // again at the next block.
        let block: Vec<Instruction> = match rule {
            Rule::Always(errno) => vec![stmt(RET_K, RET_ERRNO | errno)],
            Rule::UnixStreamOnly => vec![
                stmt(LD_W_ABS, arg_low(0)),
                jump(JMP_JEQ_K, 1 /* AF_UNIX */, 0, 4),
                stmt(LD_W_ABS, arg_low(1)),
                // All bits but SOCK_NONBLOCK and SOCK_CLOEXEC, on x86_64
                // and aarch64.
                stmt(ALU_AND_K, !(0o4000 | 0o2000000)),
                jump(JMP_JEQ_K, 1 /* SOCK_STREAM */, 0, 1),
                stmt(RET_K, RET_ALLOW),
                stmt(RET_K, RET_ERRNO | EACCES),
            ],
            Rule::NoNamespaceFlags => vec![
                stmt(LD_W_ABS, arg_low(0)),
                // CLONE_NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID
                // and NEWNET.
                stmt(ALU_AND_K, 0x7E02_0000),
                jump(JMP_JEQ_K, 0, 0, 1),
                stmt(RET_K, RET_ALLOW),
                stmt(RET_K, RET_ERRNO | EPERM),
            ],
            Rule::NoTruncWithoutWrite(index) => vec![
                stmt(LD_W_ABS, arg_low(index)),
                // O_TRUNC (0o1000) and O_ACCMODE (3), on x86_64 and aarch64.
                stmt(ALU_AND_K, 0o1003),
                jump(JMP_JEQ_K, 0o1003, 1, 0),
                jump(JMP_JEQ_K, 0o1000 /* O_RDONLY */, 0, 1),
                stmt(RET_K, RET_ERRNO | EPERM),
                stmt(RET_K, RET_ALLOW),
            ],
        };
        p.push(jump(JMP_JEQ_K, nr, 0, block.len() as u8));
        p.extend(block);
    }
    p.push(stmt(RET_K, RET_ALLOW));
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs a program on one system call, as the kernel does.
    fn eval(program: &[Instruction], arch: u32, nr: u32, arg0: u64) -> u32 {
        eval_args(program, arch, nr, [arg0, 0, 0])
    }

    fn eval_args(program: &[Instruction], arch: u32, nr: u32, args: [u64; 3]) -> u32 {
        let mut data = [0u8; 64];
        data[0..4].copy_from_slice(&nr.to_le_bytes());
        data[4..8].copy_from_slice(&arch.to_le_bytes());
        for (n, arg) in args.iter().enumerate() {
            data[16 + 8 * n..24 + 8 * n].copy_from_slice(&arg.to_le_bytes());
        }
        let (mut pc, mut a) = (0usize, 0u32);
        loop {
            let i = program[pc];
            pc += 1;
            match i.code {
                LD_W_ABS => {
                    let at = i.k as usize;
                    a = u32::from_le_bytes(data[at..at + 4].try_into().unwrap());
                }
                ALU_AND_K => a &= i.k,
                JMP_JEQ_K => pc += if a == i.k { i.jt } else { i.jf } as usize,
                JMP_JGE_K => pc += if a >= i.k { i.jt } else { i.jf } as usize,
                RET_K => return i.k,
                other => panic!("unknown opcode {other:#x}"),
            }
        }
    }

    const X86_64: u32 = 0xC000_003E;
    const AARCH64: u32 = 0xC000_00B7;
    const I386: u32 = 0x4000_0003;

    // The expected numbers come from the kernel tables
    // (arch/x86/entry/syscalls/syscall_64.tbl and
    // include/uapi/asm-generic/unistd.h), not from RULES.
    #[test]
    fn x86_64_refuses_each_socket_and_allows_only_a_unix_stream_socketpair() {
        let p = program(Arch::X86_64);
        assert_eq!(eval(&p, X86_64, 41, 2), RET_ERRNO | EACCES); // socket(AF_INET)
        assert_eq!(eval(&p, X86_64, 41, 10), RET_ERRNO | EACCES); // socket(AF_INET6)
        assert_eq!(eval(&p, X86_64, 41, 16), RET_ERRNO | EACCES); // socket(AF_NETLINK)
        assert_eq!(eval(&p, X86_64, 41, 40), RET_ERRNO | EACCES); // socket(AF_VSOCK)
        assert_eq!(eval(&p, X86_64, 41, 1), RET_ERRNO | EACCES); // socket(AF_UNIX)
        assert_eq!(eval(&p, X86_64, 53, 2), RET_ERRNO | EACCES); // socketpair(AF_INET)
        assert_stream_pairs_only(&p, X86_64, 53);
        // The high word of the family does not hide an inet family.
        assert_eq!(eval(&p, X86_64, 41, (1 << 32) | 2), RET_ERRNO | EACCES);
    }

    #[test]
    fn aarch64_refuses_each_socket_and_allows_only_a_unix_stream_socketpair() {
        let p = program(Arch::Aarch64);
        assert_eq!(eval(&p, AARCH64, 198, 2), RET_ERRNO | EACCES);
        assert_eq!(eval(&p, AARCH64, 198, 1), RET_ERRNO | EACCES);
        assert_eq!(eval(&p, AARCH64, 199, 10), RET_ERRNO | EACCES);
        assert_stream_pairs_only(&p, AARCH64, 199);
    }

    /// A datagram end of a pair can send to, or connect to, another socket.
    /// A stream end is connected and stays so.
    fn assert_stream_pairs_only(p: &[Instruction], arch: u32, nr: u32) {
        let pair = |kind: u64| eval_args(p, arch, nr, [1 /* AF_UNIX */, kind, 0]);
        assert_eq!(pair(1), RET_ALLOW); // SOCK_STREAM
        assert_eq!(pair(1 | 0o4000 | 0o2000000), RET_ALLOW); // | SOCK_NONBLOCK | SOCK_CLOEXEC
        assert_eq!(pair(2), RET_ERRNO | EACCES); // SOCK_DGRAM
        assert_eq!(pair(2 | 0o2000000), RET_ERRNO | EACCES);
        assert_eq!(pair(3), RET_ERRNO | EACCES); // SOCK_RAW
        assert_eq!(pair(5), RET_ERRNO | EACCES); // SOCK_SEQPACKET
        assert_eq!(pair(1 | 0x10), RET_ERRNO | EACCES); // an unknown bit
    }

    #[test]
    fn a_foreign_architecture_and_an_x32_call_kill_the_process() {
        let p = program(Arch::X86_64);
        assert_eq!(eval(&p, I386, 102, 0), RET_KILL_PROCESS); // i386 socketcall
        assert_eq!(eval(&p, X86_64, X32_SYSCALL_BIT | 41, 2), RET_KILL_PROCESS);
        assert_eq!(
            eval(&program(Arch::Aarch64), X86_64, 0, 0),
            RET_KILL_PROCESS
        );
    }

    #[test]
    fn clone_with_a_namespace_flag_is_refused_and_clone3_is_enosys() {
        for (arch, audit, clone) in [(Arch::X86_64, X86_64, 56), (Arch::Aarch64, AARCH64, 220)] {
            let p = program(arch);
            assert_eq!(eval(&p, audit, clone, 0x0001_1200 | 17), RET_ALLOW); // fork-like flags
            assert_eq!(eval(&p, audit, clone, 0x1000_0000), RET_ERRNO | EPERM); // CLONE_NEWUSER
            assert_eq!(eval(&p, audit, clone, 0x4000_0000), RET_ERRNO | EPERM); // CLONE_NEWNET
            assert_eq!(eval(&p, audit, clone, 0x0002_0000), RET_ERRNO | EPERM); // CLONE_NEWNS
            assert_eq!(eval(&p, audit, 435, 0), RET_ERRNO | ENOSYS); // clone3
        }
    }

    #[test]
    fn the_other_refused_calls_get_their_errno() {
        let p = program(Arch::X86_64);
        assert_eq!(eval(&p, X86_64, 425, 0), RET_ERRNO | ENOSYS); // io_uring_setup
        assert_eq!(eval(&p, X86_64, 101, 0), RET_ERRNO | EPERM); // ptrace
        assert_eq!(eval(&p, X86_64, 29, 0), RET_ERRNO | EPERM); // shmget
        assert_eq!(eval(&p, X86_64, 76, 0), RET_ERRNO | EPERM); // truncate
        assert_eq!(eval(&p, X86_64, 272, 0), RET_ERRNO | EPERM); // unshare
        assert_eq!(eval(&p, X86_64, 253, 0), RET_ERRNO | ENOSYS); // inotify_init
        assert_eq!(eval(&p, X86_64, 319, 0), RET_ERRNO | EACCES); // memfd_create
        assert_eq!(eval(&p, X86_64, 447, 0), RET_ERRNO | EACCES); // memfd_secret
        let p = program(Arch::Aarch64);
        assert_eq!(eval(&p, AARCH64, 26, 0), RET_ERRNO | ENOSYS); // inotify_init1
        assert_eq!(eval(&p, AARCH64, 97, 0), RET_ERRNO | EPERM); // unshare
        assert_eq!(eval(&p, AARCH64, 117, 0), RET_ERRNO | EPERM); // ptrace
        assert_eq!(eval(&p, AARCH64, 279, 0), RET_ERRNO | EACCES); // memfd_create
        assert_eq!(eval(&p, AARCH64, 447, 0), RET_ERRNO | EACCES); // memfd_secret
    }

    #[test]
    fn an_open_that_truncates_without_a_write_access_mode_is_refused() {
        const O_TRUNC: u64 = 0o1000;
        for (arch, audit, openat) in [(Arch::X86_64, X86_64, 257), (Arch::Aarch64, AARCH64, 56)] {
            let p = program(arch);
            let at = |flags| eval_args(&p, audit, openat, [0, 0, flags]);
            assert_eq!(at(3 | O_TRUNC), RET_ERRNO | EPERM);
            assert_eq!(at(O_TRUNC), RET_ERRNO | EPERM); // O_RDONLY
            assert_eq!(at(O_TRUNC | 0o100), RET_ERRNO | EPERM); // O_RDONLY | O_CREAT
            assert_eq!(at(1 | O_TRUNC), RET_ALLOW); // O_WRONLY: Landlock checks it
            assert_eq!(at(2 | O_TRUNC | 0o100), RET_ALLOW); // O_RDWR | O_CREAT
            assert_eq!(at(3), RET_ALLOW); // access mode 3 without O_TRUNC
            assert_eq!(at(0), RET_ALLOW);
            assert_eq!(eval(&p, audit, 437, 0), RET_ERRNO | ENOSYS); // openat2
        }
        let p = program(Arch::X86_64);
        assert_eq!(
            eval_args(&p, X86_64, 2, [0, 3 | O_TRUNC, 0]),
            RET_ERRNO | EPERM
        ); // open
        assert_eq!(eval_args(&p, X86_64, 2, [0, 1 | O_TRUNC, 0]), RET_ALLOW);
    }

    #[test]
    fn other_calls_are_allowed() {
        assert_eq!(eval(&program(Arch::X86_64), X86_64, 0, 0), RET_ALLOW); // read
        assert_eq!(eval(&program(Arch::X86_64), X86_64, 77, 0), RET_ALLOW); // ftruncate
        assert_eq!(eval(&program(Arch::Aarch64), AARCH64, 63, 0), RET_ALLOW); // read
        assert_eq!(eval(&program(Arch::Aarch64), AARCH64, 444, 0), RET_ALLOW); // landlock_create_ruleset
    }

    /// The table matches the C library of the build target.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_numbers_match_the_c_library() {
        let libc_number = |name: &str| -> Option<libc::c_long> {
            Some(match name {
                "socket" => libc::SYS_socket,
                "socketpair" => libc::SYS_socketpair,
                "memfd_create" => libc::SYS_memfd_create,
                "memfd_secret" => libc::SYS_memfd_secret,
                "io_uring_setup" => libc::SYS_io_uring_setup,
                "io_uring_enter" => libc::SYS_io_uring_enter,
                "io_uring_register" => libc::SYS_io_uring_register,
                "ptrace" => libc::SYS_ptrace,
                "process_vm_readv" => libc::SYS_process_vm_readv,
                "process_vm_writev" => libc::SYS_process_vm_writev,
                "bpf" => libc::SYS_bpf,
                "perf_event_open" => libc::SYS_perf_event_open,
                "userfaultfd" => libc::SYS_userfaultfd,
                "keyctl" => libc::SYS_keyctl,
                "add_key" => libc::SYS_add_key,
                "request_key" => libc::SYS_request_key,
                "shmget" => libc::SYS_shmget,
                "shmat" => libc::SYS_shmat,
                "shmctl" => libc::SYS_shmctl,
                "msgget" => libc::SYS_msgget,
                "msgsnd" => libc::SYS_msgsnd,
                "msgrcv" => libc::SYS_msgrcv,
                "msgctl" => libc::SYS_msgctl,
                "semget" => libc::SYS_semget,
                "semop" => libc::SYS_semop,
                "semtimedop" => libc::SYS_semtimedop,
                "semctl" => libc::SYS_semctl,
                "mq_open" => libc::SYS_mq_open,
                "mq_unlink" => libc::SYS_mq_unlink,
                "truncate" => libc::SYS_truncate,
                #[cfg(target_arch = "x86_64")]
                "open" => libc::SYS_open,
                "openat" => libc::SYS_openat,
                "openat2" => libc::SYS_openat2,
                "unshare" => libc::SYS_unshare,
                "setns" => libc::SYS_setns,
                "mount" => libc::SYS_mount,
                "umount2" => libc::SYS_umount2,
                "pivot_root" => libc::SYS_pivot_root,
                "open_tree" => libc::SYS_open_tree,
                "move_mount" => libc::SYS_move_mount,
                "fsopen" => libc::SYS_fsopen,
                "fsconfig" => libc::SYS_fsconfig,
                "fsmount" => libc::SYS_fsmount,
                "fspick" => libc::SYS_fspick,
                "mount_setattr" => libc::SYS_mount_setattr,
                "clone" => libc::SYS_clone,
                "clone3" => libc::SYS_clone3,
                #[cfg(target_arch = "x86_64")]
                "inotify_init" => libc::SYS_inotify_init,
                "inotify_init1" => libc::SYS_inotify_init1,
                "fanotify_init" => libc::SYS_fanotify_init,
                _ => return None,
            })
        };
        for (name, nr, _) in numbered(Arch::NATIVE) {
            assert_eq!(libc_number(name), Some(nr as libc::c_long), "{name}");
        }
    }
}
