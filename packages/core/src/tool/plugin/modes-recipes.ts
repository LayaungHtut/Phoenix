export * as ModesRecipesTool from "./modes-recipes.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import path from "path"
import { CustomModes } from "../../modes/custom-modes.js"
import { Recipes } from "../../modes/recipes.js"
import { Location } from "../../location.js"
import { toolFailure } from "../runtime.js"

export const modeListName = "mode_list"
export const recipeListName = "recipe_list"
export const recipeRunName = "recipe_run"

const ModeSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  kind: Schema.Literals(["primary", "subagent"]),
  source: Schema.Literals(["builtin", "global", "project"]),
  allowTools: Schema.Array(Schema.String),
  denyTools: Schema.Array(Schema.String),
  fileGlobs: Schema.Array(Schema.String),
})

const RecipeParamSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  required: Schema.Boolean,
  default: Schema.optionalKey(Schema.String),
})

const RecipeSummarySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  mode: Schema.optionalKey(Schema.String),
  extensions: Schema.Array(Schema.String),
  parameters: Schema.Array(RecipeParamSchema),
  source: Schema.Literals(["global", "project"]),
})

export const ModeListOutput = Schema.Struct({
  modes: Schema.Array(ModeSchema),
})

export const RecipeListOutput = Schema.Struct({
  recipes: Schema.Array(RecipeSummarySchema),
})

export const RecipeRunInput = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Recipe ID to load and render.",
  }),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "Key-value parameter map used to fill {{param}} placeholders in the recipe.",
  }),
})

export const RecipeRunOutput = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mode: Schema.optionalKey(Schema.String),
  extensions: Schema.Array(Schema.String),
  prompt: Schema.String,
  resolvedParams: Schema.Record(Schema.String, Schema.String),
})

