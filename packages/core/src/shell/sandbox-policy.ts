export * as SandboxPolicy from "./sandbox-policy.js"

import fs from "fs/promises"
import path from "path"
import { PlanAct } from "../checkpoint/plan-act.js"

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"
export type ApprovalPolicy = "on-request" | "untrusted" | "never"
export type PolicyDecision = "allow" | "escalate" | "deny"

export interface SandboxConfig {
  readonly sandboxMode: SandboxMode
  readonly approvalPolicy: ApprovalPolicy
  readonly allowNetwork: boolean
  readonly deniedPaths: readonly string[]
  readonly allowedCommands: readonly string[]
  readonly source: "default" | "env" | "project"
}

export interface PolicyEvaluation {
  readonly decision: PolicyDecision
  readonly sandboxMode: SandboxMode
  readonly approvalPolicy: ApprovalPolicy
  readonly reason?: string
  readonly matchedRule?: string
}

const DEFAULT_DENIED_PATHS = [
  ".env",
  ".env.local",
  ".env.production",
  ".ssh/",
  "id_rsa",
  "id_ed25519",
  ".aws/credentials",
  ".npmrc",
] as const

const CATASTROPHIC_PATTERNS: readonly { readonly rule: string; readonly regex: RegExp; readonly reason: string }[] = [
  { rule: "root-wipe", regex: /\brm\s+[^\n]*-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\s+(?:\/|~|\*|\$HOME)(?:\s|$)/i, reason: "destructive recursive deletion of root or home directory" },
  { rule: "disk-wipe", regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|format\s+[a-z]:|diskpart|dd\s+[^\n]*of=\/dev\/)/i, reason: "low-level disk formatting or overwrite command" },
  { rule: "fork-bomb", regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb detected" },
  { rule: "system-power", regex: /\b(?:shutdown|reboot|halt|poweroff)\b/i, reason: "host power/reboot command" },
]

const NETWORK_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget|http|xh|nc|ncat|netcat|ssh|scp|sftp|rsync|telnet|ftp)\b/i,
  /\b(?:invoke-webrequest|invoke-restmethod|iwr|irm)\b/i,
  /\bgit\s+(?:push|pull|fetch|clone|ls-remote)\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|publish|dlx)\b/i,
  /\b(?:pip|pip3|uv\s+pip|cargo)\s+(?:install|add|publish)\b/i,
]

export async function loadSandboxConfig(workspaceDir: string): Promise<SandboxConfig> {
  const base: SandboxConfig = {
    sandboxMode: parseSandboxMode(process.env.PHOENIX_SANDBOX_MODE) ?? "workspace-write",
    approvalPolicy: parseApprovalPolicy(process.env.PHOENIX_APPROVAL_POLICY) ?? "on-request",
    allowNetwork: process.env.PHOENIX_SANDBOX_NETWORK === "1" || process.env.PHOENIX_SANDBOX_NETWORK === "true",
    deniedPaths: [...DEFAULT_DENIED_PATHS],
    allowedCommands: [],
    source:
      process.env.PHOENIX_SANDBOX_MODE || process.env.PHOENIX_APPROVAL_POLICY || process.env.PHOENIX_SANDBOX_NETWORK
        ? "env"
        : "default",
  }

  const projectConfigPath = path.join(path.resolve(workspaceDir), ".phoenix", "sandbox.json")
  const raw = await fs.readFile(projectConfigPath, "utf8").catch(() => undefined)
  if (!raw) return base

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const sandboxMode = parseSandboxMode(typeof parsed.sandboxMode === "string" ? parsed.sandboxMode : undefined) ?? base.sandboxMode
    const approvalPolicy =
      parseApprovalPolicy(typeof parsed.approvalPolicy === "string" ? parsed.approvalPolicy : undefined) ?? base.approvalPolicy
    const allowNetwork = typeof parsed.allowNetwork === "boolean" ? parsed.allowNetwork : base.allowNetwork
    const deniedPaths = Array.isArray(parsed.deniedPaths)
      ? parsed.deniedPaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : base.deniedPaths
    const allowedCommands = Array.isArray(parsed.allowedCommands)
      ? parsed.allowedCommands.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : base.allowedCommands

    return {
      sandboxMode,
      approvalPolicy,
      allowNetwork,
      deniedPaths,
      allowedCommands,
      source: "project",
    }
  } catch {
    return base
  }
}

