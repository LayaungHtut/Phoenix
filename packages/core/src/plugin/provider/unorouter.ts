import { define } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Option, Schema } from "effect"
import { Money } from "@opencode/schema/money"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { Integration } from "../../integration.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { activeCredential } from "./credential-settings.js"
import { sharedPhoenixKeyPool } from "./phoenix-key-pool.js"
import { ProviderRefresh } from "./refresh.js"

const integrationID = Integration.ID.make("unorouter")
const providerID = Provider.ID.unorouter
const defaultBaseURL = "https://api.unorouter.ai/v1"

const ModelsResponse = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
})

const DiscoveredModel = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  context_length: Schema.optional(Schema.Finite),
  pricing: Schema.optional(
    Schema.Struct({
      prompt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      completion: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    }),
  ),
})
const decodeModel = Schema.decodeUnknownOption(DiscoveredModel)

type UnorouterModel = {
  readonly id: string
  readonly name: string
  readonly context: number
  readonly free: boolean
}

function isZeroCost(value: string | number | undefined): boolean {
  if (value === undefined) return false
  const num = typeof value === "number" ? value : Number(value)
  return Number.isFinite(num) && num === 0
}

function resolveBaseURL(): string {
  const configured = process.env.PHOENIX_UNOROUTER_BASE_URL || process.env.UNOROUTER_BASE_URL
  return (configured?.trim() || defaultBaseURL).replace(/\/+$/, "")
}

export const UnorouterPlugin = define({
  id: "phoenix.provider.unorouter",
  effect: Effect.fn(function* (ctx) {
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
    const cache = yield* SharedCache.Service

    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = "Unorouter"
      })
      editor.method.update({
        integrationID,
        method: { type: "key", label: "Unorouter API key" },
      })
    })

    const discovered = yield* ProviderRefresh.start({
      integrationID,
      initial: [] as ReadonlyArray<UnorouterModel>,
      active: ctx.integration.connection.active(integrationID),
      reload: ctx.provider.reload(),
      load: Effect.fn("UnorouterPlugin.load")(function* (_, options) {
        sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)
        const { connection, credential } = yield* activeCredential(ctx, integrationID)
        const storedKey = credential?.type === "key" ? credential.key : undefined
        const apiKey = sharedPhoenixKeyPool.selectKey("unorouter", { fallbackKey: storedKey })
        if (!apiKey) return { connection, value: [] as ReadonlyArray<UnorouterModel>, poll: false }
        const baseURL = resolveBaseURL()
        const models = yield* cache
          .get({
            key: `phoenix-unorouter-models:${baseURL}`,
            ...options,
            load: fetchUnorouterModels(http, baseURL, apiKey, ctx.app),
          })
          .pipe(Effect.orElseSucceed((): ReadonlyArray<UnorouterModel> => []))
        return { connection, value: models, poll: true }
      }),
    })

    yield* ctx.provider.transform((providers) => {
      sharedPhoenixKeyPool.reloadFromDisk(ctx.location.directory)
      const apiKey = sharedPhoenixKeyPool.selectKey("unorouter")
      if (!apiKey && discovered.current.length === 0) return

      providers.update(providerID, (provider) => {
        provider.name = "Unorouter"
        provider.activation = "enabled"
        provider.package = "@opencode/ai/providers/openai-compatible"
        provider.integrationID = integrationID
        provider.settings = {
          ...provider.settings,
          baseURL: resolveBaseURL(),
          provider: "unorouter",
          apiKey: apiKey ?? "",
        }
      })

      for (const item of discovered.current) {
        providers.models.update(providerID, item.id, (model) => {
          model.modelID = Model.ID.make(item.id)
          model.name = item.name
          model.capabilities = {
            tools: true,
            input: ["text"],
            output: ["text"],
          }
          model.limit.context = item.context
          if (item.free) {
            const zero = Money.USDPerMillionTokens.make(0)
            model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
          }
        })
      }
    })
  }),
} satisfies PluginInternal.InternalPlugin)

function fetchUnorouterModels(http: HttpClient.HttpClient, baseURL: string, apiKey: string, app: App.Info) {
  return http
    .execute(
      HttpClientRequest.get(`${baseURL}/models`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(apiKey),
        HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ModelsResponse)),
      Effect.map((response): ReadonlyArray<UnorouterModel> =>
        response.data.flatMap((raw) => {
          const parsed = Option.getOrUndefined(decodeModel(raw))
          if (!parsed) return []
          const hasPricing =
            parsed.pricing?.prompt !== undefined || parsed.pricing?.completion !== undefined
          const free = hasPricing
            ? isZeroCost(parsed.pricing?.prompt) && isZeroCost(parsed.pricing?.completion)
            : parsed.id.endsWith(":free")
          return [
            {
              id: parsed.id,
              name: parsed.name || parsed.id,
              context: parsed.context_length && parsed.context_length > 0 ? parsed.context_length : 128_000,
              free,
            },
          ]
        }),
      ),
      Effect.timeout(Duration.seconds(10)),
    )
}
