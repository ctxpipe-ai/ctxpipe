/**
 * Restricts the runner process before any job starts. A failed call throws.
 *
 * It makes the process not dumpable (`prctl(PR_SET_DUMPABLE, 0)`). The
 * jobs of a run are children of the runner with the same uid, and they run
 * repository code. A process of the same uid can read the `/proc` files of a
 * dumpable process: `environ` holds the config URL, and `mem` the presigned
 * URLs of the config. For a process that is not dumpable, the
 * kernel refuses these files to each process without `CAP_SYS_PTRACE`. A job
 * is dumpable again after its `execve`, so the memory watch of the runner
 * still reads its `/proc` files.
 *
 * It also sets `no_new_privs` (`prctl(PR_SET_NO_NEW_PRIVS, 1)`). Each job
 * inherits it, and no process can clear it: an `execve` of a setuid or
 * setcap binary of the image gives no new privilege. So each process of a
 * job keeps the uid of the runner, and the end of a job reaches it.
 */
import { dlopen, FFIType } from "bun:ffi"

export function restrictRunnerProcess(): void {
  const PR_SET_DUMPABLE = 4
  const PR_SET_NO_NEW_PRIVS = 38
  const libc = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  })
  try {
    if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0)
      throw new Error("prctl(PR_SET_DUMPABLE, 0) failed")
    if (libc.symbols.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0)
      throw new Error("prctl(PR_SET_NO_NEW_PRIVS, 1) failed")
  } finally {
    libc.close()
  }
}
