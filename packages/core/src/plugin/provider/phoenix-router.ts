import { define } from "@opencode/plugin/effect/plugin"
import type {
  SessionHttpRequest,
  SessionHttpResponse,
  SessionModelResolve,
  SessionRetry,
} from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Money } from "@opencode/schema/money"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import {
  AUTO_FREE_PROVIDERS,
  type FreeModelCandidate,
  parseRetryAfterMs,
  sharedPhoenixKeyPool,
} from "./phoenix-key-pool.js"

const phoenixProviderID = Provider.ID.phoenix
const autoFreeModelID = Model.ID.make("auto-free")

function isFreeModel(model: {
  readonly id: string
  readonly type?: string
  readonly cost: ReadonlyArray<{
    readonly input: number
    readonly output: number
    readonly cache: { readonly read: number; readonly write: number }
  }>
}): boolean {
  if ((model.type ?? "chat") !== "chat") return false
  const hasPaidCost = model.cost.some(
    (entry) => entry.input > 0 || entry.output > 0 || entry.cache.read > 0 || entry.cache.write > 0,
  )
  if (hasPaidCost) return false
  if (model.cost.length > 0) return true
  return model.id.endsWith(":free")
}

function authHeaderForRequest(
  headers: Headers | Record<string, string>,
  url?: string,
): "x-api-key" | "x-goog-api-key" | "api-key" | "authorization" {
  const has = (name: string) =>
    headers instanceof Headers
      ? headers.has(name)
      : Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())

  if (has("x-api-key") || url?.includes("/anthropic")) return "x-api-key"
  if (has("x-goog-api-key") || url?.includes("/google")) return "x-goog-api-key"
  if (has("api-key")) return "api-key"
  return "authorization"
}

function readAuthKey(headers: Headers): string | undefined {
  const xApiKey = headers.get("x-api-key")
  if (xApiKey) return xApiKey.trim()
  const googKey = headers.get("x-goog-api-key")
  if (googKey) return googKey.trim()
  const apiKey = headers.get("api-key")
  if (apiKey) return apiKey.trim()
  const auth = headers.get("authorization")
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim()
  return undefined
}

function applyAuthKey(headers: Headers, key: string, url?: string) {
  const headerName = authHeaderForRequest(headers, url)
  if (headerName === "authorization") {
    headers.set("Authorization", `Bearer ${key}`)
    return
  }
  headers.set(headerName, key)
}

