export * as SandboxPolicyTool from "./sandbox-policy.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { isRecord } from "@opencode/util/record"
import { Effect, Schema } from "effect"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { SandboxPolicy } from "../../shell/sandbox-policy.js"
import { toolFailure } from "../runtime.js"

export const statusName = "sandbox_status"

export const StatusInput = Schema.Struct({
  command: Schema.optionalKey(Schema.String).annotate({
    description: "Optional shell command to dry-run evaluate against the active sandbox and approval policy.",
  }),
})

export const StatusOutput = Schema.Struct({
  sandboxMode: Schema.Literals(["read-only", "workspace-write", "danger-full-access"]),
  approvalPolicy: Schema.Literals(["on-request", "untrusted", "never"]),
  allowNetwork: Schema.Boolean,
  deniedPaths: Schema.Array(Schema.String),
  allowedCommands: Schema.Array(Schema.String),
  source: Schema.Literals(["default", "env", "project"]),
  evaluation: Schema.optionalKey(
    Schema.Struct({
      decision: Schema.Literals(["allow", "escalate", "deny"]),
      matchedRule: Schema.optionalKey(Schema.String),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
})

export const Plugin = {
  id: "phoenix.tool.sandbox",
  effect: Effect.fn("SandboxPolicyTool.Plugin")(function* (ctx: Context) {
    const location = yield* Location.Service
    const permission = yield* Permission.Service

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool !== "shell" || !isRecord(event.input)) return
        const command = typeof event.input.command === "string" ? event.input.command : ""
        if (!command.trim()) return

        const cwd = typeof event.input.workdir === "string" ? event.input.workdir : undefined
        const config = yield* Effect.promise(() => SandboxPolicy.loadSandboxConfig(location.directory))
        const evaluation = SandboxPolicy.evaluateShellPolicy({
          command,
          config,
          cwd,
          workspaceDir: location.directory,
        })

        if (evaluation.decision === "allow") return

        if (evaluation.decision === "deny") {
          return yield* Effect.fail(
            new ToolFailure({
              message: `Sandbox policy denied command (${evaluation.matchedRule ?? "policy"}): ${evaluation.reason ?? "blocked by sandbox"}`,
            }),
          )
        }

        // Escalate commands that cross sandbox boundaries through Permission.Service.
        yield* permission
          .assert({
            action: "sandbox_escalation",
            resources: [command],
            save: [command],
            metadata: {
              sandboxMode: evaluation.sandboxMode,
              approvalPolicy: evaluation.approvalPolicy,
              matchedRule: evaluation.matchedRule,
              reason: evaluation.reason,
            },
            sessionID: event.sessionID,
            agent: event.agent,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new ToolFailure({
                  message: `Sandbox escalation blocked (${evaluation.matchedRule ?? "policy"}): ${evaluation.reason ?? "denied"}`,
                  error,
                }),
            ),
          )
      }),
    )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: statusName,
          options: { codemode: false, permission: "read" },
          description:
            "Inspect Phoenix's active Codex-style sandbox mode, approval policy, protected paths, and optionally dry-run evaluate a shell command.",
          input: StatusInput,
          output: StatusOutput,
          execute: (input) =>
            Effect.tryPromise({
              try: () => SandboxPolicy.loadSandboxConfig(location.directory),
              catch: (error) => new ToolFailure({ message: "Unable to load sandbox policy", error }),
            }).pipe(
              Effect.map((config) => {
                const evaluation = input.command
                  ? SandboxPolicy.evaluateShellPolicy({
                      command: input.command,
                      config,
                      workspaceDir: location.directory,
                    })
                  : undefined

                const lines = [
                  `Sandbox mode: ${config.sandboxMode} (source: ${config.source})`,
                  `Approval policy: ${config.approvalPolicy}`,
                  `Network access: ${config.allowNetwork ? "allowed" : "restricted"}`,
                  `Protected paths: ${config.deniedPaths.join(", ")}`,
                ]
                if (evaluation) {
                  lines.push(
                    `Dry-run "${input.command}": ${evaluation.decision}${evaluation.reason ? ` (${evaluation.reason})` : ""}`,
                  )
                }

                return {
                  output: {
                    sandboxMode: config.sandboxMode,
                    approvalPolicy: config.approvalPolicy,
                    allowNetwork: config.allowNetwork,
                    deniedPaths: [...config.deniedPaths],
                    allowedCommands: [...config.allowedCommands],
                    source: config.source,
                    ...(evaluation
                      ? {
                          evaluation: {
                            decision: evaluation.decision,
                            ...(evaluation.matchedRule ? { matchedRule: evaluation.matchedRule } : {}),
                            ...(evaluation.reason ? { reason: evaluation.reason } : {}),
                          },
                        }
                      : {}),
                  },
                  content: lines.join("\n"),
                }
              }),
              Effect.mapError(toolFailure("Unable to inspect sandbox policy")),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
