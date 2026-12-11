import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type RoutingStrategy = "priority" | "round-robin"

export interface ProviderPoolConfig {
  readonly keys?: ReadonlyArray<string>
  readonly strategy?: RoutingStrategy
  readonly baseURL?: string
}

export interface PhoenixRouterConfig {
  readonly strategy?: RoutingStrategy
  readonly freeOrder?: ReadonlyArray<string>
  readonly providers?: Readonly<Record<string, ProviderPoolConfig>>
}

export interface KeyCooldown {
  readonly until: number
  readonly reason: "rate_limit" | "depleted" | "unauthorized" | "server_error" | "unavailable"
  readonly status: number
}

export interface FreeModelCandidate {
  readonly providerID: string
  readonly modelID: string
  readonly tools: boolean
  readonly context: number
}

const DEFAULT_FREE_ORDER: ReadonlyArray<string> = ["opencode", "openrouter", "unorouter"]
export const AUTO_FREE_PROVIDERS: ReadonlySet<string> = new Set(DEFAULT_FREE_ORDER)
const RATE_LIMIT_COOLDOWN_MS = 60_000
const DEPLETED_COOLDOWN_MS = 24 * 60 * 60 * 1000
const UNAUTHORIZED_COOLDOWN_MS = 60 * 60 * 1000
const SERVER_ERROR_COOLDOWN_MS = 30_000
const UNAVAILABLE_COOLDOWN_MS = 10 * 60 * 1000
const MAX_RETRY_AFTER_MS = 15 * 60 * 1000

const PROVIDER_ENV_KEYS: Readonly<Record<string, { readonly multi: string; readonly singles: ReadonlyArray<string> }>> = {
  opencode: { multi: "PHOENIX_OPENCODE_API_KEYS", singles: ["OPENCODE_API_KEY"] },
  openrouter: { multi: "PHOENIX_OPENROUTER_API_KEYS", singles: ["OPENROUTER_API_KEY"] },
  unorouter: { multi: "PHOENIX_UNOROUTER_API_KEYS", singles: ["UNOROUTER_API_KEY"] },
  openai: { multi: "PHOENIX_OPENAI_API_KEYS", singles: ["OPENAI_API_KEY"] },
  anthropic: { multi: "PHOENIX_ANTHROPIC_API_KEYS", singles: ["ANTHROPIC_API_KEY"] },
  google: {
    multi: "PHOENIX_GOOGLE_API_KEYS",
    singles: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  xai: { multi: "PHOENIX_XAI_API_KEYS", singles: ["XAI_API_KEY"] },
  groq: { multi: "PHOENIX_GROQ_API_KEYS", singles: ["GROQ_API_KEY"] },
  deepseek: { multi: "PHOENIX_DEEPSEEK_API_KEYS", singles: ["DEEPSEEK_API_KEY"] },
  mistral: { multi: "PHOENIX_MISTRAL_API_KEYS", singles: ["MISTRAL_API_KEY"] },
  togetherai: { multi: "PHOENIX_TOGETHERAI_API_KEYS", singles: ["TOGETHER_API_KEY", "TOGETHER_AI_API_KEY"] },
  cerebras: { multi: "PHOENIX_CEREBRAS_API_KEYS", singles: ["CEREBRAS_API_KEY"] },
  fireworks: { multi: "PHOENIX_FIREWORKS_API_KEYS", singles: ["FIREWORKS_API_KEY"] },
  deepinfra: { multi: "PHOENIX_DEEPINFRA_API_KEYS", singles: ["DEEPINFRA_API_KEY"] },
  cohere: { multi: "PHOENIX_COHERE_API_KEYS", singles: ["COHERE_API_KEY"] },
}

const DYNAMIC_MULTI_KEY_PATTERN = /^PHOENIX_([A-Z0-9_]+)_API_KEYS$/

export function parseKeyList(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

export function dedupeKeys(keys: ReadonlyArray<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of keys) {
    const key = raw.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(key)
  }
  return result
}

export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS)
  }
  const timestamp = Date.parse(trimmed)
  if (!Number.isNaN(timestamp) && timestamp > now) {
    return Math.min(timestamp - now, MAX_RETRY_AFTER_MS)
  }
  return undefined
}

