export * as BackgroundBrowserTool from "./background-browser.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import path from "path"
import { BackgroundTasks } from "../../background/task-runner.js"
import { BrowserDriver } from "../../browser/browser-driver.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { SandboxPolicy } from "../../shell/sandbox-policy.js"
import { toolFailure } from "../runtime.js"

export const bgStartName = "bg_task_start"
export const bgStatusName = "bg_task_status"
export const bgCancelName = "bg_task_cancel"
export const browserActionName = "browser_action"

const TaskSnapshotSchema = Schema.Struct({
  id: Schema.String,
  workspaceDir: Schema.String,
  cwd: Schema.String,
  label: Schema.String,
  command: Schema.String,
  status: Schema.Literals(["running", "completed", "failed", "cancelled"]),
  startedAt: Schema.Number,
  finishedAt: Schema.optionalKey(Schema.Number),
  exitCode: Schema.optionalKey(Schema.Int),
  outputTail: Schema.String,
})

export const BgStartInput = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Short human-readable label for the background coding task.",
  }),
  command: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Shell command to run asynchronously in the background.",
  }),
  cwd: Schema.optionalKey(Schema.String).annotate({
    description: "Optional relative subdirectory inside the workspace.",
  }),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 1_800_000 }))).annotate({
    description: "Maximum runtime in milliseconds before automatic cancellation (default: 600000).",
  }),
})

export const BgStatusInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({
    description: "Background task ID to inspect. Omit to list all background tasks for this workspace.",
  }),
})

export const BgCancelInput = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Background task ID to cancel.",
  }),
})

export const BrowserActionInputSchema = Schema.Struct({
  action: Schema.Literals(["inspect", "screenshot", "click", "fill", "evaluate"]).annotate({
    description: "Browser automation action to run against the target URL.",
  }),
  url: Schema.String.check(Schema.isMinLength(4)).annotate({
    description: "Target http:// or https:// URL.",
  }),
  selector: Schema.optionalKey(Schema.String).annotate({
    description: "CSS selector for click or fill actions.",
  }),
  value: Schema.optionalKey(Schema.String).annotate({
    description: "Text value for fill action.",
  }),
  expression: Schema.optionalKey(Schema.String).annotate({
    description: "JavaScript expression for evaluate action.",
  }),
  screenshotPath: Schema.optionalKey(Schema.String).annotate({
    description: "Output PNG path for screenshot action.",
  }),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2000, maximum: 60_000 }))).annotate({
    description: "Navigation/action timeout in milliseconds (default: 20000).",
  }),
})

export const BrowserActionOutputSchema = Schema.Struct({
  engine: Schema.Literals(["playwright", "http-fallback"]),
  url: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  title: Schema.String,
  textExcerpt: Schema.String,
  links: Schema.Array(Schema.String),
  evaluated: Schema.optionalKey(Schema.String),
  screenshotPath: Schema.optionalKey(Schema.String),
})

