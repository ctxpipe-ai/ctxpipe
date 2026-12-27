import { readFileSync } from "node:fs"
import { basename } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { modelCallSettings } from "../../retrieval/services/modelProvider.js"
import { WORKSPACE_CHAT_OPENCODE_CLI } from "./workspace-chat-opencode-cli.js"
import {
  WORKSPACE_CHAT_CREDENTIAL_PLACEHOLDER,
  WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT,
  WORKSPACE_CHAT_OPENCODE_HOME_SLUG_MAX_LENGTH,
  WORKSPACE_CHAT_OPENCODE_START_ENV,
  workspaceChatLocalProcessPassEnv,
  workspaceChatOpenCodeConfig,
  workspaceChatOpenCodeConfigPath,
  workspaceChatOpenCodeContract,
  workspaceChatOpenCodeHomeDir,
  workspaceChatOpenCodeHomeEnv,
  writeWorkspaceChatOpenCodeConfig,
} from "./workspace-chat-opencode-contract.js"

describe("workspaceChatOpenCodeContract", () => {
  const saved = { ...process.env }

  afterEach(() => {
    process.env = { ...saved }
  })

  it("with no MODEL_*_NAME set, picks the model that modelProvider defaults to for each tier", () => {
    // Only OpenRouter and Bedrock have default tier models (CTX-2079).
    const env = {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "sk-test",
    }
    for (const tier of ["fast", "medium", "high"] as const) {
      const result = workspaceChatOpenCodeContract(env, tier)
      process.env = { ...saved, ...env }
      for (const name of [
        "MODEL_FAST_NAME",
        "MODEL_MEDIUM_NAME",
        "MODEL_HIGH_NAME",
      ]) {
        delete process.env[name]
      }
      const { callOpts } = modelCallSettings(tier)
      expect(result).toMatchObject({
        ok: true,
        tier,
        modelBase: callOpts.models[0],
        opencodeModel: `ctxpipe/${callOpts.models[0]}`,
        modelParams: callOpts.modelParams,
      })
    }
  })

  it("treats an empty MODEL_*_NAME as unset, as modelProvider does", () => {
    const result = workspaceChatOpenCodeContract({
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "sk-test",
      MODEL_FAST_NAME: "  ",
    })
    process.env = {
      ...saved,
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "sk-test",
      MODEL_FAST_NAME: "  ",
    }
    expect(result).toMatchObject({
      ok: true,
      modelBase: modelCallSettings("fast").callOpts.models[0],
    })
  })

  it("uses MODEL_FAST_NAME when set and keeps query params on the proxy, not the OpenCode id", () => {
    const result = workspaceChatOpenCodeContract({
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "sk-or",
      MODEL_PROVIDER_URL: "https://openrouter.ai/api/v1",
      MODEL_FAST_NAME: "test/model-fast?reasoning.effort=high",
    })
    expect(result).toMatchObject({
      ok: true,
      tier: "fast",
      modelSpec: "test/model-fast?reasoning.effort=high",
      modelBase: "test/model-fast",
      opencodeModel: "ctxpipe/test/model-fast",
      provider: "openrouter",
      modelParams: { reasoning: { effort: "high" } },
    })
  })

  it("fails closed without MODEL_PROVIDER_API_KEY", () => {
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "openai-like",
      }),
    ).toEqual({
      ok: false,
      status: 503,
      reason: "missing_provider_key",
      error:
        "Workspace chat needs MODEL_PROVIDER_API_KEY for the configured model provider.",
    })
  })

  it("fails closed for azure", () => {
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "azure",
        MODEL_PROVIDER_API_KEY: "sk",
        MODEL_PROVIDER_URL: "https://example.openai.azure.com",
      }),
    ).toMatchObject({
      ok: false,
      status: 503,
      reason: "unsupported_provider",
    })
  })

  it("on bedrock, needs no API key and sends the calls to the Chat Completions API of the region", () => {
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "bedrock",
        MODEL_BEDROCK_AWS_REGION: "eu-central-1",
        AWS_REGION: "us-east-1",
        MODEL_FAST_NAME: "openai.gpt-oss-120b-1:0",
      }),
    ).toMatchObject({
      ok: true,
      provider: "bedrock",
      bedrockRegion: "eu-central-1",
      modelBase: "openai.gpt-oss-120b-1:0",
      upstreamBaseUrl:
        "https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1",
    })
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "bedrock",
        AWS_REGION: "us-east-1",
      }),
    ).toMatchObject({
      ok: true,
      upstreamBaseUrl:
        "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
    })
  })

  it("on bedrock, fails closed without a region", () => {
    expect(
      workspaceChatOpenCodeContract({ MODEL_PROVIDER: "bedrock" }),
    ).toEqual({
      ok: false,
      status: 503,
      reason: "missing_provider_region",
      error:
        "Bedrock requires AWS region: set MODEL_BEDROCK_AWS_REGION, AWS_REGION, or AWS_DEFAULT_REGION",
    })
  })

  it("builds an OpenCode config that allowlists only ctxpipe", () => {
    expect(
      workspaceChatOpenCodeConfig({
        modelBase: "test/model-fast",
      }),
    ).toEqual({
      $schema: "https://opencode.ai/config.json",
      enabled_providers: ["ctxpipe"],
      provider: {
        ctxpipe: {
          npm: "@ai-sdk/openai-compatible",
          name: "ctxpipe",
          options: {
            baseURL: "{env:CTXPIPE_MODEL_PROXY_URL}",
            apiKey: "{env:CTXPIPE_OPENCODE_RUN_TOKEN}",
          },
          models: {
            "test/model-fast": { name: "test/model-fast" },
          },
        },
      },
      model: "ctxpipe/test/model-fast",
      snapshot: false,
      permission: {
        task: "deny",
        webfetch: "deny",
        websearch: "deny",
        question: "deny",
      },
      agent: {
        title: { disable: true },
        build: {
          prompt: WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT,
        },
      },
    })
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(/smallest tool set/)
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(/one step/)
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(
      /commit with git when a task is done/,
    )
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(
      /push_conversation_branch/,
    )
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(
      /folder structure is the map.*update the folder list in AGENTS\.md/,
    )
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(
      /Do not add or change the generated_by and sources.*\.ctxpipe\/.*pull request/,
    )
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).not.toMatch(
      /what'?s in this repo/i,
    )
  })

  it("tells the agent that a change under sources/ needs a pull request (CTX-721)", () => {
    expect(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT).toMatch(
      /Each file under sources\/ is one source.*session branch.*pull request/,
    )
  })

  it("tells the agent the product vocabulary in the prompt it gets", () => {
    const { prompt } = workspaceChatOpenCodeConfig({
      modelBase: "test/model-fast",
    }).agent.build

    expect(prompt).toMatch(/clone of the Workspace repository/)
    expect(prompt).toMatch(
      /Each Markdown file in it, connector mirrors included, is a knowledge unit/,
    )
    expect(prompt).toMatch(/except AGENTS\.md and \.agents\//)
    expect(prompt).toMatch(/\.ctxpipe\/sources\.yaml/)
    expect(prompt).toMatch(/Linked repositories are read-only and not cloned/)
    expect(prompt).toMatch(/\.ai\/memory\/lessons-learned\.md/)
    expect(prompt).toMatch(/\.ai\/memory\/decisions\//)
    expect(prompt).toMatch(/glossary/i)
    expect(prompt).not.toMatch(/context repository/i)
    expect(prompt).not.toMatch(/knowledge\/ holds/)
  })

  it("gives the agent the context advisor role in the prompt it gets", () => {
    const { prompt } = workspaceChatOpenCodeConfig({
      modelBase: "test/model-fast",
    }).agent.build

    expect(prompt).toMatch(/context advisor/i)
    expect(prompt).toMatch(/Look first in/)
    expect(prompt).toMatch(/knowledge graph/i)
    expect(prompt).toMatch(/code only as evidence/i)
    expect(prompt).toMatch(/knowledge updates, not code patches/i)
    expect(prompt).toMatch(/ctxpipe-knowledge skill/)
    expect(prompt).toMatch(/Do not create \.ai\/memory\/ in this repository/)
    expect(prompt).toMatch(
      /write the proposed lesson, ADR, or glossary text in your answer/,
    )
    expect(prompt).not.toMatch(/edit files in knowledge\/ or \.ai\/memory\//)
  })

  it("embeds a bridged MCP server when tools are provisioned", () => {
    expect(
      workspaceChatOpenCodeConfig({
        modelBase: "test/model-fast",
        mcp: {
          name: "tanstack",
          url: "http://host.docker.internal:4123/mcp",
          token: "tok",
        },
      }).mcp,
    ).toEqual({
      tanstack: {
        type: "remote",
        url: "http://host.docker.internal:4123/mcp",
        enabled: true,
        headers: { Authorization: "Bearer tok" },
      },
    })
  })

  it("keeps the OpenCode start settings of an unsandboxed run (CTX-848)", () => {
    expect(
      workspaceChatLocalProcessPassEnv({
        OPENCODE_DISABLE_FFF: "1",
        OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
        GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
        LC_CTYPE: "C.UTF-8",
        DATABASE_URL: "postgres://secret",
      }),
    ).toEqual([
      "OPENCODE_DISABLE_FFF",
      "OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER",
      "GIT_CONFIG_GLOBAL",
      "LC_CTYPE",
    ])
    expect(workspaceChatOpenCodeHomeEnv("conv_1")).toMatchObject(
      WORKSPACE_CHAT_OPENCODE_START_ENV,
    )
  })

  it("pins the OpenCode CLI", () => {
    expect(WORKSPACE_CHAT_OPENCODE_CLI).toBe("opencode-ai@1.19.6")
  })

  it("isolates OpenCode HOME away from the host config dir", () => {
    const env = workspaceChatOpenCodeHomeEnv("conv_1")
    expect(env.HOME).toContain("ctxpipe-opencode-home")
    expect(env.HOME).toContain("conv_1")
    expect(env.HOME).not.toBe(process.env.HOME)
    expect(env.XDG_CONFIG_HOME).toBe(`${env.HOME}/config`)
    expect(env.OPENCODE_CONFIG).toBe(`${env.HOME}/opencode.json`)
    expect((env.PATH ?? "").split(":")).toEqual(
      expect.arrayContaining(["/bin", "/usr/bin"]),
    )
  })

  it("keeps punctuation-distinct conversation ids in separate HOME dirs", () => {
    const slash = basename(workspaceChatOpenCodeHomeDir("a/b"))
    const query = basename(workspaceChatOpenCodeHomeDir("a?b"))
    expect(slash).not.toBe(query)
    expect(slash).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(query).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(slash.length).toBeLessThanOrEqual(
      WORKSPACE_CHAT_OPENCODE_HOME_SLUG_MAX_LENGTH,
    )
    expect(query.length).toBeLessThanOrEqual(
      WORKSPACE_CHAT_OPENCODE_HOME_SLUG_MAX_LENGTH,
    )
  })

  it("bounds a long conversation id to a path-safe HOME slug", () => {
    const conversationId = `session/${"y".repeat(300)}?tail`
    const slug = basename(workspaceChatOpenCodeHomeDir(conversationId))
    expect(slug).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(slug.length).toBeLessThanOrEqual(
      WORKSPACE_CHAT_OPENCODE_HOME_SLUG_MAX_LENGTH,
    )
    expect(slug).not.toContain(conversationId)
    expect(
      writeWorkspaceChatOpenCodeConfig({
        conversationId,
        modelBase: "test/model-fast",
        isolation: "docker",
      }).homeEnv.HOME,
    ).toBe(`/home/node/ctxpipe-opencode/${slug}`)
  })

  it("uses a writable nonroot container home without backend PATH entries", () => {
    process.env.PATH = "/backend/private/bin"
    const written = writeWorkspaceChatOpenCodeConfig({
      conversationId: "conv_container",
      modelBase: "test/model-fast",
      isolation: "docker",
    })
    expect(written.homeEnv.HOME).toBe(
      "/home/node/ctxpipe-opencode/conv_container",
    )
    expect(written.homeEnv.OPENCODE_CONFIG).toBe(
      `${written.homeEnv.HOME}/opencode.json`,
    )
    expect(written.homeEnv.PATH).toBe("/usr/local/bin:/usr/bin:/bin")
    // Agent Vault adds the model capability: the config holds a placeholder.
    expect(JSON.parse(written.configJson).provider.ctxpipe.options.apiKey).toBe(
      WORKSPACE_CHAT_CREDENTIAL_PLACEHOLDER,
    )
  })

  it("lets a Docker agent read web pages through Agent Vault, but not an unsandboxed one", () => {
    const permission = (isolation: "docker" | "unsandboxed") =>
      JSON.parse(
        writeWorkspaceChatOpenCodeConfig({
          conversationId: `conv_${isolation}_web`,
          modelBase: "test/model-fast",
          isolation,
        }).configJson,
      ).permission
    // Docker egress goes only through the Agent Vault proxy, which holds the
    // credentials and reaches no private address but the backend.
    expect(permission("docker").webfetch).toBe("allow")
    expect(permission("docker").websearch).toBe("deny")
    // Unsandboxed runs share the backend's network.
    expect(permission("unsandboxed").webfetch).toBe("deny")
  })

  it("gives the docs address in the agent prompt only when the sandbox cannot read the docs", () => {
    const prompt = (isolation: "docker" | "nitro") =>
      JSON.parse(
        writeWorkspaceChatOpenCodeConfig({
          conversationId: "conv_docs",
          modelBase: "m",
          isolation,
        }).configJson,
      ).agent.build.prompt
    expect(prompt("docker")).toBe(WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT)
    expect(prompt("nitro")).toBe(
      `${WORKSPACE_CHAT_OPENCODE_AGENT_PROMPT} For a question about ctxpipe itself, give the user https://docs.ctxpipe.ai.`,
    )
  })

  it("writes OpenCode config next to that home, not as cwd opencode.json", () => {
    const written = writeWorkspaceChatOpenCodeConfig({
      conversationId: "conv_cfg",
      modelBase: "test/model-fast",
    })
    const configPath = workspaceChatOpenCodeConfigPath("conv_cfg")
    expect(written.homeEnv.OPENCODE_CONFIG).toBe(configPath)
    expect(readFileSync(configPath, "utf8")).toContain("enabled_providers")
    expect(configPath).toContain("ctxpipe-opencode-home")
    expect(configPath.endsWith("opencode.json")).toBe(true)
  })

  it("never returns a Claude or Anthropic model id", () => {
    const result = workspaceChatOpenCodeContract({
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "sk-test",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.opencodeModel).not.toMatch(/anthropic|claude/i)
    expect(result.modelBase).not.toMatch(/anthropic|claude/i)
  })
})
