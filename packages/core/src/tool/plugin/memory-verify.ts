export * as MemoryVerifyTool from "./memory-verify.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import path from "path"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { ProjectMemory } from "../../memory/project-memory.js"
import { Permission } from "../../permission.js"
import { SandboxPolicy } from "../../shell/sandbox-policy.js"
import { AutoVerify } from "../../testing/auto-verify.js"
import { toolFailure } from "../runtime.js"

export const memorySaveName = "memory_save"
export const memorySearchName = "memory_search"
export const memoryDeleteName = "memory_delete"
export const autoVerifyName = "auto_verify"

const MemoryCategorySchema = Schema.Literals([
  "architecture",
  "convention",
  "decision",
  "gotcha",
  "command",
  "preference",
])

const MemoryEntrySchema = Schema.Struct({
  id: Schema.String,
  category: MemoryCategorySchema,
  title: Schema.String,
  content: Schema.String,
  tags: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})

export const MemorySaveInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({
    description: "Optional existing memory ID to update in place. Omit to create a new memory entry.",
  }),
  category: MemoryCategorySchema.annotate({
    description: "Category of project knowledge: architecture, convention, decision, gotcha, command, or preference.",
  }),
  title: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Short, searchable title for this project memory.",
  }),
  content: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Concise, durable fact or rule to remember across sessions.",
  }),
  tags: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Optional lowercase keyword tags for faster retrieval.",
  }),
})

export const MemorySearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Optional keywords to search across memory titles, tags, and content. Omit to list recent memories.",
  }),
  category: Schema.optionalKey(MemoryCategorySchema).annotate({
    description: "Optional category filter.",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: "Maximum number of memory entries to return (default: 20).",
  }),
})

export const MemoryDeleteInput = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "ID of the project memory entry to delete.",
  }),
})

export const AutoVerifyInput = Schema.Struct({
  command: Schema.optionalKey(Schema.String).annotate({
    description: "Optional test or typecheck command to run. Omit to auto-detect the project's test runner.",
  }),
  subdir: Schema.optionalKey(Schema.String).annotate({
    description: "Optional relative subdirectory inside the workspace to run verification in.",
  }),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2000, maximum: 300_000 }))).annotate({
    description: "Timeout in milliseconds (default: 60000).",
  }),
})

const ParsedFailureSchema = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  message: Schema.String,
})

export const AutoVerifyOutput = Schema.Struct({
  command: Schema.String,
  runner: Schema.Literals(["bun", "npm", "pnpm", "cargo", "go", "pytest", "custom"]),
  passed: Schema.Boolean,
  exitCode: Schema.Int,
  durationMs: Schema.Int,
  failures: Schema.Array(ParsedFailureSchema),
  outputTail: Schema.String,
})