export const Plugin = {
  id: "phoenix.modes.recipes",
  effect: Effect.fn("ModesRecipesTool.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const location = yield* Location.Service
    const globalDir = path.join(global.home, ".phoenix")

    const modes = yield* Effect.promise(() =>
      CustomModes.discoverCustomModes({
        workspaceDir: location.directory,
        globalDir,
      }),
    ).pipe(Effect.catch(() => Effect.succeed(CustomModes.BUILTIN_MODES)))

    // Register built-in Phoenix modes (architect, debug, review) + any .phoenix/modes/*.md custom modes.
    yield* ctx.agent.transform((editor) => {
      for (const mode of modes) {
        const agentID = Agent.ID.make(mode.id)
        editor.update(agentID, (item) => {
          item.name = Agent.Name.make(mode.name)
          item.description = mode.description
          item.mode = mode.kind
          item.instructions = {
            selected: mode.instructions,
            unselected: `You are no longer in ${mode.name} mode. Previous ${mode.name} mode restrictions no longer apply.`,
          }
          for (const denied of mode.denyTools) {
            item.permissions.push({ action: denied, resource: "*", effect: "deny" })
          }
          for (const allowed of mode.allowTools) {
            if (mode.fileGlobs.length > 0 && (allowed === "edit" || allowed === "read")) {
              item.permissions.push({ action: allowed, resource: "*", effect: "deny" })
              for (const glob of mode.fileGlobs) {
                item.permissions.push({ action: allowed, resource: glob, effect: "allow" })
              }
              continue
            }
            item.permissions.push({ action: allowed, resource: "*", effect: "allow" })
          }
        })
      }
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: modeListName,
          options: { codemode: false, permission: "read" },
          description:
            "List all Phoenix built-in and custom modes (from ~/.phoenix/modes/*.md and .phoenix/modes/*.md) with their tool and file restrictions.",
          input: Schema.Struct({}),
          output: ModeListOutput,
          execute: () =>
            Effect.tryPromise({
              try: () =>
                CustomModes.discoverCustomModes({
                  workspaceDir: location.directory,
                  globalDir,
                }),
              catch: (error) => new ToolFailure({ message: "Unable to list Phoenix modes", error }),
            }).pipe(
              Effect.map((discovered) => {
                const items = discovered.map((m) => ({
                  id: m.id,
                  name: m.name,
                  description: m.description,
                  kind: m.kind,
                  source: m.source,
                  allowTools: [...m.allowTools],
                  denyTools: [...m.denyTools],
                  fileGlobs: [...m.fileGlobs],
                }))
                const content = items
                  .map((m) => `- ${m.id} (${m.name}, ${m.source}/${m.kind}): ${m.description}`)
                  .join("\n")
                return { output: { modes: items }, content }
              }),
              Effect.mapError(toolFailure("Unable to list Phoenix modes")),
            ),
        })

        editor.add({
          name: recipeListName,
          options: { codemode: false, permission: "read" },
          description:
            "List portable Phoenix recipes discovered from ~/.phoenix/recipes and .phoenix/recipes (.yaml, .yml, .json, .md).",
          input: Schema.Struct({}),
          output: RecipeListOutput,
          execute: () =>
            Effect.tryPromise({
              try: () =>
                Recipes.discoverRecipes({
                  workspaceDir: location.directory,
                  globalDir,
                }),
              catch: (error) => new ToolFailure({ message: "Unable to list Phoenix recipes", error }),
            }).pipe(
              Effect.map((discovered) => {
                const recipes = discovered.map((r) => ({
                  id: r.id,
                  name: r.name,
                  description: r.description,
                  ...(r.mode ? { mode: r.mode } : {}),
                  extensions: [...r.extensions],
                  parameters: r.parameters.map((p) => ({
                    name: p.name,
                    ...(p.description ? { description: p.description } : {}),
                    required: p.required,
                    ...(p.default !== undefined ? { default: p.default } : {}),
                  })),
                  source: r.source,
                }))
                const content =
                  recipes.length === 0
                    ? "No recipes found. Add .yaml, .json, or .md recipe files to .phoenix/recipes/ or ~/.phoenix/recipes/."
                    : recipes
                        .map((r) => {
                          const params = r.parameters.map((p) => (p.required ? p.name : `${p.name}?`)).join(", ")
                          return `- ${r.id} (${r.source}): ${r.description}${params ? ` [params: ${params}]` : ""}`
                        })
                        .join("\n")
                return { output: { recipes }, content }
              }),
              Effect.mapError(toolFailure("Unable to list Phoenix recipes")),
            ),
        })

        editor.add({
          name: recipeRunName,
          options: { codemode: false, permission: "read" },
          description:
            "Load and render a portable Phoenix recipe by ID with parameter substitution, returning the resolved workflow prompt, recommended mode, and required extensions.",
          input: RecipeRunInput,
          output: RecipeRunOutput,
          execute: (input) =>
            Effect.gen(function* () {
              const discovered = yield* Effect.tryPromise({
                try: () =>
                  Recipes.discoverRecipes({
                    workspaceDir: location.directory,
                    globalDir,
                  }),
                catch: (error) => new ToolFailure({ message: "Unable to load recipes", error }),
              })
              const recipe = discovered.find((item) => item.id === input.id)
              if (!recipe) {
                return yield* Effect.fail(
                  new ToolFailure({
                    message: `Recipe "${input.id}" not found. Run recipe_list to see available recipes.`,
                  }),
                )
              }
              const rendered = yield* Effect.try({
                try: () => Recipes.renderRecipe(recipe, input.params ?? {}),
                catch: (error) =>
                  new ToolFailure({
                    message: error instanceof Error ? error.message : `Unable to render recipe "${input.id}"`,
                    error,
                  }),
              })
              const header = [
                `Recipe: ${rendered.name} (${rendered.id})`,
                rendered.mode ? `Recommended mode: ${rendered.mode}` : undefined,
                rendered.extensions.length > 0 ? `Extensions: ${rendered.extensions.join(", ")}` : undefined,
                "",
                rendered.prompt,
              ]
                .filter((line) => line !== undefined)
                .join("\n")
              return {
                output: {
                  id: rendered.id,
                  name: rendered.name,
                  ...(rendered.mode ? { mode: rendered.mode } : {}),
                  extensions: [...rendered.extensions],
                  prompt: rendered.prompt,
                  resolvedParams: { ...rendered.resolvedParams },
                },
                content: header,
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to run recipe ${input.id}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
