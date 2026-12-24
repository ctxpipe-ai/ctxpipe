import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Builds the launcher `<dir>/no-landlock` with gcc and returns its path.
 * `no-landlock <program> <args…>` installs a seccomp filter that makes
 * `landlock_create_ruleset` (444 on x86_64 and arm64) fail with ENOSYS, as
 * on a kernel without Landlock, and then runs the program. The filter holds
 * for the whole process tree of the program.
 */
export function buildNoLandlockLauncher(dir: string): string {
  const launcher = join(dir, "no-landlock")
  writeFileSync(
    `${launcher}.c`,
    `#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <unistd.h>
int main(int argc, char **argv) {
  struct sock_filter f[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 444, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog p = {sizeof f / sizeof f[0], f};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p)) return 99;
  execvp(argv[1], argv + 1);
  return 98;
}
`,
  )
  const build = spawnSync("gcc", ["-o", launcher, `${launcher}.c`], {
    encoding: "utf8",
  })
  if (build.status !== 0)
    throw new Error(`gcc failed to build the launcher: ${build.stderr}`)
  return launcher
}