export const Plugin = {
  id: "phoenix.memory.verify",
  effect: Effect.fn("MemoryVerifyTool.Plugin")(function* (ctx: Context) {
    const location = yield* Location.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service

    // Automatically inject persistent project memory into local sessions.
    const injectProjectMemory = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        if (!environment.local) return
        const entries = yield* Effect.promise(() => ProjectMemory.loadMemories(location.directory)).pipe(
          Effect.catch(() => Effect.succeed([] as readonly ProjectMemory.MemoryEntry[])),
        )
        const block = ProjectMemory.formatMemoryForPrompt(entries, 2400)
        if (block) event.system.push(SystemPart.make(block))
      })

    yield* ctx.session.hook("context", injectProjectMemory)

    if (!environment.local) return

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: memorySaveName,
          options: { codemode: false, permission: "edit" },
          description:
            "Save or update a durable project memory entry in .phoenix/memory.json so Phoenix remembers architectural decisions, conventions, commands, and gotchas across sessions.",
          input: MemorySaveInput,
          output: MemoryEntrySchema,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "edit",
                resources: [ProjectMemory.memoryFilePath(location.directory)],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const saved = yield* Effect.tryPromise({
                try: () => ProjectMemory.saveMemory(location.directory, input),
                catch: (error) => new ToolFailure({ message: "Unable to save project memory", error }),
              })
              return {
                output: { ...saved, tags: [...saved.tags] },
                content: `Saved project memory "${saved.title}" (${saved.id}) in .phoenix/memory.json.`,
              }
            }).pipe(Effect.mapError(toolFailure("Unable to save project memory"))),
        })

        editor.add({
          name: memorySearchName,
          options: { codemode: false, permission: "read" },
          description: "Search or list persistent project memories stored in .phoenix/memory.json.",
          input: MemorySearchInput,
          output: Schema.Struct({ entries: Schema.Array(MemoryEntrySchema) }),
          execute: (input) =>
            Effect.tryPromise({
              try: () => ProjectMemory.searchMemory(location.directory, input),
              catch: (error) => new ToolFailure({ message: "Unable to search project memory", error }),
            }).pipe(
              Effect.map((entries) => {
                const list = entries.map((e) => ({ ...e, tags: [...e.tags] }))
                const content =
                  list.length === 0
                    ? "No matching project memories found in .phoenix/memory.json."
                    : list
                        .map(
                          (e) =>
                            `- [${e.id}] (${e.category}) ${e.title}: ${e.content}${e.tags.length > 0 ? ` [${e.tags.join(", ")}]` : ""}`,
                        )
                        .join("\n")
                return { output: { entries: list }, content }
              }),
              Effect.mapError(toolFailure("Unable to search project memory")),
            ),
        })

        editor.add({
          name: memoryDeleteName,
          options: { codemode: false, permission: "edit" },
          description: "Delete an outdated project memory entry by ID from .phoenix/memory.json.",
          input: MemoryDeleteInput,
          output: Schema.Struct({ id: Schema.String, deleted: Schema.Boolean }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "edit",
                resources: [ProjectMemory.memoryFilePath(location.directory)],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const deleted = yield* Effect.tryPromise({
                try: () => ProjectMemory.deleteMemory(location.directory, input.id),
                catch: (error) => new ToolFailure({ message: "Unable to delete project memory", error }),
              })
              return {
                output: { id: input.id, deleted },
                content: deleted
                  ? `Deleted project memory "${input.id}".`
                  : `Project memory "${input.id}" was not found.`,
              }
            }).pipe(Effect.mapError(toolFailure("Unable to delete project memory"))),
        })

        editor.add({
          name: autoVerifyName,
          options: { codemode: false, permission: "shell" },
          description:
            "Auto-detect and run the project's test or verification suite, returning structured pass/fail results and parsed error locations for rapid repair loops.",
          input: AutoVerifyInput,
          output: AutoVerifyOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const targetDir = input.subdir
                ? path.resolve(location.directory, input.subdir)
                : location.directory

              const commandToCheck =
                input.command ??
                (yield* Effect.promise(() => AutoVerify.detectTestRunner(targetDir)))?.command

              if (!commandToCheck) {
                return yield* Effect.fail(
                  new ToolFailure({
                    message: "Could not auto-detect a test runner. Pass an explicit `command` to auto_verify.",
                  }),
                )
              }

              const sandboxConfig = yield* Effect.promise(() => SandboxPolicy.loadSandboxConfig(location.directory))
              const evaluation = SandboxPolicy.evaluateShellPolicy({
                command: commandToCheck,
                config: sandboxConfig,
                cwd: targetDir,
                workspaceDir: location.directory,
              })
              if (evaluation.decision === "deny") {
                return yield* Effect.fail(
                  new ToolFailure({
                    message: `auto_verify command blocked by sandbox policy: ${evaluation.reason ?? "denied"}`,
                  }),
                )
              }

              yield* permission.assert({
                action: "shell",
                resources: [commandToCheck],
                save: [commandToCheck],
                metadata: { command: commandToCheck, cwd: targetDir },
                ...Permission.invocation(context),
              })

              const result = yield* Effect.tryPromise({
                try: () =>
                  AutoVerify.runAutoVerify({
                    workspaceDir: targetDir,
                    command: commandToCheck,
                    timeoutMs: input.timeoutMs,
                  }),
                catch: (error) => new ToolFailure({ message: "Verification run failed to execute", error }),
              })

              const failures = result.failures.map((f) => ({
                ...(f.file ? { file: f.file } : {}),
                ...(f.line !== undefined ? { line: f.line } : {}),
                message: f.message,
              }))

              const summaryLines = [
                result.passed
                  ? `PASS: "${result.command}" succeeded in ${result.durationMs}ms.`
                  : `FAIL: "${result.command}" exited with code ${result.exitCode} in ${result.durationMs}ms.`,
              ]
              if (failures.length > 0) {
                summaryLines.push("", "Parsed failures:")
                for (const item of failures) {
                  const loc = item.file ? `${item.file}${item.line ? `:${item.line}` : ""} — ` : ""
                  summaryLines.push(`- ${loc}${item.message}`)
                }
              }
              if (!result.passed && result.outputTail) {
                summaryLines.push("", "Output tail:", result.outputTail)
              }

              return {
                output: {
                  command: result.command,
                  runner: result.runner,
                  passed: result.passed,
                  exitCode: result.exitCode,
                  durationMs: result.durationMs,
                  failures,
                  outputTail: result.outputTail,
                },
                content: summaryLines.join("\n"),
              }
            }).pipe(Effect.mapError(toolFailure("Unable to run auto_verify"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