export function classifyFailure(
  status: number,
  retryAfterMs?: number,
): { readonly reason: KeyCooldown["reason"]; readonly durationMs: number } | undefined {
  if (status === 429) {
    return { reason: "rate_limit", durationMs: retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS }
  }
  if (status === 402) {
    return { reason: "depleted", durationMs: DEPLETED_COOLDOWN_MS }
  }
  if (status === 401 || status === 403) {
    return { reason: "unauthorized", durationMs: UNAUTHORIZED_COOLDOWN_MS }
  }
  if (status >= 500 && status <= 599) {
    return { reason: "server_error", durationMs: retryAfterMs ?? SERVER_ERROR_COOLDOWN_MS }
  }
  return undefined
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {}
  const entries: Record<string, string> = {}
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim()
    const rawValue = line.slice(eq + 1).trim()
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1)
        : rawValue
    if (key && unquoted) entries[key] = unquoted
  }
  return entries
}

function loadDotEnvConfig(cwd?: string): PhoenixRouterConfig {
  const repoRoot = path.resolve(import.meta.dir, "../../../../..")
  const candidates = [
    cwd ? path.join(cwd, ".env") : undefined,
    path.join(process.cwd(), ".env"),
    path.join(repoRoot, ".env"),
    path.join(os.homedir(), ".config", "phoenix", ".env"),
  ].filter((entry): entry is string => Boolean(entry))

  const merged: Record<string, string> = {}
  for (const filePath of [...new Set(candidates)]) {
    try {
      const parsed = parseDotEnvFile(filePath)
      for (const [k, v] of Object.entries(parsed)) {
        if (!(k in merged)) merged[k] = v
      }
    } catch {
      continue
    }
  }

  const providers: Record<string, ProviderPoolConfig> = {}
  const handledMulti = new Set<string>()
  for (const [providerID, envNames] of Object.entries(PROVIDER_ENV_KEYS)) {
    handledMulti.add(envNames.multi)
    const keys = dedupeKeys([
      ...parseKeyList(merged[envNames.multi]),
      ...envNames.singles.flatMap((name) => (merged[name] ? [merged[name]] : [])),
    ])
    if (keys.length > 0) providers[providerID] = { keys }
  }

  for (const [envName, rawValue] of Object.entries(merged)) {
    if (handledMulti.has(envName)) continue
    const match = DYNAMIC_MULTI_KEY_PATTERN.exec(envName)
    if (!match) continue
    const providerID = match[1].toLowerCase().replace(/_/g, "-")
    const keys = dedupeKeys([...(providers[providerID]?.keys ?? []), ...parseKeyList(rawValue)])
    if (keys.length > 0) providers[providerID] = { keys }
  }

  const rawStrategy = merged.PHOENIX_ROUTING_STRATEGY?.trim().toLowerCase()
  const strategy = rawStrategy === "round-robin" || rawStrategy === "priority" ? rawStrategy : undefined
  const freeOrder = parseKeyList(merged.PHOENIX_FREE_ORDER)

  return {
    ...(strategy ? { strategy } : {}),
    ...(freeOrder.length > 0 ? { freeOrder } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
  }
}

export function loadRouterConfigFromDisk(cwd?: string): PhoenixRouterConfig {
  const envConfig = loadDotEnvConfig(cwd)
  const candidates = [
    process.env.PHOENIX_ROUTER_CONFIG,
    cwd ? path.join(cwd, ".phoenix", "router.json") : undefined,
    path.join(os.homedir(), ".config", "phoenix", "router.json"),
  ].filter((entry): entry is string => Boolean(entry))

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"))
      if (parsed && typeof parsed === "object") {
        const disk = parsed as PhoenixRouterConfig
        const mergedProviders: Record<string, ProviderPoolConfig> = { ...envConfig.providers }
        for (const [providerID, pool] of Object.entries(disk.providers ?? {})) {
          const existing = mergedProviders[providerID]
          mergedProviders[providerID] = {
            ...existing,
            ...pool,
            keys: dedupeKeys([...(pool.keys ?? []), ...(existing?.keys ?? [])]),
          }
        }
        return {
          ...envConfig,
          ...disk,
          providers: mergedProviders,
        }
      }
    } catch {
      continue
    }
  }
  return envConfig
}

