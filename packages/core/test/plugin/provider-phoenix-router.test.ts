import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { sharedPhoenixKeyPool } from "@opencode/core/plugin/provider/phoenix-key-pool"
import { PhoenixRouterPlugin } from "@opencode/core/plugin/provider/phoenix-router"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Money } from "@opencode/schema/money"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const addPhoenixRouter = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* PhoenixRouterPlugin.effect(host)
})

const seedCatalog = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  const providers = yield* Provider.Service
  yield* integrations.transform((draft) => {
    draft.method.update({ integrationID: Integration.ID.make("openrouter"), method: { type: "key" } })
    draft.method.update({ integrationID: Integration.ID.make("opencode"), method: { type: "key" } })
    draft.method.update({ integrationID: Integration.ID.make("openai"), method: { type: "key" } })
  })
  yield* providers.transform((draft) => {
    draft.update(Provider.ID.openrouter, (provider) => {
      provider.package = "@opencode/ai/providers/openrouter"
      provider.integrationID = Integration.ID.make("openrouter")
    })
    draft.models.update(Provider.ID.openrouter, Model.ID.make("qwen/qwen3-coder:free"), (model) => {
      model.name = "Qwen3 Coder Free"
      model.capabilities = { tools: true, input: ["text"], output: ["text"] }
      model.limit = { context: 128_000, output: 16_000 }
      const zero = Money.USDPerMillionTokens.make(0)
      model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
    })

    draft.update(Provider.ID.opencode, (provider) => {
      provider.activation = "enabled"
      provider.package = "@opencode/ai/providers/openai-compatible"
      provider.integrationID = Integration.ID.make("opencode")
      provider.settings = { apiKey: "public" }
    })

    draft.update(Provider.ID.openai, (provider) => {
      provider.activation = "disabled"
      provider.package = "@opencode/ai/providers/openai"
      provider.integrationID = Integration.ID.make("openai")
    })
  })
})

