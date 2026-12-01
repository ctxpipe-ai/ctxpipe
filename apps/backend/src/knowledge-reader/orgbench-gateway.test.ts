import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

/*
 * The model gateway of an OrgBench run (`evals/bench/model-gateway.yaml`),
 * run with python3 against a node:http stand-in of the model host. The
 * script runs as Compose gives it, with three changes for the host: a free
 * port for port 80, a temporary folder for /out, and plain HTTP to the
 * stand-in.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname
const SONNET = { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }

type Usage = Record<string, number>

/** Starts the gateway with a $1 budget; the stand-in answers with `usages` in turn. */
async function withGateway(
  usages: Usage[],
  body: (send: (bytes: number) => Promise<number>) => Promise<void>,
) {
  const answers = [...usages]
  // A node:http stand-in, not msw: the client of the model host is a
  // python3 child process, which msw cannot see.
  const upstream = createServer((request, response) => {
    request.resume()
    request.on("end", () => {
      response.writeHead(200, {
        "content-type": "application/json",
        "x-generation-id": `gen-${answers.length}`,
      })
      response.end(JSON.stringify({ usage: answers.shift() }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo
      probe.close(() => resolve(free))
    })
  })
  const out = mkdtempSync(join(tmpdir(), "orgbench-gateway-"))
  const compose = parse(readFileSync(join(BENCH, "model-gateway.yaml"), "utf8"))
  const script: string = compose.configs["model-gateway"].content
  const host = script
    .replaceAll('"/out/', `"${out}/`)
    .replace('(("", 80)', `(("127.0.0.1", ${port})`)
  expect(host).not.toMatch(/"\/out\/|\("", 80\)/)
  const file = join(out, "gateway.py")
  writeFileSync(
    file,
    `import http.client\nhttp.client.HTTPSConnection = http.client.HTTPConnection\n${host}`,
  )
  const { port: upstreamPort } = upstream.address() as AddressInfo
  const gateway = spawn("python3", ["-u", file], {
    env: {
      PATH: process.env.PATH,
      GATEWAY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/api`,
      GATEWAY_KEY: "model-key",
      GATEWAY_MODEL: "anthropic/claude-sonnet-5-5",
      GATEWAY_PRICES: JSON.stringify(SONNET),
      GATEWAY_BUDGET_USD: "1",
    },
    stdio: "ignore",
  })
  const send = async (bytes: number) => {
    const message = {
      model: "claude-sonnet-5-5",
      max_tokens: 1000,
      messages: [{ role: "user", content: "x".repeat(bytes) }],
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(message),
        })
        await response.arrayBuffer()
        return response.status
      } catch (error) {
        // The gateway is not up yet.
        if (attempt > 100) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }
  try {
    await body(send)
    return JSON.parse(readFileSync(join(out, "spend.json"), "utf8")) as {
      usd: number
      requests: number
      refused: number
    }
  } finally {
    gateway.kill()
    upstream.close()
  }
}

describe("the model gateway of an OrgBench run", () => {
  it("reserves the cached prefix at the cache-read price, and stops the run one answer after its cap", async () => {
    const spend = await withGateway(
      [
        { input_tokens: 10, cache_creation_input_tokens: 200_000 },
        {
          input_tokens: 10,
          cache_read_input_tokens: 200_000,
          cache_creation_input_tokens: 20_000,
        },
        // The model host missed the cache: the answer costs more than its reserve.
        { input_tokens: 10, cache_creation_input_tokens: 230_000 },
      ],
      async (send) => {
        // $0.50 for the first answer.
        expect(await send(200_000)).toBe(200)
        // At the worst cost (220 KB at the cache-write price, $0.56) this
        // request would go over the $1 cap. Its cached prefix of 200,000
        // tokens costs the cache-read price: a reserve of about $0.08.
        expect(await send(220_000)).toBe(200)
        // The uncached rest of this body costs more than the cap allows.
        expect(await send(600_000)).toBe(402)
        // A cache miss takes the spend over the cap by one answer.
        expect(await send(230_000)).toBe(200)
        // After that answer, the gateway refuses each request.
        expect(await send(1_000)).toBe(402)
      },
    )
    expect(spend.requests).toBe(3)
    expect(spend.refused).toBe(2)
    expect(spend.usd).toBeCloseTo(0.5 + (0.02 + 0.05) + 0.575, 3)
  })
})

describe("the egress sidecar of each trial", () => {
  it("gives each arm Harbor's gost config of the pinned Harbor with a read timeout of 300 s", () => {
    const file = readFileSync(join(BENCH, "egress-sidecar.yaml"), "utf8")
    // The copy names the Harbor of requirements.in: a bump needs a new copy.
    const pin = /^harbor==(\S+)$/m.exec(
      readFileSync(join(BENCH, "requirements.in"), "utf8"),
    )?.[1]
    expect(file).toContain(`the gost.yaml of Harbor ${pin} (requirements.in)`)
    const compose = parse(file)
    expect(
      compose.services["harbor-docker-egress-control-sidecar"].configs,
    ).toEqual([
      { source: "egress-gost", target: "/opt/egress-sidecar/gost.yaml" },
    ])
    const gost = parse(compose.configs["egress-gost"].content)
    expect(gost.services[0]).toMatchObject({
      bypass: "allowlist",
      handler: {
        type: "red",
        metadata: { sniffing: true, readTimeout: "300s" },
      },
    })
    expect(gost.bypasses[0]).toMatchObject({
      name: "allowlist",
      whitelist: true,
      file: { path: "/opt/egress-sidecar/allowlist.txt" },
    })
    // run.py adds the file to the trial of each arm (an arm with gold
    // context reads files of a real corpus, so this test leaves it out).
    const files = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `import json, sys
sys.path.insert(0, sys.argv[1])
import run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["zulip-v2"]
task = run.BENCH / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
model = config["models"]["haiku"]
print(json.dumps({arm: [Path(f).name for f in run.job_config(SimpleNamespace(out=Path("/runs/x")), config, twin, arm, config["arms"][arm], model, task, "r1", Path("/corpus/view"))["environment"]["extra_docker_compose"]] for arm in config["arms"] if not config["arms"][arm]["goldContext"]}))`,
          BENCH,
        ],
        { encoding: "utf8" },
      ),
    ) as Record<string, string[]>
    expect(Object.keys(files).length).toBeGreaterThan(0)
    for (const list of Object.values(files))
      expect(list).toContain("egress-sidecar.yaml")
  })
})
