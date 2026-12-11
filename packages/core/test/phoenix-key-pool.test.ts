import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import {
  PhoenixKeyPool,
  classifyFailure,
  loadRouterConfigFromDisk,
  parseKeyList,
  parseRetryAfterMs,
} from "../src/plugin/provider/phoenix-key-pool.js"
import { tmpdir } from "./fixture/tmpdir.js"

describe("PhoenixKeyPool", () => {
  test("parses comma and newline separated keys", () => {
    expect(parseKeyList("key-a, key-b\nkey-c\r\n, key-d")).toEqual(["key-a", "key-b", "key-c", "key-d"])
  })

  test("priority order sticks to key #1 until it fails, then fails over to key #2", () => {
    const pool = new PhoenixKeyPool({
      strategy: "priority",
      providers: {
        opencode: { keys: ["oc-key-1", "oc-key-2", "oc-key-3"] },
      },
    })

    const now = 1_000_000
    expect(pool.selectKey("opencode", { now })).toBe("oc-key-1")
    expect(pool.selectKey("opencode", { now })).toBe("oc-key-1")

    pool.markKeyFailed("opencode", "oc-key-1", 429, 30_000, now)
    expect(pool.selectKey("opencode", { now: now + 5_000 })).toBe("oc-key-2")

    pool.markKeyFailed("opencode", "oc-key-2", 402, undefined, now)
    expect(pool.selectKey("opencode", { now: now + 5_000 })).toBe("oc-key-3")

    // After 30s cooldown, key #1 recovers and regains priority.
    expect(pool.selectKey("opencode", { now: now + 31_000 })).toBe("oc-key-1")
  })

  test("round-robin rotates evenly across healthy keys and skips cooled-down keys", () => {
    const pool = new PhoenixKeyPool({
      strategy: "round-robin",
      providers: {
        openrouter: { keys: ["or-1", "or-2", "or-3"] },
      },
    })

    const now = 2_000_000
    expect(pool.selectKey("openrouter", { now })).toBe("or-1")
    expect(pool.selectKey("openrouter", { now })).toBe("or-2")
    expect(pool.selectKey("openrouter", { now })).toBe("or-3")
    expect(pool.selectKey("openrouter", { now })).toBe("or-1")

    pool.markKeyFailed("openrouter", "or-2", 429, 60_000, now)
    const picks = [
      pool.selectKey("openrouter", { now: now + 1_000 }),
      pool.selectKey("openrouter", { now: now + 1_000 }),
      pool.selectKey("openrouter", { now: now + 1_000 }),
    ]
    expect(picks).not.toContain("or-2")
    expect(new Set(picks)).toEqual(new Set(["or-1", "or-3"]))
  })

  test("auto-free switches across opencode -> openrouter -> unorouter on failure", () => {
    const pool = new PhoenixKeyPool({
      strategy: "priority",
      freeOrder: ["opencode", "openrouter", "unorouter"],
      providers: {
        opencode: { keys: ["oc-1"] },
        openrouter: { keys: ["or-1"] },
        unorouter: { keys: ["uno-1"] },
      },
    })

    const candidates = [
      { providerID: "opencode", modelID: "big-pickle", tools: true, context: 200_000 },
      { providerID: "openrouter", modelID: "qwen/qwen3-coder:free", tools: true, context: 128_000 },
      { providerID: "unorouter", modelID: "deepseek-coder:free", tools: true, context: 128_000 },
      { providerID: "unorouter", modelID: "no-tools-model:free", tools: false, context: 256_000 },
    ]

    const now = 3_000_000
    expect(pool.selectFreeModel(candidates, { now })?.providerID).toBe("opencode")

    pool.markModelFailed("opencode", "big-pickle", 429, 60_000, now)
    expect(pool.selectFreeModel(candidates, { now: now + 1_000 })?.providerID).toBe("openrouter")

    pool.markModelFailed("openrouter", "qwen/qwen3-coder:free", 402, undefined, now)
    const third = pool.selectFreeModel(candidates, { now: now + 1_000 })
    expect(third?.providerID).toBe("unorouter")
    expect(third?.modelID).toBe("deepseek-coder:free")
  })

  test("parses Retry-After seconds and classifies HTTP failures", () => {
    expect(parseRetryAfterMs("45")).toBe(45_000)
    expect(classifyFailure(429)?.reason).toBe("rate_limit")
    expect(classifyFailure(402)?.reason).toBe("depleted")
    expect(classifyFailure(401)?.reason).toBe("unauthorized")
    expect(classifyFailure(503)?.reason).toBe("server_error")
    expect(classifyFailure(400)).toBeUndefined()
  })

  test("distinguishes configured keys from opencode public fallback", () => {
    const pool = new PhoenixKeyPool({
      providers: {
        openrouter: { keys: ["or-key-1"] },
      },
    })

    expect(pool.configuredKeysFor("openrouter")).toEqual(["or-key-1"])
    expect(pool.configuredKeysFor("opencode")).toEqual([])
    expect(pool.keysFor("opencode")).toContain("public")
  })

  test("loads standard provider keys and dynamic PHOENIX_*_API_KEYS from .env", async () => {
    await using dir = await tmpdir()
    fs.writeFileSync(
      path.join(dir.path, ".env"),
      [
        "export OPENAI_API_KEY=sk-openai-from-dotenv",
        "ANTHROPIC_API_KEY=sk-ant-from-dotenv",
        "GOOGLE_GENERATIVE_AI_API_KEY=g-key-from-dotenv",
        "PHOENIX_OPENROUTER_API_KEYS=or-1,or-2",
        "PHOENIX_CUSTOM_GATEWAY_API_KEYS=cg-1,cg-2",
      ].join("\n"),
      "utf8",
    )

    const config = loadRouterConfigFromDisk(dir.path)
    expect(config.providers?.openai?.keys).toContain("sk-openai-from-dotenv")
    expect(config.providers?.anthropic?.keys).toContain("sk-ant-from-dotenv")
    expect(config.providers?.google?.keys).toContain("g-key-from-dotenv")
    expect(config.providers?.openrouter?.keys?.slice(0, 2)).toEqual(["or-1", "or-2"])
    expect(config.providers?.["custom-gateway"]?.keys).toEqual(["cg-1", "cg-2"])
  })

  test("restricts auto-free order and candidates to opencode, openrouter, and unorouter only", () => {
    const pool = new PhoenixKeyPool({
      strategy: "priority",
      freeOrder: ["openai", "anthropic", "openrouter", "google", "unorouter", "opencode"],
      providers: {
        openai: { keys: ["oa-1"] },
        anthropic: { keys: ["ant-1"] },
        openrouter: { keys: ["or-1"] },
      },
    })

    expect(pool.freeProviderOrder()).toEqual(["openrouter", "unorouter", "opencode"])

    const chosen = pool.selectFreeModel([
      { providerID: "openai", modelID: "gpt-5", tools: true, context: 1_000_000 },
      { providerID: "anthropic", modelID: "claude-sonnet-4-6", tools: true, context: 1_000_000 },
      { providerID: "openrouter", modelID: "qwen/qwen3-coder:free", tools: true, context: 128_000 },
    ])
    expect(chosen?.providerID).toBe("openrouter")
    expect(chosen?.modelID).toBe("qwen/qwen3-coder:free")

    // If only non-allowed providers are passed, auto-free selects nothing.
    expect(
      pool.selectFreeModel([{ providerID: "openai", modelID: "gpt-5", tools: true, context: 1_000_000 }]),
    ).toBeUndefined()
  })
})
