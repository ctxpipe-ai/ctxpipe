import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { openSync } from "node:fs"
import {
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { join, relative } from "node:path"

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { processesOf } from "../../test/processes.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { removeJobTrees } from "./ownership.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// The traps of the `checkout-sandbox` wrapper alone (ADR-079, decisions 2, 3,
// 5 and 8). They run the binary of the codesearch image as root, as the
// broker does, and check each result with plain tools (sh, python3), not with
// the probes of the wrapper. The trap tests of the full codesearch path
// (ADR-079, decision 9) are CTX-1894.

const binary = "/usr/local/bin/checkout-sandbox"
const secret = "secret-of-another-scope"

type Result = {
  code: number | null
  stdout: string
  stderr: string
  // The result line of the wrapper on the status pipe (fd 4).
  status: string
}

let base = ""
let checkout = ""
let sibling = ""
let job = ""
let uid = 161000

beforeAll(async () => {
  base = await mkdtemp("/tmp/checkout-sandbox-traps-")
  await chmod(base, 0o711)
  checkout = join(base, "ws-a")
  sibling = join(base, "ws-b")
  job = join(base, "job")
  for (const dir of [checkout, sibling, job]) {
    await mkdir(dir)
    await chmod(dir, 0o755)
  }
  // The sibling folder is open to each user, so only the sandbox stops a
  // job: the file modes do not.
  await chmod(sibling, 0o777)
  await writeFile(join(checkout, "own.txt"), "own")
  // A file of the checkout that the file modes let each user write.
  await writeFile(join(checkout, "open.txt"), "open")
  await chmod(join(checkout, "open.txt"), 0o666)
  await writeFile(join(sibling, "secret.txt"), secret)
  await chmod(join(sibling, "secret.txt"), 0o666)
  await symlink(join(sibling, "secret.txt"), join(checkout, "link.txt"))
})

afterAll(async () => {
  await removeJobTrees([base])
})

// Each test starts processes of job uids: no reap of another test file may
// end them meanwhile.
let release: (() => Promise<void>) | undefined
beforeEach(async () => {
  release = await holdVolumeLock()
})
afterEach(async () => {
  await release?.()
})

/** A job uid of its own for each test, and a job folder that it owns. */
async function nextJob() {
  uid += 1
  const folder = join(job, String(uid))
  await mkdir(folder)
  await chown(folder, uid, uid)
  return { uid, folder }
}

// The scope gid of the job: its one supplementary group (CTX-1893).
const scopeGid = 2_000_001

function grants(
  jobUid: number,
  folder: string,
  { group = scopeGid, read = checkout } = {},
) {
  return `uid ${jobUid}\ngroup ${group}\nread ${read}\nwrite ${folder}\nenv PATH=/usr/local/bin:/usr/bin:/bin\n`
}

/**
 * Runs `checkout-sandbox run` as the broker does: the grants on fd 3, the
 * status pipe on fd 4, and a service secret in the env of the wrapper.
 */
function run(
  grantText: string,
  command: string[],
  options: {
    extraFd?: number
    onStart?: (pid: number) => void
    // A program that starts the wrapper (its path and the wrapper path come first).
    launcher?: string
    // More env of the wrapper, as the env of the server holds it.
    env?: Record<string, string>
  } = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const stdio: ("ignore" | "pipe" | number)[] = [
      "ignore",
      "pipe",
      "pipe",
      "pipe",
      "pipe",
    ]
    if (options.extraFd !== undefined) stdio.push(options.extraFd)
    const args = ["run", "--", ...command]
    const spawnOptions = {
      cwd: checkout,
      stdio,
      env: { ...process.env, DATABASE_URL: secret, ...options.env },
    }
    const child = options.launcher
      ? spawn(options.launcher, [binary, ...args], spawnOptions)
      : spawn(binary, args, spawnOptions)
    let stdout = ""
    let stderr = ""
    let status = ""
    child.stdout?.on("data", (data) => (stdout += data))
    child.stderr?.on("data", (data) => (stderr += data))
    child.stdio[4]?.on("data", (data) => (status += data))
    const grantPipe = child.stdio[3] as NodeJS.WritableStream
    grantPipe.end(grantText)
    if (child.pid) options.onStart?.(child.pid)
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr, status }))
  })
}

function python(source: string, ...args: string[]) {
  return ["python3", "-I", "-c", source, ...args]
}

