export * as CheckpointTool from "./checkpoint.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { Effect, Schema } from "effect"
import path from "path"
import { PlanAct } from "../../checkpoint/plan-act.js"
import { ShadowGit } from "../../checkpoint/shadow-git.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { toolFailure } from "../runtime.js"

export const createName = "checkpoint_create"
export const listName = "checkpoint_list"
export const diffName = "checkpoint_diff"
export const restoreName = "checkpoint_restore"

const planAgent = Agent.ID.make("plan")
const AUTO_CHECKPOINT_DEBOUNCE_MS = 10_000
const MUTATING_FILE_TOOLS = new Set(["edit", "write", "patch"])

export const CreateInput = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Short label describing the workspace state before or after a milestone.",
  }),
  allowEmpty: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Create a checkpoint even when no files changed since the previous checkpoint (default: false).",
  }),
})

export const CheckpointSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  timestamp: Schema.Number,
  sessionID: Schema.optionalKey(Schema.String),
})

export const CreateOutput = Schema.Struct({
  checkpoint: CheckpointSchema,
  changedFiles: Schema.Array(Schema.String),
  unchanged: Schema.Boolean,
})

export const ListInput = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: "Maximum number of checkpoints to return (default: 20).",
  }),
})

export const ListOutput = Schema.Struct({
  checkpoints: Schema.Array(CheckpointSchema),
})

export const DiffInput = Schema.Struct({
  fromId: Schema.String.check(Schema.isMinLength(4)).annotate({
    description: "Checkpoint commit ID to diff from.",
  }),
  toId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(4))).annotate({
    description: "Optional target checkpoint commit ID. Omit to diff against the current live workspace.",
  }),
})

export const DiffOutput = Schema.Struct({
  fromId: Schema.String,
  toId: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  diff: Schema.String,
})

export const RestoreInput = Schema.Struct({
  checkpointId: Schema.String.check(Schema.isMinLength(4)).annotate({
    description: "Checkpoint commit ID to restore the workspace back to.",
  }),
  createBackupFirst: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Save a safety backup checkpoint of the current workspace before rolling back (default: true).",
  }),
})

export const RestoreOutput = Schema.Struct({
  restoredId: Schema.String,
  backupId: Schema.optionalKey(Schema.String),
  restoredFiles: Schema.Array(Schema.String),
  removedFiles: Schema.Array(Schema.String),
})

