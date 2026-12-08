export * as RepoMapTool from "./repo-map.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import { RepoMap } from "../../context/repo-map.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { RelativePath } from "../../schema.js"
import { toolFailure } from "../runtime.js"

export const repoMapName = "repo_map"
export const codeSearchName = "code_search"

const SymbolKindSchema = Schema.Literals([
  "class",
  "interface",
  "type",
  "function",
  "method",
  "struct",
  "enum",
  "trait",
  "const",
])

export const RepoMapInput = Schema.Struct({
  path: Schema.optionalKey(RelativePath).annotate({
    description: "Optional subdirectory to map. Defaults to the current working directory.",
  }),
  focusFiles: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Relative file paths to boost in Personalized PageRank ranking.",
  }),
  focusSymbols: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Symbol names to boost in Personalized PageRank ranking.",
  }),
  maxTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 6000 }))).annotate({
    description: "Approximate token budget for the repository map (default: 1200).",
  }),
})

export const RepoMapOutput = Schema.Struct({
  map: Schema.String,
  indexedFiles: Schema.Int,
  includedFiles: Schema.Int,
  includedSymbols: Schema.Int,
  estimatedTokens: Schema.Int,
  truncated: Schema.Boolean,
})

export const CodeSearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Symbol name, concept, or identifier tokens to search across the codebase index.",
  }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "Optional subdirectory to restrict the search.",
  }),
  kind: Schema.optionalKey(SymbolKindSchema).annotate({
    description: "Optional symbol kind filter (class, interface, type, function, method, struct, enum, trait, const).",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: "Maximum number of ranked symbol hits to return (default: 20).",
  }),
})

export const CodeSearchHitSchema = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  kind: SymbolKindSchema,
  line: Schema.Int,
  signature: Schema.String,
  exported: Schema.Boolean,
  score: Schema.Number,
})

export const CodeSearchOutput = Schema.Struct({
  hits: Schema.Array(CodeSearchHitSchema),
  indexedFiles: Schema.Int,
  totalMatches: Schema.Int,
})

export function formatSearchHits(result: RepoMap.CodeSearchResult): string {
  if (result.hits.length === 0) {
    return `No matching symbols found across ${result.indexedFiles} indexed files.`
  }
  const lines = result.hits.map(
    (hit) => `${hit.path}:${hit.line} [${hit.kind}] ${hit.signature} (score=${hit.score})`,
  )
  if (result.totalMatches > result.hits.length) {
    lines.push("", `Showing top ${result.hits.length} of ${result.totalMatches} matches (${result.indexedFiles} files indexed).`)
  }
  return lines.join("\n")
}

export const Plugin = {
  id: "phoenix.tool.context",
  effect: Effect.fn("RepoMapTool.Plugin")(function* (ctx: Context) {
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service

    const injectRepoMap = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        if (!environment.local) return
        if (!(repoMapName in event.tools) && !("execute" in event.tools)) return
        const result = yield* Effect.promise(() =>
          RepoMap.buildRepoMap({
            root: location.directory,
            maxTokens: 600,
          }),
        ).pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!result || result.includedSymbols === 0) return
        const header = [
          "# Phoenix Repository Map (auto-ranked by symbol reference PageRank)",
          `Indexed ${result.indexedFiles} files; showing top ${result.includedSymbols} symbols across ${result.includedFiles} files. Use \`repo_map\` or \`code_search\` for deeper views.`,
          "",
          result.map,
        ].join("\n")
        event.system.push(SystemPart.make(header))
      })

    yield* ctx.session.hook("context", injectRepoMap)

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: repoMapName,
          options: { codemode: false, permission: "read" },
          description:
            "Generate an Aider-style, PageRank-ranked repository map showing the most structurally important files and symbol signatures within a token budget. Use this first to understand codebase architecture before reading individual files.",
          input: RepoMapInput,
          output: RepoMapOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const subPath = input.path === "undefined" || input.path === "null" ? undefined : input.path
              const target = yield* access.resolve({ path: subPath ?? ".", kind: "directory" })
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: "read",
                resources: [target.resource],
                save: ["*"],
                metadata: {
                  root: subPath ?? ".",
                  maxTokens: input.maxTokens,
                },
                ...Permission.invocation(context),
              })
              const result = yield* Effect.tryPromise({
                try: () =>
                  RepoMap.buildRepoMap({
                    root: location.directory,
                    subPath,
                    focusFiles: input.focusFiles,
                    focusSymbols: input.focusSymbols,
                    maxTokens: input.maxTokens,
                  }),
                catch: (error) => new ToolFailure({ message: `Unable to build repository map`, error }),
              })
              const summary = [
                `Repository map (${result.includedSymbols} symbols across ${result.includedFiles}/${result.indexedFiles} files, ~${result.estimatedTokens} tokens):`,
                "",
                result.map,
              ].join("\n")
              return {
                output: {
                  map: result.map,
                  indexedFiles: result.indexedFiles,
                  includedFiles: result.includedFiles,
                  includedSymbols: result.includedSymbols,
                  estimatedTokens: result.estimatedTokens,
                  truncated: result.truncated,
                },
                content: summary,
                metadata: {
                  indexedFiles: result.indexedFiles,
                  includedFiles: result.includedFiles,
                  includedSymbols: result.includedSymbols,
                  truncated: result.truncated,
                },
              }
            }).pipe(Effect.mapError(toolFailure("Unable to build repository map"))),
        })

        editor.add({
          name: codeSearchName,
          options: { codemode: false, permission: "read" },
          description:
            "Search symbols (classes, interfaces, types, functions, methods, structs) across the codebase using hybrid lexical + PageRank structural ranking.",
          input: CodeSearchInput,
          output: CodeSearchOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const subPath = input.path === "undefined" || input.path === "null" ? undefined : input.path
              const target = yield* access.resolve({ path: subPath ?? ".", kind: "directory" })
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: "read",
                resources: [target.resource],
                save: ["*"],
                metadata: {
                  query: input.query,
                  path: subPath,
                  kind: input.kind,
                  limit: input.limit,
                },
                ...Permission.invocation(context),
              })
              const result = yield* Effect.tryPromise({
                try: () =>
                  RepoMap.searchCodeIndex({
                    root: location.directory,
                    query: input.query,
                    subPath,
                    kind: input.kind,
                    limit: input.limit,
                  }),
                catch: (error) => new ToolFailure({ message: `Unable to search code index`, error }),
              })
              return {
                output: {
                  hits: [...result.hits],
                  indexedFiles: result.indexedFiles,
                  totalMatches: result.totalMatches,
                },
                content: formatSearchHits(result),
                metadata: {
                  indexedFiles: result.indexedFiles,
                  totalMatches: result.totalMatches,
                  returned: result.hits.length,
                },
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to search codebase for ${input.query}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