describe("PhoenixRouterPlugin", () => {
  it.live("activates providers with pooled keys, replaces opencode public placeholder, and respects disabled", () =>
    withEnv(
      {
        PHOENIX_OPENROUTER_API_KEYS: "or-pool-1,or-pool-2",
        PHOENIX_OPENCODE_API_KEYS: "oc-pool-1",
        PHOENIX_OPENAI_API_KEYS: "oa-pool-1",
      },
      () =>
        Effect.gen(function* () {
          yield* seedCatalog
          yield* addPhoenixRouter()

          const providers = yield* Provider.Service
          const models = yield* Model.Service

          const openrouter = yield* providers.get(Provider.ID.openrouter)
          expect(openrouter?.activation).toBe("enabled")
          expect(openrouter?.settings?.apiKey).toBe("or-pool-1")

          const opencode = yield* providers.get(Provider.ID.opencode)
          expect(opencode?.settings?.apiKey).toBe("oc-pool-1")

          const openai = yield* providers.get(Provider.ID.openai)
          expect(openai?.activation).toBe("disabled")

          const available = yield* models.available()
          expect(available.some((m) => m.providerID === Provider.ID.openrouter && m.id === "qwen/qwen3-coder:free")).toBe(
            true,
          )
        }),
    ),
  )

  it.live("injects and rotates pooled keys on http.request after Auth.toEffect", () =>
    withEnv(
      {
        PHOENIX_ROUTING_STRATEGY: "round-robin",
        PHOENIX_OPENROUTER_API_KEYS: "or-rr-1,or-rr-2",
      },
      () =>
        Effect.gen(function* () {
          yield* seedCatalog
          yield* addPhoenixRouter()

          const hooks = yield* PluginHooks.Service
          const req1 = new Request("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: "Bearer stale-placeholder" },
          })
          const req2 = new Request("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: "Bearer stale-placeholder" },
          })

          const scope = {
            sessionID: Session.ID.make("ses_test"),
            agent: Agent.ID.make("build"),
            kind: "primary" as const,
            model: Model.Ref.make({ providerID: Provider.ID.openrouter, id: Model.ID.make("qwen/qwen3-coder:free") }),
          }

          const out1 = yield* hooks.trigger("session", "http.request", { ...scope, request: req1, response: undefined })
          const out2 = yield* hooks.trigger("session", "http.request", { ...scope, request: req2, response: undefined })

          expect(out1.request.headers.get("authorization")).toBe("Bearer or-rr-1")
          expect(out2.request.headers.get("authorization")).toBe("Bearer or-rr-2")
        }),
    ),
  )

  it.live("does not overwrite existing opencode OAuth credential with public when no pool keys are configured", () =>
    withEnv(
      {
        PHOENIX_OPENCODE_API_KEYS: undefined,
        OPENCODE_API_KEY: undefined,
      },
      () =>
        Effect.gen(function* () {
          yield* seedCatalog
          yield* addPhoenixRouter()
          // Clear any disk-loaded opencode keys from the repo's own .env so we test the unconfigured case.
          sharedPhoenixKeyPool.setConfig({})

          const hooks = yield* PluginHooks.Service
          const req = new Request("https://opencode.ai/inference/openai/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: "Bearer oauth-access-token" },
          })

          // Simulate a provider with no configured keys in the pool by using a provider without .env keys.
          const out = yield* hooks.trigger("session", "http.request", {
            sessionID: Session.ID.make("ses_test"),
            agent: Agent.ID.make("build"),
            kind: "primary",
            model: Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-sonnet-4-6") }),
            request: req,
            response: undefined,
          })

          expect(out.request.headers.get("authorization")).toBe("Bearer oauth-access-token")
        }),
    ),
  )

  it.live("auto-free only resolves to free chat models from opencode, openrouter, and unorouter", () =>
    withEnv(
      {
        PHOENIX_FREE_ORDER: "anthropic,openrouter,opencode,unorouter",
        PHOENIX_OPENROUTER_API_KEYS: "or-pool-1",
        PHOENIX_ANTHROPIC_API_KEYS: "ant-pool-1",
        PHOENIX_OPENCODE_API_KEYS: undefined,
      },
      () =>
        Effect.gen(function* () {
          const integrations = yield* Integration.Service
          const providers = yield* Provider.Service
          const zero = Money.USDPerMillionTokens.make(0)
          const paid = Money.USDPerMillionTokens.make(1)

          yield* integrations.transform((draft) => {
            draft.method.update({ integrationID: Integration.ID.make("openrouter"), method: { type: "key" } })
            draft.method.update({ integrationID: Integration.ID.make("anthropic"), method: { type: "key" } })
          })
          yield* providers.transform((draft) => {
            draft.update(Provider.ID.make("anthropic"), (provider) => {
              provider.activation = "enabled"
              provider.package = "@opencode/ai/providers/anthropic"
              provider.integrationID = Integration.ID.make("anthropic")
            })
            draft.models.update(Provider.ID.make("anthropic"), Model.ID.make("claude-free-fake:free"), (model) => {
              model.type = "chat"
              model.capabilities = { tools: true, input: ["text"], output: ["text"] }
              model.limit = { context: 1_000_000, output: 16_000 }
              model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
            })

            draft.update(Provider.ID.openrouter, (provider) => {
              provider.package = "@opencode/ai/providers/openrouter"
              provider.integrationID = Integration.ID.make("openrouter")
            })
            // Paid model (output > 0 despite input === 0) must be excluded.
            draft.models.update(Provider.ID.openrouter, Model.ID.make("paid/output-only:free"), (model) => {
              model.type = "chat"
              model.capabilities = { tools: true, input: ["text"], output: ["text"] }
              model.limit = { context: 1_000_000, output: 16_000 }
              model.cost = [{ input: zero, output: paid, cache: { read: zero, write: zero } }]
            })
            // Non-chat free model must be excluded.
            draft.models.update(Provider.ID.openrouter, Model.ID.make("respan/span-01-lite:free"), (model) => {
              model.type = "decision"
              model.capabilities = { tools: true, input: ["text"], output: ["text"] }
              model.limit = { context: 1_000_000, output: 16_000 }
              model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
            })
            // Legitimate free chat model from openrouter must be selected.
            draft.models.update(Provider.ID.openrouter, Model.ID.make("qwen/qwen3-coder:free"), (model) => {
              model.type = "chat"
              model.capabilities = { tools: true, input: ["text"], output: ["text"] }
              model.limit = { context: 128_000, output: 16_000 }
              model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
            })
          })

          yield* addPhoenixRouter()
          // Ensure model transforms have materialized freeCandidates.
          const models = yield* Model.Service
          yield* models.available()

          const hooks = yield* PluginHooks.Service
          const resolved = yield* hooks.trigger("session", "experimental.model.resolve", {
            sessionID: Session.ID.make("ses_auto_free"),
            agent: Agent.ID.make("build"),
            kind: "primary",
            model: Model.Ref.make({ providerID: Provider.ID.phoenix, id: Model.ID.make("auto-free") }),
          })

          expect(resolved.model.providerID).toBe(Provider.ID.openrouter)
          expect(resolved.model.id).toBe(Model.ID.make("qwen/qwen3-coder:free"))
        }),
    ),
  )
})