export const Plugin = {
  id: "phoenix.tool.checkpoint",
  effect: Effect.fn("CheckpointTool.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const location = yield* Location.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service
    const storageRoot = path.join(global.home, ".phoenix")
    const lastAutoCheckpoint = new Map<string, number>()

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        // 1. Cline-style Plan mode hardening: block mutating shell commands while in Plan mode.
        if (event.agent === planAgent && event.tool === "shell" && isRecord(event.input)) {
          const command = typeof event.input.command === "string" ? event.input.command : ""
          const check = PlanAct.classifyShellCommand(command)
          if (!check.readOnly) {
            return yield* Effect.fail(
              new ToolFailure({
                message: `Blocked in Plan mode (${check.reason ?? "mutating shell command"}). Switch to Build/Act mode before running mutating commands.`,
              }),
            )
          }
        }

        // 2. Automatic Shadow Git checkpoint before mutating file edits in local workspaces.
        if (!environment.local || !MUTATING_FILE_TOOLS.has(event.tool)) return
        const now = Date.now()
        const key = event.sessionID ?? "default"
        const previous = lastAutoCheckpoint.get(key) ?? 0
        if (now - previous < AUTO_CHECKPOINT_DEBOUNCE_MS) return
        lastAutoCheckpoint.set(key, now)

        yield* Effect.promise(() =>
          ShadowGit.createCheckpoint({
            workspaceDir: location.directory,
            storageRoot,
            label: `Auto checkpoint before ${event.tool}`,
            sessionID: event.sessionID,
          }),
        ).pipe(Effect.catch(() => Effect.void))
      }),
    )

    if (!environment.local) return

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: createName,
          options: { codemode: false, permission: "read" },
          description:
            "Create an isolated Shadow Git checkpoint of the current workspace without modifying the project's own .git history.",
          input: CreateInput,
          output: CreateOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const result = yield* Effect.tryPromise({
                try: () =>
                  ShadowGit.createCheckpoint({
                    workspaceDir: location.directory,
                    storageRoot,
                    label: input.label,
                    sessionID: context.sessionID,
                    allowEmpty: input.allowEmpty,
                  }),
                catch: (error) => new ToolFailure({ message: "Unable to create Shadow Git checkpoint", error }),
              })
              const checkpoint = toCheckpointOutput(result.checkpoint)
              const content = result.unchanged
                ? `Workspace unchanged since checkpoint ${checkpoint.id.slice(0, 8)} ("${checkpoint.label}").`
                : `Created checkpoint ${checkpoint.id.slice(0, 8)} ("${checkpoint.label}") covering ${result.changedFiles.length} file(s).`
              return {
                output: {
                  checkpoint,
                  changedFiles: [...result.changedFiles],
                  unchanged: result.unchanged,
                },
                content,
              }
            }).pipe(Effect.mapError(toolFailure("Unable to create checkpoint"))),
        })

        editor.add({
          name: listName,
          options: { codemode: false, permission: "read" },
          description: "List isolated Shadow Git checkpoints saved for the current workspace (newest first).",
          input: ListInput,
          output: ListOutput,
          execute: (input) =>
            Effect.tryPromise({
              try: () =>
                ShadowGit.listCheckpoints(
                  { workspaceDir: location.directory, storageRoot },
                  input.limit ?? 20,
                ),
              catch: (error) => new ToolFailure({ message: "Unable to list checkpoints", error }),
            }).pipe(
              Effect.map((items) => {
                const checkpoints = items.map(toCheckpointOutput)
                const content =
                  checkpoints.length === 0
                    ? "No Shadow Git checkpoints found for this workspace."
                    : checkpoints
                        .map(
                          (item) =>
                            `${item.id.slice(0, 8)}  ${new Date(item.timestamp).toISOString()}  ${item.label}`,
                        )
                        .join("\n")
                return { output: { checkpoints }, content }
              }),
              Effect.mapError(toolFailure("Unable to list checkpoints")),
            ),
        })

        editor.add({
          name: diffName,
          options: { codemode: false, permission: "read" },
          description:
            "Show files changed and a unified diff between a Shadow Git checkpoint and either the current live workspace or another checkpoint.",
          input: DiffInput,
          output: DiffOutput,
          execute: (input) =>
            Effect.tryPromise({
              try: () =>
                ShadowGit.diffCheckpoint({
                  workspaceDir: location.directory,
                  storageRoot,
                  fromId: input.fromId,
                  toId: input.toId,
                }),
              catch: (error) => new ToolFailure({ message: "Unable to diff checkpoint", error }),
            }).pipe(
              Effect.map((result) => ({
                output: {
                  fromId: result.fromId,
                  toId: result.toId,
                  changedFiles: [...result.changedFiles],
                  diff: result.diff,
                },
                content:
                  result.changedFiles.length === 0
                    ? `No changes between ${result.fromId.slice(0, 8)} and ${result.toId}.`
                    : `Changed files (${result.changedFiles.length}):\n${result.changedFiles.join("\n")}\n\n${result.diff}`,
              })),
              Effect.mapError(toolFailure("Unable to diff checkpoint")),
            ),
        })

        editor.add({
          name: restoreName,
          options: { codemode: false, permission: "edit" },
          description:
            "Roll back the workspace to a previous Shadow Git checkpoint. Automatically saves a pre-rollback backup checkpoint by default.",
          input: RestoreInput,
          output: RestoreOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "edit",
                resources: [location.directory],
                save: ["*"],
                metadata: {
                  checkpointId: input.checkpointId,
                  createBackupFirst: input.createBackupFirst ?? true,
                },
                ...Permission.invocation(context),
              })
              const result = yield* Effect.tryPromise({
                try: () =>
                  ShadowGit.restoreCheckpoint({
                    workspaceDir: location.directory,
                    storageRoot,
                    checkpointId: input.checkpointId,
                    createBackupFirst: input.createBackupFirst ?? true,
                  }),
                catch: (error) => new ToolFailure({ message: "Unable to restore checkpoint", error }),
              })
              const output = {
                restoredId: result.restoredId,
                ...(result.backupId ? { backupId: result.backupId } : {}),
                restoredFiles: [...result.restoredFiles],
                removedFiles: [...result.removedFiles],
              }
              const backupNote = result.backupId ? ` (backup saved at ${result.backupId.slice(0, 8)})` : ""
              const content = `Restored workspace to checkpoint ${result.restoredId.slice(0, 8)}${backupNote}: ${result.restoredFiles.length} file(s) restored, ${result.removedFiles.length} file(s) removed.`
              return { output, content }
            }).pipe(Effect.mapError(toolFailure("Unable to restore checkpoint"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

function toCheckpointOutput(info: ShadowGit.CheckpointInfo) {
  return {
    id: info.id,
    label: info.label,
    timestamp: info.timestamp,
    ...(info.sessionID ? { sessionID: info.sessionID } : {}),
  }
}