export const Plugin = {
  id: "phoenix.background.browser",
  effect: Effect.fn("BackgroundBrowserTool.Plugin")(function* (ctx: Context) {
    const location = yield* Location.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service

    yield* ctx.tool
      .transform((editor) => {
        if (environment.local) {
          editor.add({
            name: bgStartName,
            options: { codemode: false, permission: "shell" },
            description:
              "Start a long-running build, test, or coding job asynchronously in the background and return its task ID immediately.",
            input: BgStartInput,
            output: TaskSnapshotSchema,
            execute: (input, context) =>
              Effect.gen(function* () {
                const targetCwd = input.cwd ? path.resolve(location.directory, input.cwd) : location.directory
                const sandboxConfig = yield* Effect.promise(() => SandboxPolicy.loadSandboxConfig(location.directory))
                const evaluation = SandboxPolicy.evaluateShellPolicy({
                  command: input.command,
                  config: sandboxConfig,
                  cwd: targetCwd,
                  workspaceDir: location.directory,
                })
                if (evaluation.decision === "deny") {
                  return yield* Effect.fail(
                    new ToolFailure({
                      message: `Background task blocked by sandbox policy: ${evaluation.reason ?? "denied"}`,
                    }),
                  )
                }

                yield* permission.assert({
                  action: "shell",
                  resources: [input.command],
                  save: [input.command],
                  metadata: { label: input.label, command: input.command, cwd: targetCwd },
                  ...Permission.invocation(context),
                })

                const snapshot = BackgroundTasks.startBackgroundTask({
                  workspaceDir: location.directory,
                  label: input.label,
                  command: input.command,
                  cwd: input.cwd,
                  timeoutMs: input.timeoutMs,
                })

                return {
                  output: toTaskOutput(snapshot),
                  content: `Started background task ${snapshot.id} ("${snapshot.label}") in ${snapshot.cwd}. Use bg_task_status to inspect progress.`,
                }
              }).pipe(Effect.mapError(toolFailure("Unable to start background task"))),
          })

          editor.add({
            name: bgStatusName,
            options: { codemode: false, permission: "read" },
            description:
              "Check the status and recent log output of a background task by ID, or list all background tasks for this workspace.",
            input: BgStatusInput,
            output: Schema.Struct({ tasks: Schema.Array(TaskSnapshotSchema) }),
            execute: (input) =>
              Effect.sync(() => {
                if (input.id) {
                  const found = BackgroundTasks.getBackgroundTask(input.id)
                  if (!found) {
                    return {
                      output: { tasks: [] },
                      content: `Background task "${input.id}" not found.`,
                    }
                  }
                  const summary = [
                    `Task ${found.id} (${found.label}): ${found.status}${found.exitCode !== undefined ? ` (exit ${found.exitCode})` : ""}`,
                    found.outputTail ? `\nOutput:\n${found.outputTail}` : "(no output yet)",
                  ].join("\n")
                  return { output: { tasks: [toTaskOutput(found)] }, content: summary }
                }

                const list = BackgroundTasks.listBackgroundTasks(location.directory).map(toTaskOutput)
                const content =
                  list.length === 0
                    ? "No background tasks recorded for this workspace."
                    : list
                        .map(
                          (item) =>
                            `- ${item.id} [${item.status}] ${item.label}${item.exitCode !== undefined ? ` (exit ${item.exitCode})` : ""}`,
                        )
                        .join("\n")
                return { output: { tasks: list }, content }
              }),
          })

          editor.add({
            name: bgCancelName,
            options: { codemode: false, permission: "shell" },
            description: "Cancel a running background task by ID.",
            input: BgCancelInput,
            output: Schema.Struct({ cancelled: Schema.Boolean, task: Schema.optionalKey(TaskSnapshotSchema) }),
            execute: (input) =>
              Effect.sync(() => {
                const task = BackgroundTasks.cancelBackgroundTask(input.id)
                if (!task) {
                  return {
                    output: { cancelled: false },
                    content: `Background task "${input.id}" not found.`,
                  }
                }
                return {
                  output: { cancelled: true, task: toTaskOutput(task) },
                  content: `Cancelled background task ${task.id} ("${task.label}").`,
                }
              }),
          })
        }

        editor.add({
          name: browserActionName,
          options: { codemode: false, permission: "webfetch" },
          description:
            "Inspect or interact with a live http(s) web page (inspect, screenshot, click, fill, evaluate). Uses Playwright Chromium when available and falls back to lightweight HTTP/HTML inspection for inspect.",
          input: BrowserActionInputSchema,
          output: BrowserActionOutputSchema,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "webfetch",
                resources: [input.url],
                save: [input.url],
                metadata: { action: input.action, url: input.url },
                ...Permission.invocation(context),
              })

              const screenshotPath =
                input.screenshotPath && !path.isAbsolute(input.screenshotPath)
                  ? path.resolve(location.directory, input.screenshotPath)
                  : input.screenshotPath

              const result = yield* Effect.tryPromise({
                try: () =>
                  BrowserDriver.runBrowserAction({
                    ...input,
                    screenshotPath,
                  }),
                catch: (error) =>
                  new ToolFailure({
                    message: error instanceof Error ? error.message : `Browser action failed on ${input.url}`,
                    error,
                  }),
              })

              const lines = [
                `[${result.engine}] ${result.title || result.url} (HTTP ${result.status ?? "n/a"})`,
                result.screenshotPath ? `Screenshot saved: ${result.screenshotPath}` : undefined,
                result.evaluated !== undefined ? `Evaluated: ${result.evaluated}` : undefined,
                "",
                result.textExcerpt.slice(0, 2000),
              ].filter((line) => line !== undefined)

              return {
                output: {
                  engine: result.engine,
                  url: result.url,
                  ...(result.status !== undefined ? { status: result.status } : {}),
                  title: result.title,
                  textExcerpt: result.textExcerpt,
                  links: [...result.links],
                  ...(result.evaluated !== undefined ? { evaluated: result.evaluated } : {}),
                  ...(result.screenshotPath ? { screenshotPath: result.screenshotPath } : {}),
                },
                content: lines.join("\n"),
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to run browser action on ${input.url}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

function toTaskOutput(snapshot: BackgroundTasks.BackgroundTaskSnapshot) {
  return {
    id: snapshot.id,
    workspaceDir: snapshot.workspaceDir,
    cwd: snapshot.cwd,
    label: snapshot.label,
    command: snapshot.command,
    status: snapshot.status,
    startedAt: snapshot.startedAt,
    ...(snapshot.finishedAt !== undefined ? { finishedAt: snapshot.finishedAt } : {}),
    ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
    outputTail: snapshot.outputTail,
  }
}