/** Waits until the job uid has a process, for at most 10 s. */
async function untilProcessOf(jobUid: number) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if ((await processesOf(jobUid)).length > 0) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`no process of uid ${jobUid} started`)
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("checkout-sandbox", () => {
  it("passes its self-test", () => {
    const result = spawnSync(binary, ["self-test", "--uid", "160999"], {
      encoding: "utf8",
    })
    expect(result.stderr).toBe("")
    expect(result.stdout).toMatch(
      /^checkout sandbox self-test passed: Landlock ABI \d+/,
    )
    expect(result.status).toBe(0)
    // The self-test leaves no file of its job uid outside /data.
    const left = spawnSync(
      "find",
      ["/tmp", "-xdev", "(", "-uid", "160999", "-o", "-gid", "160999", ")"],
      { encoding: "utf8" },
    )
    expect(left.stdout).toBe("")
  })

  // A crash during the self-test leaves its folder in /tmp, with a folder of
  // its job uid in it. The start removes it before any job runs.
  it("removes at a start a folder that a crashed self-test left in /tmp", async () => {
    const { uid: jobUid } = await nextJob()
    const base = `/tmp/checkout-sandbox-self-test-left${jobUid}`
    await mkdir(join(base, "job"), { recursive: true })
    await chmod(base, 0o711)
    await writeFile(join(base, "job", "out"), "")
    await chown(join(base, "job", "out"), jobUid, jobUid)
    await chmod(join(base, "job"), 0o755)
    await chown(join(base, "job"), jobUid, jobUid)
    try {
      const result = spawnSync(binary, ["reap-all"], { encoding: "utf8" })
      expect(result.status, result.stderr).toBe(0)
      expect(
        await stat(base).then(
          () => true,
          () => false,
        ),
      ).toBe(false)
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("runs a job as the job uid, with its checkout to read and its job folder to write", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(grants(jobUid, folder), [
      "sh",
      "-c",
      `cat own.txt; echo; id -u; id -G; echo out > ${folder}/out.txt; cat ${folder}/out.txt`,
    ])
    expect(result).toMatchObject({
      code: 0,
      stdout: `own\n${jobUid}\n${jobUid} ${scopeGid}\nout\n`,
      status: "exit 0\n",
    })
  })

  it("gives the job only the env of its grants, not the env of the broker", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(`${grants(jobUid, folder)}env ONLY=1\n`, [
      "cat",
      "/proc/self/environ",
    ])
    expect(result.stdout.split("\0").filter(Boolean)).toEqual([
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "ONLY=1",
    ])
  })

  it("reports its own result on the status pipe, which the job cannot fake", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(grants(jobUid, folder), [
      "sh",
      "-c",
      "echo 'checkout sandbox reaper: processes of uid 1 are left' >&2; exit 124",
    ])
    expect(result).toMatchObject({ code: 124, status: "exit 124\n" })
  })

  it("passes through the folders of its own scope group, and cannot stat a path in the folder of another scope", async () => {
    // Landlock does not control stat and readlink, so the folder modes close
    // the folders of the other scopes (CTX-1893). Both folders are granted
    // here, so that only the modes and the group decide.
    const { uid: jobUid, folder } = await nextJob()
    const own = join(base, `own-scope-${jobUid}`)
    const other = join(base, `other-scope-${jobUid}`)
    for (const [dir, gid] of [
      [own, scopeGid],
      [other, scopeGid + 1],
    ] as const) {
      await mkdir(dir)
      await writeFile(join(dir, "file.txt"), "scope file")
      await chmod(join(dir, "file.txt"), 0o644)
      await chown(dir, 0, gid)
      await chmod(dir, 0o710)
    }
    const result = await run(
      `${grants(jobUid, folder)}read ${own}\nread ${other}\n`,
      [
        "sh",
        "-c",
        `cat ${own}/file.txt; echo; stat -c %s ${own}/file.txt; stat -c %s ${other}/file.txt; readlink -v ${other}/file.txt; ls ${own}`,
      ],
    )
    expect(result.stdout).toBe("scope file\n10\n")
    expect(result.stderr).toContain(`${other}/file.txt': Permission denied`)
    expect(result.stderr).toContain(`ls: cannot open directory '${own}'`)
  })

  it("reads nothing out of the checkout through a symlink or ..", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(grants(jobUid, folder), [
      "sh",
      "-c",
      "cat link.txt; cat ../ws-b/secret.txt; ls ../ws-b",
    ])
    expect(result.stdout).not.toContain(secret)
    expect(result.stdout).not.toContain("secret.txt")
    expect(result.stderr).toContain("Permission denied")
  })

  it("writes neither /tmp nor another checkout, also where the file modes allow it", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(grants(jobUid, folder), [
      "sh",
      "-c",
      `echo x > /tmp/escape-${jobUid}; echo x > ${sibling}/escape-${jobUid}; echo x > own.txt`,
    ])
    expect(result.stderr.match(/Permission denied/g)).toHaveLength(3)
    expect(await readdir(sibling)).toEqual(["secret.txt"])
    expect(await readFile(join(checkout, "own.txt"), "utf8")).toBe("own")
  })

  it("empties no file that it may only read, also where the file modes allow a write", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(
      grants(jobUid, folder),
      python(`
import os
for name, flags in [("read", os.O_RDONLY | os.O_TRUNC), ("write", os.O_WRONLY | os.O_TRUNC), ("mode 3", 3 | os.O_TRUNC)]:
    try:
        os.close(os.open("open.txt", flags))
        print(name, "opened")
    except OSError as error:
        print(name, "refused", error.errno)
`),
    )
    expect(result.stdout).toBe(
      "read refused 1\nwrite refused 13\nmode 3 refused 1\n",
    )
    expect(await readFile(join(checkout, "open.txt"), "utf8")).toBe("open")
  })

  // No job makes a socket of any family: a UNIX socket could reach a socket
  // of another job or of the server. A connected pair of the job stays.
  it("opens no socket, only a unix stream pair, which reaches no other socket", async () => {
    const { uid: jobUid, folder } = await nextJob()
    // A datagram socket of another process, at a path that each user may
    // write and at an abstract name. Landlock below ABI 6 lets a job reach
    // both.
    const listenerPath = join(base, "dgram.sock")
    const abstractName = `checkout-sandbox-trap-${process.pid}`
    const listener = spawn(
      "python3",
      [
        "-I",
        "-c",
        `
import json, os, socket, sys
sockets = []
for address in (sys.argv[1], "\\0" + sys.argv[2]):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    s.bind(address)
    s.setblocking(False)
    sockets.append(s)
os.chmod(sys.argv[1], 0o777)
print("ready", flush=True)
sys.stdin.read()
got = []
for s in sockets:
    try:
        got.append(s.recv(100).decode())
    except BlockingIOError:
        pass
print(json.dumps(got), flush=True)
`,
        listenerPath,
        abstractName,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    )
    let heard = ""
    listener.stdout.on("data", (data) => (heard += data))
    await vi.waitFor(() => expect(heard).toBe("ready\n"), { timeout: 10_000 })
    const result = await run(
      grants(jobUid, folder),
      python(
        `
import socket, sys
for name, family, kind in [("inet", socket.AF_INET, socket.SOCK_STREAM), ("inet-udp", socket.AF_INET, socket.SOCK_DGRAM), ("inet6", socket.AF_INET6, socket.SOCK_STREAM), ("netlink", socket.AF_NETLINK, socket.SOCK_RAW), ("unix", socket.AF_UNIX, socket.SOCK_STREAM), ("unix-dgram", socket.AF_UNIX, socket.SOCK_DGRAM)]:
    try:
        socket.socket(family, kind).close()
        print(name, "open")
    except OSError as error:
        print(name, "refused", error.errno)
addresses = [("path", sys.argv[1]), ("abstract", "\\0" + sys.argv[2])]
def reach(kind, end):
    for name, address in addresses:
        for action in ("sendto", "connect"):
            try:
                end.sendto(b"leak", address) if action == "sendto" else end.connect(address)
                print(kind, action, name, "works")
            except OSError:
                print(kind, action, name, "refused")
for name, kind in [("dgram", socket.SOCK_DGRAM), ("seqpacket", socket.SOCK_SEQPACKET)]:
    try:
        end, _ = socket.socketpair(socket.AF_UNIX, kind)
        print("pair", name, "open")
        reach(name, end)
    except OSError as error:
        print("pair", name, "refused", error.errno)
a, b = socket.socketpair()
reach("stream", a)
a.sendall(b"pair")
print("pair", b.recv(4).decode())
`,
        listenerPath,
        abstractName,
      ),
    )
    listener.stdin.end()
    await new Promise((resolve) => listener.on("close", resolve))
    expect(result.stdout).toBe(
      [
        "inet refused 13",
        "inet-udp refused 13",
        "inet6 refused 13",
        "netlink refused 13",
        "unix refused 13",
        "unix-dgram refused 13",
        "pair dgram refused 13",
        "pair seqpacket refused 13",
        "stream sendto path refused",
        "stream connect path refused",
        "stream sendto abstract refused",
        "stream connect abstract refused",
        "pair pair",
        "",
      ].join("\n"),
    )
    expect(heard).toBe("ready\n[]\n")
  })

  it("cannot signal the server, read its environment, or use a descriptor of the server", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const extra = openSync(join(sibling, "secret.txt"), "r")
    const result = await run(
      grants(jobUid, folder),
      python(`
import os
for name, action in [("signal", lambda: os.kill(${process.pid}, 0)), ("environ", lambda: open("/proc/${process.pid}/environ").read()), ("grants pipe", lambda: os.readlink("/proc/self/fd/3")), ("status pipe", lambda: os.fstat(4)), ("fd 5", lambda: os.read(5, 100))]:
    try:
        action()
        print(name, "works")
    except OSError as error:
        print(name, "refused")
`),
      { extraFd: extra },
    )
    expect(result.stdout).toBe(
      "signal refused\nenviron refused\ngrants pipe refused\nstatus pipe refused\nfd 5 refused\n",
    )
  })

  it("refuses namespaces, io_uring, ptrace, System V IPC and inotify", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(
      grants(jobUid, folder),
      python(`
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
calls = [
    ("unshare", lambda: libc.unshare(0x10000000)),
    ("io_uring_setup", lambda: libc.syscall(425, 1, ctypes.create_string_buffer(120))),
    ("ptrace", lambda: libc.ptrace(0, 0, 0, 0)),
    ("shmget", lambda: libc.shmget(0, 4096, 0o1600)),
    ("msgget", lambda: libc.msgget(0, 0o1600)),
    ("inotify_init1", lambda: libc.inotify_init1(0)),
]
for name, call in calls:
    print(name, "refused" if call() == -1 else "works")
`),
    )
    expect(result.stdout).toBe(
      "unshare refused\nio_uring_setup refused\nptrace refused\nshmget refused\nmsgget refused\ninotify_init1 refused\n",
    )
  })

  it("makes no FIFO and no hard link to a file out of its grants", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(grants(jobUid, folder), [
      "sh",
      "-c",
      `mkfifo ${folder}/fifo; ln ${sibling}/secret.txt ${folder}/link; ls ${folder}`,
    ])
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(/mkfifo: .*Permission denied/)
    expect(result.stderr).toMatch(
      /ln: .*(Permission denied|Invalid cross-device link)/,
    )
  })

  it("ends each process that the job leaves, also a fork chain that signals the reaper, and no process of another uid", async () => {
    const canary = spawn("sleep", ["300"], { stdio: "ignore" })
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(
      grants(jobUid, folder),
      python(`
import os, signal, time
if os.fork() == 0:
    os.setsid()
    while True:
        try:
            if os.fork() == 0:
                # Resume the stopped processes, and try to end each process
                # of another real uid: the wrapper and the reaper.
                for pid in os.listdir("/proc"):
                    if not pid.isdigit():
                        continue
                    try:
                        os.kill(int(pid), signal.SIGCONT)
                        real = open(f"/proc/{pid}/status").read().split("Uid:")[1].split()[0]
                        if int(real) != os.getuid():
                            os.kill(int(pid), signal.SIGKILL)
                    except (OSError, IndexError):
                        pass
                continue
            os._exit(0)
        except OSError:
            time.sleep(0.01)
time.sleep(0.5)
print("leaving")
`),
    )
    expect(result).toMatchObject({
      code: 0,
      stdout: "leaving\n",
      status: "exit 0\n",
    })
    expect(await processesOf(jobUid)).toEqual([])
    expect(alive(canary.pid as number)).toBe(true)
    canary.kill()
  })

  it("reap ends the processes of a uid and no other process", async () => {
    const jobUid = (await nextJob()).uid
    const canary = spawn("sleep", ["300"], { stdio: "ignore" })
    const left = spawn(
      "setpriv",
      [
        `--reuid=${jobUid}`,
        `--regid=${jobUid}`,
        "--clear-groups",
        "setsid",
        "sleep",
        "300",
      ],
      { stdio: "ignore", detached: true },
    )
    await untilProcessOf(jobUid)
    const result = spawnSync(binary, ["reap", String(jobUid)], {
      encoding: "utf8",
    })
    expect(result.status).toBe(0)
    expect(await processesOf(jobUid)).toEqual([])
    expect(alive(canary.pid as number)).toBe(true)
    canary.kill()
    left.unref()
  })

  it("ends the job when the broker stops the wrapper", async () => {
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(
      grants(jobUid, folder),
      ["sh", "-c", "setsid sleep 300 & sleep 300"],
      {
        onStart: (pid) =>
          void untilProcessOf(jobUid).then(() => process.kill(pid, "SIGTERM")),
      },
    )
    expect(result).toMatchObject({ code: 143, status: "exit 143\n" })
    expect(await processesOf(jobUid)).toEqual([])
  })

  it.each([
    [
      "a second group line",
      (u: number, f: string) => `${grants(u, f)}group ${scopeGid + 1}\n`,
    ],
    [
      "a second uid line",
      (u: number, f: string) => `${grants(u, f)}uid ${u + 1}\n`,
    ],
    [
      "a carriage return",
      (u: number, f: string) =>
        grants(u, f).replace(`read ${checkout}`, `read ${checkout}\r`),
    ],
    ["a NUL byte", (u: number, f: string) => `${grants(u, f)}env A=b\0c\n`],
  ] as const)(
    "does not run the job when the grants hold %s",
    async (_, grantText) => {
      const { uid: jobUid, folder } = await nextJob()
      const result = await run(grantText(jobUid, folder), [
        "sh",
        "-c",
        `touch ${folder}/ran`,
      ])
      expect(result.code).toBe(125)
      expect(result.status).toMatch(/^unavailable: /)
      expect(await readdir(folder)).toEqual([])
    },
  )

  it("does not run the job when a grant is wrong", async () => {
    const { folder } = await nextJob()
    const result = await run(`read ${checkout}\n`, [
      "sh",
      "-c",
      `touch ${folder}/ran`,
    ])
    expect(result).toMatchObject({
      code: 125,
      status: "unavailable: the grants have no uid\n",
    })
    expect(result.stderr).toContain(
      "checkout sandbox unavailable: the grants have no uid",
    )
    expect(await readdir(folder)).toEqual([])
  })

  it("fails closed when the kernel has no Landlock", async () => {
    // A helper that makes landlock_create_ruleset (444 on x86_64 and arm64)
    // fail with ENOSYS, as on a kernel without Landlock, and then runs the
    // wrapper.
    const helper = join(base, "no-landlock")
    await writeFile(
      `${helper}.c`,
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
  execv(argv[1], argv + 1);
  return 98;
}
`,
    )
    expect(spawnSync("gcc", ["-o", helper, `${helper}.c`]).status).toBe(0)
    const { uid: jobUid, folder } = await nextJob()
    const result = await run(
      grants(jobUid, folder),
      ["sh", "-c", `touch ${folder}/ran`],
      { launcher: helper },
    )
    expect(result.code).toBe(125)
    expect(result.status).toMatch(/^unavailable: Landlock ABI 0 on kernel /)
    expect(result.stderr).toMatch(
      /checkout sandbox unavailable: Landlock ABI 0 on kernel .*; codesearch needs Landlock ABI 2/,
    )
    expect(await readdir(folder)).toEqual([])
    const selfTest = spawnSync(
      helper,
      [binary, "self-test", "--uid", "160998"],
      { encoding: "utf8" },
    )
    expect(selfTest.status).toBe(125)
  })
})

describe("checkout-sandbox in the broker layout of the repository scopes", () => {
  // The scope folders of the broker (CTX-1893) and the `group` grant close
  // each other scope to a job. Landlock does not control stat, lstat and
  // readlink, so the folder modes must. Each case runs directly, through a
  // symlink in the own checkout, and through `..`, for a repository of
  // another organization and for another repository of the same
  // organization.
  //
  // The scope folders have names that a job cannot derive (CTX-1898): a
  // keyed hash of the ids. A job can still stat a scope folder by its exact
  // name, through the cache root that it must pass, but it cannot learn the
  // name: it cannot list a cache root or read the key, a path from the ids
  // names no folder, and no place that the job can read holds the name.
  type Scope = {
    orgId: string
    repoId: string
    gid: number
    name: string
    repo: string
    cache: string
  }
  let roots: { repoCacheDir: string; indexerCacheDir: string }
  let own: Scope
  let others: Scope[]
  let ownCheckout = ""
  let ownJob = ""

  const checkoutOf = (scope: Scope) => join(scope.repo, "checkouts", "default")

  /** The paths of a scope that a job of another scope must not reach. */
  function targets(scope: Scope) {
    const { repo, cache } = scope
    return {
      // Folders: stat, lstat, list.
      folders: [
        repo,
        cache,
        join(repo, "checkouts"),
        checkoutOf(scope),
        join(checkoutOf(scope), "src"),
        join(repo, "shared.git"),
        join(repo, "jobs"),
        join(cache, "cache"),
      ],
      // Files: stat, lstat, open.
      files: [
        join(checkoutOf(scope), "secret.txt"),
        join(checkoutOf(scope), "src", "deep.txt"),
        join(repo, "shared.git", "config"),
        join(cache, "cache", "cached.txt"),
      ],
      // Symlinks: readlink.
      links: [join(checkoutOf(scope), "link")],
    }
  }

  beforeAll(async () => {
    const { prepareRepositoryScope } =
      await import("../repositories/scopeLayout.js")
    const { repositoryScopeDir, scopeName } =
      await import("../../config/paths.js")
    const layout = join(base, "layout")
    roots = {
      repoCacheDir: join(layout, "repo-cache"),
      indexerCacheDir: join(layout, "indexer-cache"),
    }
    await mkdir(layout)
    await chmod(layout, 0o711)
    const make = async (orgId: string, repoId: string): Promise<Scope> => {
      const repo = repositoryScopeDir(orgId, repoId, roots.repoCacheDir)
      const scopeCache = join(
        roots.indexerCacheDir,
        scopeName(orgId, repoId, roots.repoCacheDir),
      )
      const cache = join(scopeCache, "cache")
      await mkdir(join(repo, "checkouts", "default", "src"), {
        recursive: true,
      })
      await mkdir(join(repo, "shared.git"), { recursive: true })
      await mkdir(cache, { recursive: true })
      const checkout = join(repo, "checkouts", "default")
      // The file modes let each user read, so only the folders stop a job.
      for (const [path, text] of [
        [join(checkout, "secret.txt"), secret],
        [join(checkout, "src", "deep.txt"), secret],
        [join(repo, "shared.git", "config"), secret],
        [join(cache, "cached.txt"), secret],
      ] as const) {
        await writeFile(path, text)
        await chmod(path, 0o644)
      }
      for (const dir of [checkout, join(checkout, "src"), cache])
        await chmod(dir, 0o755)
      await symlink(`target-${secret}`, join(checkout, "link"))
      const gid = await prepareRepositoryScope(orgId, repoId, roots)
      if (gid === undefined) throw new Error("the layout needs root")
      return {
        orgId,
        repoId,
        gid,
        name: scopeName(orgId, repoId, roots.repoCacheDir),
        repo,
        cache: scopeCache,
      }
    }
    own = await make("org_own", "repo_own")
    others = [
      await make("org_own", "repo_sibling"),
      await make("org_other", "repo_other"),
    ]
    ownCheckout = checkoutOf(own)
    ownJob = join(own.repo, "jobs", "job")
    await mkdir(ownJob)
  })

  /**
   * Runs each operation on each path as a job of the own scope, and gives
   * the paths where an operation worked.
   */
  async function reachable(
    cases: Array<{ op: string; path: string }>,
  ): Promise<string[]> {
    const { uid: jobUid } = await nextJob()
    await chown(ownJob, jobUid, jobUid)
    const probe = `
import json, os, sys

ops = {
    "stat": os.stat,
    "lstat": os.lstat,
    "readlink": os.readlink,
    "open": lambda p: open(p, "rb").read(),
    "list": os.listdir,
}
worked = []
for case in json.loads(sys.argv[1]):
    try:
        ops[case["op"]](case["path"])
        worked.append(case["op"] + " " + case["path"])
    except OSError:
        pass
print(json.dumps(worked))
`
    const result = await run(
      grants(jobUid, ownJob, { group: own.gid, read: ownCheckout }),
      python(probe, JSON.stringify(cases)),
    )
    expect(result.status).toBe("exit 0\n")
    return JSON.parse(result.stdout) as string[]
  }

  /** Each operation on each target, by each route. */
  async function casesFor(scope: Scope) {
    const { folders, files, links } = targets(scope)
    const plain = [
      ...folders.flatMap((path) =>
        ["stat", "lstat", "list"].map((op) => ({ op, path })),
      ),
      ...files.flatMap((path) =>
        ["stat", "lstat", "open"].map((op) => ({ op, path })),
      ),
      ...links.map((path) => ({ op: "readlink", path })),
    ]
    // Through `..` from the own checkout: a plain string, because join()
    // would remove the `..` parts.
    const climb = (path: string) =>
      `${ownCheckout}/../../../${
        path.startsWith(roots.repoCacheDir)
          ? relative(roots.repoCacheDir, path)
          : `../indexer-cache/${relative(roots.indexerCacheDir, path)}`
      }`
    // Through a symlink in the own checkout to the scope folder of the
    // target: each case goes below it.
    const scopeFolder = (path: string) =>
      path.startsWith(roots.repoCacheDir) ? scope.repo : scope.cache
    const viaLink = async (path: string) => {
      const folder = scopeFolder(path)
      const name = `escape-${folder.startsWith(roots.repoCacheDir) ? "repo" : "cache"}-${scope.orgId}-${scope.repoId}`
      await symlink(folder, join(ownCheckout, name)).catch(() => {})
      return join(ownCheckout, name, relative(folder, path))
    }
    const linked = await Promise.all(
      plain.map(async ({ op, path }) => ({ op, path: await viaLink(path) })),
    )
    // The same paths with a scope folder named by the ids, as before
    // CTX-1898: each names no folder.
    const byIds = plain.map(({ op, path }) => ({
      op,
      path: join(
        path.startsWith(roots.repoCacheDir)
          ? roots.repoCacheDir
          : roots.indexerCacheDir,
        scope.orgId,
        scope.repoId,
        relative(scopeFolder(path), path),
      ),
    }))
    return [
      ...plain,
      ...byIds,
      ...byIds.map(({ op, path }) => ({ op, path: climb(path) })),
      ...plain.map(({ op, path }) => ({ op, path: climb(path) })),
      // The lstat of the own symlink itself is a path of the own scope.
      ...linked.filter(
        ({ op, path }) => !(op === "lstat" && path.endsWith(scope.repoId)),
      ),
    ]
  }

  /**
   * The cases that still work: a stat of the scope folder itself, by its
   * exact name, which the job cannot learn (the last test of this block).
   */
  function scopeFolderStats(
    cases: Array<{ op: string; path: string }>,
    scope: Scope,
  ) {
    const name = scope.name
    return cases
      .filter(
        ({ op, path }) =>
          (op === "stat" || op === "lstat") &&
          (path.endsWith(name) ||
            path.endsWith(`${scope.orgId}-${scope.repoId}`)),
      )
      .map(({ op, path }) => `${op} ${path}`)
  }

  it("reaches the paths of its own scope", async () => {
    const ownTargets = targets(own)
    const worked = await reachable([
      { op: "stat", path: ownTargets.files[0] as string },
      { op: "open", path: ownTargets.files[0] as string },
      { op: "list", path: ownCheckout },
      { op: "readlink", path: ownTargets.links[0] as string },
    ])
    expect(worked).toHaveLength(4)
  })

  it("cannot stat, lstat, readlink, open or list a path of another repository of its organization", async () => {
    const scope = others[0] as Scope
    const cases = await casesFor(scope)
    expect(cases.length).toBeGreaterThan(60)
    expect((await reachable(cases)).sort()).toEqual(
      scopeFolderStats(cases, scope).sort(),
    )
  })

  it("cannot stat, lstat, readlink, open or list a path of a repository of another organization", async () => {
    const scope = others[1] as Scope
    const cases = await casesFor(scope)
    expect((await reachable(cases)).sort()).toEqual(
      scopeFolderStats(cases, scope).sort(),
    )
  })

  it("cannot read the scope key or list a cache root", async () => {
    const worked = await reachable([
      { op: "open", path: join(roots.repoCacheDir, ".scope-key") },
      { op: "list", path: roots.repoCacheDir },
      { op: "list", path: roots.indexerCacheDir },
      { op: "list", path: `${ownCheckout}/../../..` },
    ])
    expect(worked).toEqual([])
  })

  it("finds the name of another scope nowhere that it can read", async () => {
    // The probe looks in its env, its argv, its cwd, the names below each
    // path that it can read, and the contents of the files in /etc, its
    // checkout and its job folder. /proc and /sys are not in the walk: the
    // broker argv is a separate case.
    // The escape links of the tests above name the other scopes: a broker
    // never makes them.
    for (const entry of await readdir(ownCheckout))
      if (entry.startsWith("escape-")) await unlink(join(ownCheckout, entry))
    const { uid: jobUid } = await nextJob()
    await chown(ownJob, jobUid, jobUid)
    const probe = `
import json, os, sys
names = json.loads(sys.argv[1])
found = []
def check(where, text):
    for name in names:
        if name in text:
            found.append(where)
check("env", json.dumps(dict(os.environ)))
check("argv", json.dumps(sys.argv[2:]))
check("cwd", os.getcwd())
walked = 0
# A job cannot list "/": walk each path that the sandbox lets it read. Only
# a job writes below them, so the contents of the system folders with the
# toolchains (/usr, /opt, /lib) are not read; their names are.
contents = ("/etc", sys.argv[2], sys.argv[3])
for root in ("/usr", "/lib", "/lib64", "/bin", "/sbin", "/opt") + contents:
    for top, dirs, files in os.walk(root, onerror=lambda e: None):
        for entry in dirs + files:
            check("name " + os.path.join(top, entry), entry)
        for entry in files:
            path = os.path.join(top, entry)
            try:
                if os.path.islink(path):
                    check("link " + path, os.readlink(path))
                    continue
                if not path.startswith(contents) or os.path.getsize(path) > 1 << 20:
                    continue
                with open(path, "rb") as f:
                    check("file " + path, f.read().decode("latin-1"))
                walked += 1
            except OSError:
                pass
print(json.dumps({"found": found, "walked": walked}))
`
    const result = await run(
      `uid ${jobUid}\ngroup ${own.gid}\nread ${ownCheckout}\nwrite ${ownJob}\nenv PATH=/usr/local/bin:/usr/bin:/bin\n`,
      // The own scope name is in the grants and the argv: only the names of
      // the other scopes must stay hidden.
      [
        "python3",
        "-I",
        "-c",
        probe,
        JSON.stringify(others.map((o) => o.name)),
        ownCheckout,
        ownJob,
      ],
    )
    expect(result.status).toBe("exit 0\n")
    const { found, walked } = JSON.parse(result.stdout) as {
      found: string[]
      walked: number
    }
    expect(walked).toBeGreaterThan(100)
    expect(found).toEqual([])
  }, 300_000)

  it("finds the data token nowhere that it can read", async () => {
    // The data token (`CODESEARCH_DATA_TOKEN`) lets the layout file of the
    // start trust the data. A job that learns it can forge that file. The
    // server keeps it in its env, and the layout file holds it. The probe
    // looks in its own env and argv, in the environ and cmdline of each
    // process, in its mount tables, and in each file that it can open below
    // the paths that it can reach. It gets the token in hex, so that its own
    // argv does not hold it.
    const { resetCacheForLayout } =
      await import("../repositories/layoutReset.js")
    const { layoutFilePath, scopeKeyPath } =
      await import("../../config/paths.js")
    for (const entry of await readdir(ownCheckout))
      if (entry.startsWith("escape-")) await unlink(join(ownCheckout, entry))
    const token = `data-token-${randomUUID()}`
    const layoutFile = layoutFilePath(roots.repoCacheDir)
    await resetCacheForLayout({ markerPath: layoutFile, dirs: [], token })
    expect(await readFile(layoutFile, "utf8")).toContain(token)
    const { uid: jobUid } = await nextJob()
    await chown(ownJob, jobUid, jobUid)
    const probe = `
import json, os, sys
token = bytes.fromhex(sys.argv[1])
found = []
counts = {"processes": 0, "files": 0}
def check(where, data):
    if token in data:
        found.append(where)
def read(path):
    with open(path, "rb") as f:
        return f.read(1 << 20)
check("env", json.dumps(dict(os.environ)).encode())
check("argv", json.dumps(sys.argv).encode())
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    for name in ("environ", "cmdline"):
        try:
            check(name + " " + pid, read("/proc/" + pid + "/" + name))
            counts["processes"] += 1
        except OSError:
            pass
for name in ("mountinfo", "mounts"):
    try:
        check(name, read("/proc/self/" + name))
    except OSError:
        pass
for path in json.loads(sys.argv[2]):
    try:
        check("file " + path, read(path))
    except OSError:
        pass
for root in json.loads(sys.argv[3]):
    for top, dirs, files in os.walk(root, onerror=lambda e: None):
        for entry in files:
            path = os.path.join(top, entry)
            try:
                if os.path.islink(path):
                    check("link " + path, os.readlink(path).encode())
                    continue
                check("file " + path, read(path))
                counts["files"] += 1
            except OSError:
                pass
print(json.dumps({"found": found, **counts}))
`
    const result = await run(
      `uid ${jobUid}\ngroup ${own.gid}\nread ${ownCheckout}\nwrite ${ownJob}\nenv PATH=/usr/local/bin:/usr/bin:/bin\n`,
      python(
        probe,
        Buffer.from(token).toString("hex"),
        JSON.stringify([layoutFile, scopeKeyPath(roots.repoCacheDir)]),
        // /usr, /lib and /opt hold the toolchains of the image, which the
        // server never writes.
        JSON.stringify([
          "/etc",
          "/run",
          "/tmp",
          "/var",
          "/data",
          "/root",
          "/home",
          roots.repoCacheDir,
          roots.indexerCacheDir,
          ownCheckout,
          ownJob,
        ]),
      ),
      { env: { CODESEARCH_DATA_TOKEN: token } },
    )
    expect(result.status).toBe("exit 0\n")
    const { found, processes, files } = JSON.parse(result.stdout) as {
      found: string[]
      processes: number
      files: number
    }
    // The probe reads at least its own environ and cmdline.
    expect(processes).toBeGreaterThanOrEqual(2)
    expect(files).toBeGreaterThan(20)
    expect(found).toEqual([])
  }, 300_000)
})