export const PhoenixRouterPlugin = define({
  id: "phoenix.provider.router",
  effect: Effect.fn(function* (ctx) {
    sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)

    let freeCandidates: FreeModelCandidate[] = []
    const autoFreeSessions = new Set<string>()

    yield* ctx.provider.transform((providers) => {
      sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)

      for (const configuredID of sharedPhoenixKeyPool.configuredProviderIDs()) {
        const id = Provider.ID.make(configuredID)
        const existing = providers.get(id)
        if (!existing || existing.provider.activation === "disabled") continue
        const key = sharedPhoenixKeyPool.configuredKeysFor(configuredID)[0]
        if (!key) continue
        providers.update(id, (provider) => {
          provider.activation = "enabled"
          const currentKey = provider.settings?.apiKey
          if (!currentKey || currentKey === "public") {
            provider.settings = {
              ...provider.settings,
              apiKey: key,
            }
          }
        })
      }

      providers.update(phoenixProviderID, (provider) => {
        provider.name = "Phoenix"
        provider.activation = "enabled"
        provider.package = "@opencode/ai/providers/openai-compatible"
        provider.settings = {
          baseURL: "https://opencode.ai/inference/openai/v1",
          provider: "phoenix",
          apiKey: "public",
        }
      })

      providers.models.update(phoenixProviderID, autoFreeModelID, (model) => {
        model.modelID = autoFreeModelID
        model.name = "Auto Free (OpenCode + OpenRouter + Unorouter)"
        model.capabilities = {
          tools: true,
          input: ["text", "image"],
          output: ["text"],
        }
        model.limit = {
          context: 200_000,
          output: 32_000,
        }
        const zero = Money.USDPerMillionTokens.make(0)
        model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
      })
    })

    yield* ctx.model.transform((models) => {
      const allowedProviders = new Set(
        sharedPhoenixKeyPool.freeProviderOrder().filter((id) => AUTO_FREE_PROVIDERS.has(id)),
      )
      const next: FreeModelCandidate[] = []
      for (const model of models.list()) {
        if (!model.enabled) continue
        if (model.providerID === phoenixProviderID) continue
        if (!allowedProviders.has(model.providerID)) continue
        if (!isFreeModel(model)) continue
        next.push({
          providerID: model.providerID,
          modelID: model.id,
          tools: Boolean(model.capabilities?.tools),
          context: model.limit?.context ?? 0,
        })
      }
      freeCandidates = next
    })

    yield* ctx.session.hook("experimental.model.resolve", (event: SessionModelResolve) =>
      Effect.sync(() => {
        sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)
        if (event.model.providerID !== phoenixProviderID) {
          autoFreeSessions.delete(event.sessionID)
          return
        }
        autoFreeSessions.add(event.sessionID)
        const chosen =
          sharedPhoenixKeyPool.selectFreeModel(freeCandidates, { requireTools: true }) ??
          sharedPhoenixKeyPool.selectFreeModel(freeCandidates, { requireTools: false })
        if (!chosen) return
        event.model = Model.Ref.make({
          providerID: Provider.ID.make(chosen.providerID),
          id: Model.ID.make(chosen.modelID),
        })
      }),
    )

    // Inject pooled keys in `http.request` (after `Auth.toEffect`) so provider-level auth does not overwrite them.
    yield* ctx.session.hook("http.request", (event: SessionHttpRequest) =>
      Effect.sync(() => {
        sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)
        const configured = sharedPhoenixKeyPool.configuredKeysFor(event.model.providerID)
        if (configured.length === 0) return
        const selected = sharedPhoenixKeyPool.selectKey(event.model.providerID)
        if (!selected) return
        applyAuthKey(event.request.headers, selected, event.request.url)
      }),
    )

    yield* ctx.session.hook("http.response", (event: SessionHttpResponse) =>
      Effect.gen(function* () {
        const status = event.response.status
        if (status < 400) return

        const retryAfterMs = parseRetryAfterMs(event.response.headers.get("retry-after"))
        const usedKey = readAuthKey(event.request.headers)
        const tried = new Set<string>()
        if (usedKey) {
          tried.add(usedKey)
          sharedPhoenixKeyPool.markKeyFailed(event.model.providerID, usedKey, status, retryAfterMs)
        }

        const isFailoverStatus = status === 429 || status === 402 || status === 401 || status === 403 || status >= 500
        if (!isFailoverStatus) {
          if (status === 404 || status === 400) {
            sharedPhoenixKeyPool.markModelUnavailable(event.model.providerID, event.model.id, status)
          }
          return
        }

        let nextKey = sharedPhoenixKeyPool.selectKey(event.model.providerID, { exclude: tried })
        if (!nextKey) {
          sharedPhoenixKeyPool.markModelFailed(event.model.providerID, event.model.id, status, retryAfterMs)
          return
        }

        // Read the body once so we can replay across backup keys if the original request was retryable.
        const bodyBytes =
          event.request.method === "GET" || event.request.method === "HEAD"
            ? undefined
            : yield* Effect.tryPromise(() => event.request.clone().arrayBuffer()).pipe(
                Effect.orElseSucceed(() => undefined),
              )

        while (nextKey) {
          tried.add(nextKey)
          const retryHeaders = new Headers(event.request.headers)
          applyAuthKey(retryHeaders, nextKey, event.request.url)

          const attempt = yield* Effect.tryPromise(() =>
            fetch(event.request.url, {
              method: event.request.method,
              headers: retryHeaders,
              body: bodyBytes,
              signal: event.request.signal,
            }),
          ).pipe(Effect.orElseSucceed(() => undefined))

          if (!attempt) break

          if (attempt.status < 400) {
            void event.response.body?.cancel()
            event.response = attempt
            return
          }

          const nextRetryAfter = parseRetryAfterMs(attempt.headers.get("retry-after"))
          sharedPhoenixKeyPool.markKeyFailed(event.model.providerID, nextKey, attempt.status, nextRetryAfter)
          void event.response.body?.cancel()
          event.response = attempt
          nextKey = sharedPhoenixKeyPool.selectKey(event.model.providerID, { exclude: tried })
        }

        sharedPhoenixKeyPool.markModelFailed(
          event.model.providerID,
          event.model.id,
          event.response.status,
          parseRetryAfterMs(event.response.headers.get("retry-after")),
        )
      }),
    )

    yield* ctx.session.hook("retry", (event: SessionRetry) =>
      Effect.sync(() => {
        if (!autoFreeSessions.has(event.sessionID)) return
        const nextCandidate =
          sharedPhoenixKeyPool.selectFreeModel(freeCandidates, { requireTools: true }) ??
          sharedPhoenixKeyPool.selectFreeModel(freeCandidates, { requireTools: false })
        if (!nextCandidate) return
        event.decision = { retry: true, delay: 250 }
      }),
    )
  }),
} satisfies PluginInternal.InternalPlugin)