export class PhoenixKeyPool {
  private readonly keyCooldowns = new Map<string, KeyCooldown>()
  private readonly modelCooldowns = new Map<string, KeyCooldown>()
  private readonly keyCursors = new Map<string, number>()
  private freeCursor = 0
  private config: PhoenixRouterConfig

  constructor(initialConfig?: PhoenixRouterConfig) {
    this.config = initialConfig ?? {}
  }

  setConfig(next: PhoenixRouterConfig) {
    this.config = next
  }

  reloadFromDisk(cwd?: string) {
    this.config = loadRouterConfigFromDisk(cwd)
  }

  strategyFor(providerID: string): RoutingStrategy {
    const providerStrategy = this.config.providers?.[providerID]?.strategy
    if (providerStrategy === "priority" || providerStrategy === "round-robin") return providerStrategy
    const envStrategy = process.env.PHOENIX_ROUTING_STRATEGY?.trim().toLowerCase()
    if (envStrategy === "round-robin" || envStrategy === "priority") return envStrategy
    if (this.config.strategy === "round-robin" || this.config.strategy === "priority") return this.config.strategy
    return "priority"
  }

  freeProviderOrder(): ReadonlyArray<string> {
    const envOrder = parseKeyList(process.env.PHOENIX_FREE_ORDER).filter((id) => AUTO_FREE_PROVIDERS.has(id))
    if (envOrder.length > 0) return envOrder
    const configOrder = (this.config.freeOrder ?? []).filter((id) => AUTO_FREE_PROVIDERS.has(id))
    if (configOrder.length > 0) return configOrder
    return DEFAULT_FREE_ORDER
  }

  configuredKeysFor(providerID: string): string[] {
    const keys: string[] = []
    const envNames = PROVIDER_ENV_KEYS[providerID]
    if (envNames) {
      keys.push(...parseKeyList(process.env[envNames.multi]))
      for (const singleName of envNames.singles) {
        const single = process.env[singleName]?.trim()
        if (single) keys.push(single)
      }
    } else {
      const dynamicMulti = `PHOENIX_${providerID.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEYS`
      keys.push(...parseKeyList(process.env[dynamicMulti]))
    }
    const configured = this.config.providers?.[providerID]?.keys
    if (configured) keys.push(...configured)
    return dedupeKeys(keys)
  }

  configuredProviderIDs(): string[] {
    const ids = new Set<string>(Object.keys(this.config.providers ?? {}))
    for (const providerID of Object.keys(PROVIDER_ENV_KEYS)) {
      ids.add(providerID)
    }
    for (const envName of Object.keys(process.env)) {
      const match = DYNAMIC_MULTI_KEY_PATTERN.exec(envName)
      if (!match) continue
      ids.add(match[1].toLowerCase().replace(/_/g, "-"))
    }
    return Array.from(ids).filter((providerID) => this.configuredKeysFor(providerID).length > 0)
  }

  keysFor(providerID: string, fallbackKey?: string): string[] {
    const keys = this.configuredKeysFor(providerID)
    if (fallbackKey?.trim()) keys.push(fallbackKey.trim())
    if (providerID === "opencode" && !["1", "true"].includes(process.env.OPENCODE_DISABLE_FREE_MODELS?.toLowerCase() ?? "")) {
      keys.push("public")
    }
    return dedupeKeys(keys)
  }

  private keyId(providerID: string, key: string) {
    return `${providerID}::${key}`
  }

  private modelId(providerID: string, modelID: string) {
    return `${providerID}/${modelID}`
  }

  isKeyHealthy(providerID: string, key: string, now = Date.now()): boolean {
    const cooldown = this.keyCooldowns.get(this.keyId(providerID, key))
    if (!cooldown) return true
    if (cooldown.until <= now) {
      this.keyCooldowns.delete(this.keyId(providerID, key))
      return true
    }
    return false
  }