export function evaluateShellPolicy(input: {
  readonly command: string
  readonly config: SandboxConfig
  readonly cwd?: string
  readonly workspaceDir?: string
}): PolicyEvaluation {
  const { command, config } = input
  const trimmed = command.trim()
  if (!trimmed) {
    return { decision: "allow", sandboxMode: config.sandboxMode, approvalPolicy: config.approvalPolicy }
  }

  // Always block catastrophic host-destructive commands regardless of mode.
  for (const rule of CATASTROPHIC_PATTERNS) {
    if (rule.regex.test(trimmed)) {
      return {
        decision: "deny",
        sandboxMode: config.sandboxMode,
        approvalPolicy: config.approvalPolicy,
        matchedRule: rule.rule,
        reason: `Blocked catastrophic command: ${rule.reason}`,
      }
    }
  }

  if (config.sandboxMode === "danger-full-access") {
    return { decision: "allow", sandboxMode: config.sandboxMode, approvalPolicy: config.approvalPolicy }
  }

  // Explicitly allowlisted command prefixes bypass non-catastrophic checks.
  for (const prefix of config.allowedCommands) {
    if (trimmed === prefix || trimmed.startsWith(`${prefix} `)) {
      return { decision: "allow", sandboxMode: config.sandboxMode, approvalPolicy: config.approvalPolicy }
    }
  }

  // Check secret/sensitive path references.
  for (const denied of config.deniedPaths) {
    if (referencesDeniedPath(trimmed, denied)) {
      return boundaryOutcome(config, "denied-path", `Command references protected path "${denied}"`)
    }
  }

  // Check workspace boundary escape when cwd is provided.
  if (input.cwd && input.workspaceDir && !isInsideWorkspace(input.cwd, input.workspaceDir)) {
    return boundaryOutcome(config, "cwd-outside-workspace", `Working directory "${input.cwd}" is outside the workspace`)
  }

  // Check read-only mode constraint.
  const classification = PlanAct.classifyShellCommand(trimmed)
  if (config.sandboxMode === "read-only" && !classification.readOnly) {
    return boundaryOutcome(
      config,
      "read-only-sandbox",
      `Read-only sandbox blocks mutating command (${classification.reason ?? "not allowlisted"})`,
    )
  }

  // Check network constraint when allowNetwork is false.
  if (!config.allowNetwork && isNetworkCommand(trimmed)) {
    return boundaryOutcome(config, "network-disabled", "Network access is disabled in the current sandbox mode")
  }

  // Under "untrusted" approval policy, escalate any non-read-only command for user confirmation.
  if (config.approvalPolicy === "untrusted" && !classification.readOnly) {
    return {
      decision: "escalate",
      sandboxMode: config.sandboxMode,
      approvalPolicy: config.approvalPolicy,
      matchedRule: "untrusted-policy",
      reason: `Untrusted approval policy requires confirmation for mutating command (${classification.reason ?? "write/exec"})`,
    }
  }

  return { decision: "allow", sandboxMode: config.sandboxMode, approvalPolicy: config.approvalPolicy }
}

function boundaryOutcome(config: SandboxConfig, matchedRule: string, reason: string): PolicyEvaluation {
  const decision: PolicyDecision = config.approvalPolicy === "never" ? "deny" : "escalate"
  return {
    decision,
    sandboxMode: config.sandboxMode,
    approvalPolicy: config.approvalPolicy,
    matchedRule,
    reason,
  }
}

function isNetworkCommand(command: string): boolean {
  return NETWORK_PATTERNS.some((pattern) => pattern.test(command))
}

function referencesDeniedPath(command: string, deniedPath: string): boolean {
  const escaped = deniedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const regex = new RegExp(`(?:^|[\\s"'=/:\\\\])${escaped}(?:$|[\\s"'/:\\\\])`, "i")
  return regex.test(command)
}

function isInsideWorkspace(targetDir: string, workspaceDir: string): boolean {
  const resolvedTarget = path.resolve(targetDir)
  const resolvedWorkspace = path.resolve(workspaceDir)
  const rel = path.relative(resolvedWorkspace, resolvedTarget)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function parseSandboxMode(value: string | undefined): SandboxMode | undefined {
  if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") return value
  return undefined
}

function parseApprovalPolicy(value: string | undefined): ApprovalPolicy | undefined {
  if (value === "on-request" || value === "untrusted" || value === "never") return value
  return undefined
}
