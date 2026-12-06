/**
 * Makes the runner process not dumpable (`prctl(PR_SET_DUMPABLE, 0)`). The
 * jobs of a run are children of the runner with the same uid, and they run
 * repository code. A process of the same uid can read the `/proc` files of a
 * dumpable process: `environ` holds the config URL, and `mem` the presigned
 * URLs of the config. For a process that is not dumpable, the
 * kernel refuses these files to each process without `CAP_SYS_PTRACE`. A job
 * is dumpable again after its `execve`, so the memory watch of the runner
 * still reads its `/proc` files.
 */
import { dlopen, FFIType } from "bun:ffi"

export function makeProcessNotDumpable(): void {
  const PR_SET_DUMPABLE = 4
  const libc = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  })
  try {
    if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0)
      throw new Error("prctl(PR_SET_DUMPABLE, 0) failed")
  } finally {
    libc.close()
  }
}