  isModelHealthy(providerID: string, modelID: string, now = Date.now()): boolean {
    const cooldown = this.modelCooldowns.get(this.modelId(providerID, modelID))
    if (!cooldown) return true
    if (cooldown.until <= now) {
      this.modelCooldowns.delete(this.modelId(providerID, modelID))
      return true
    }
    return false
  }

  markKeyFailed(providerID: string, key: string, status: number, retryAfterMs?: number, now = Date.now()): boolean {
    const failure = classifyFailure(status, retryAfterMs)
    if (!failure) return false
    this.keyCooldowns.set(this.keyId(providerID, key), {
      until: now + failure.durationMs,
      reason: failure.reason,
      status,
    })
    return true
  }

  markModelFailed(
    providerID: string,
    modelID: string,
    status: number,
    retryAfterMs?: number,
    now = Date.now(),
  ): boolean {
    const failure = classifyFailure(status, retryAfterMs)
    if (!failure) return false
    this.modelCooldowns.set(this.modelId(providerID, modelID), {
      until: now + failure.durationMs,
      reason: failure.reason,
      status,
    })
    return true
  }

  markModelUnavailable(providerID: string, modelID: string, status: number, now = Date.now()): void {
    this.modelCooldowns.set(this.modelId(providerID, modelID), {
      until: now + UNAVAILABLE_COOLDOWN_MS,
      reason: "unavailable",
      status,
    })
  }

  selectKey(
    providerID: string,
    options?: {
      readonly fallbackKey?: string
      readonly exclude?: ReadonlySet<string>
      readonly now?: number
      readonly strategy?: RoutingStrategy
    },
  ): string | undefined {
    const now = options?.now ?? Date.now()
    const keys = this.keysFor(providerID, options?.fallbackKey).filter((key) => !options?.exclude?.has(key))
    if (keys.length === 0) return undefined

    const healthy = keys.filter((key) => this.isKeyHealthy(providerID, key, now))
    if (healthy.length === 0) return undefined

    const strategy = options?.strategy ?? this.strategyFor(providerID)
    if (strategy === "round-robin") {
      const cursor = this.keyCursors.get(providerID) ?? 0
      const chosen = healthy[cursor % healthy.length]
      this.keyCursors.set(providerID, (cursor + 1) % Math.max(healthy.length, 1))
      return chosen
    }
    return healthy[0]
  }

  selectFreeModel(
    candidates: ReadonlyArray<FreeModelCandidate>,
    options?: {
      readonly requireTools?: boolean
      readonly now?: number
      readonly strategy?: RoutingStrategy
    },
  ): FreeModelCandidate | undefined {
    const now = options?.now ?? Date.now()
    const requireTools = options?.requireTools ?? true
    const order = this.freeProviderOrder()
    const orderIndex = (providerID: string) => {
      const idx = order.indexOf(providerID)
      return idx === -1 ? order.length : idx
    }

    const eligible = candidates
      .filter((item) => AUTO_FREE_PROVIDERS.has(item.providerID))
      .filter((item) => (!requireTools || item.tools) && this.isModelHealthy(item.providerID, item.modelID, now))
      .filter((item) => this.selectKey(item.providerID, { now }) !== undefined)
      .toSorted((a, b) => {
        const providerDiff = orderIndex(a.providerID) - orderIndex(b.providerID)
        if (providerDiff !== 0) return providerDiff
        return b.context - a.context || a.modelID.localeCompare(b.modelID)
      })

    if (eligible.length === 0) return undefined
    const strategy = options?.strategy ?? this.strategyFor("phoenix")
    if (strategy === "round-robin") {
      const chosen = eligible[this.freeCursor % eligible.length]
      this.freeCursor = (this.freeCursor + 1) % eligible.length
      return chosen
    }
    return eligible[0]
  }
}

export const sharedPhoenixKeyPool = new PhoenixKeyPool(loadRouterConfigFromDisk())
