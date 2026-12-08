export * as ShadowGit from "./shadow-git.js"

import crypto from "crypto"
import fs from "fs/promises"
import path from "path"
import { gitExecutable } from "../util/git-executable.js"

export interface CheckpointContext {
  readonly workspaceDir: string
  readonly storageRoot: string
}

export interface CreateCheckpointOptions extends CheckpointContext {
  readonly label: string
  readonly sessionID?: string
  readonly allowEmpty?: boolean
}

export interface CheckpointInfo {
  readonly id: string
  readonly label: string
  readonly timestamp: number
  readonly sessionID?: string
}

export interface CreateCheckpointResult {
  readonly checkpoint: CheckpointInfo
  readonly changedFiles: readonly string[]
  readonly unchanged: boolean
}

export interface DiffCheckpointResult {
  readonly fromId: string
  readonly toId: string | "workspace"
  readonly changedFiles: readonly string[]
  readonly diff: string
}

export interface RestoreCheckpointResult {
  readonly restoredId: string
  readonly backupId?: string
  readonly restoredFiles: readonly string[]
  readonly removedFiles: readonly string[]
}

const SHADOW_EXCLUDES = [
  ".git/",
  ".git",
  "node_modules/",
  "dist/",
  "build/",
  "out/",
  "target/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".cache/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "coverage/",
  "*.log",
].join("\n")

const MAX_DIFF_CHARS = 32_000

export function shadowDirForWorkspace(workspaceDir: string, storageRoot: string): string {
  const normalized = path.resolve(workspaceDir)
  const hash = crypto.createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 16)
  return path.join(path.resolve(storageRoot), "phoenix-checkpoints", hash)
}

export async function initShadowRepo(ctx: CheckpointContext): Promise<string> {
  const workspaceDir = path.resolve(ctx.workspaceDir)
  const shadowDir = shadowDirForWorkspace(workspaceDir, ctx.storageRoot)
  const headPath = path.join(shadowDir, "HEAD")

  const exists = await fs
    .stat(headPath)
    .then(() => true)
    .catch(() => false)

  if (!exists) {
    await fs.mkdir(shadowDir, { recursive: true })
    await runBareGit(shadowDir, ["init", "--bare"])
    const configPath = path.join(shadowDir, "config")
    const existingConfig = await fs.readFile(configPath, "utf8").catch(() => "")
    const phoenixConfig = [
      existingConfig.trimEnd(),
      "[user]",
      "\tname = Phoenix Checkpoint",
      "\temail = checkpoint@phoenix.local",
      "[core]",
      "\tautocrlf = false",
      "\tlongpaths = true",
      "[commit]",
      "\tgpgsign = false",
      "",
    ].join("\n")
    await fs.writeFile(configPath, phoenixConfig, "utf8")
  }

  const excludePath = path.join(shadowDir, "info", "exclude")
  await fs.mkdir(path.dirname(excludePath), { recursive: true })
  await fs.writeFile(excludePath, `${SHADOW_EXCLUDES}\n`, "utf8")
  return shadowDir
}

export async function createCheckpoint(options: CreateCheckpointOptions): Promise<CreateCheckpointResult> {
  const workspaceDir = path.resolve(options.workspaceDir)
  const shadowDir = await initShadowRepo(options)

  await runShadowGit(shadowDir, workspaceDir, ["add", "-A"])

  const hasHead = await hasShadowHead(shadowDir, workspaceDir)
  const staged = await listStagedFiles(shadowDir, workspaceDir, hasHead)

  if (hasHead && staged.length === 0 && !options.allowEmpty) {
    const existing = await readLatestCheckpoint(shadowDir, workspaceDir)
    if (existing) {
      return { checkpoint: existing, changedFiles: [], unchanged: true }
    }
  }

  const label = options.label.trim() || "Checkpoint"
  const message = encodeCommitMessage(label, options.sessionID)
  const commitArgs = ["commit", "-m", message, "--no-verify"]
  if (staged.length === 0) commitArgs.push("--allow-empty")

  await runShadowGit(shadowDir, workspaceDir, commitArgs)
  const latest = await readLatestCheckpoint(shadowDir, workspaceDir)
  if (!latest) {
    throw new Error("Shadow Git checkpoint commit succeeded but HEAD could not be read")
  }

  return {
    checkpoint: latest,
    changedFiles: staged,
    unchanged: false,
  }
}

export async function listCheckpoints(ctx: CheckpointContext, limit = 30): Promise<readonly CheckpointInfo[]> {
  const workspaceDir = path.resolve(ctx.workspaceDir)
  const shadowDir = shadowDirForWorkspace(workspaceDir, ctx.storageRoot)
  if (!(await hasShadowHead(shadowDir, workspaceDir))) return []

  const clamped = Math.max(1, Math.min(200, limit))
  const out = await runShadowGit(shadowDir, workspaceDir, [
    "log",
    `-${clamped}`,
    "--format=%H%x1f%ct%x1f%s",
  ])

  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseLogLine(line))
    .filter((item): item is CheckpointInfo => item !== undefined)
}

export async function diffCheckpoint(
  ctx: CheckpointContext & { readonly fromId: string; readonly toId?: string },
): Promise<DiffCheckpointResult> {
  const workspaceDir = path.resolve(ctx.workspaceDir)
  const shadowDir = await initShadowRepo(ctx)
  await verifyCommitExists(shadowDir, workspaceDir, ctx.fromId)

  if (ctx.toId) {
    await verifyCommitExists(shadowDir, workspaceDir, ctx.toId)
    const names = await runShadowGit(shadowDir, workspaceDir, ["diff", "--name-only", ctx.fromId, ctx.toId])
    const rawDiff = await runShadowGit(shadowDir, workspaceDir, ["diff", ctx.fromId, ctx.toId])
    return {
      fromId: ctx.fromId,
      toId: ctx.toId,
      changedFiles: splitNonEmptyLines(names),
      diff: truncateDiff(rawDiff),
    }
  }

  // Stage into shadow index so untracked workspace files appear in diff against checkpoint.
  await runShadowGit(shadowDir, workspaceDir, ["add", "-A"])
  const names = await runShadowGit(shadowDir, workspaceDir, ["diff", "--cached", "--name-only", ctx.fromId])
  const rawDiff = await runShadowGit(shadowDir, workspaceDir, ["diff", "--cached", ctx.fromId])
  return {
    fromId: ctx.fromId,
    toId: "workspace",
    changedFiles: splitNonEmptyLines(names),
    diff: truncateDiff(rawDiff),
  }
}

export async function restoreCheckpoint(
  ctx: CheckpointContext & { readonly checkpointId: string; readonly createBackupFirst?: boolean },
): Promise<RestoreCheckpointResult> {
  const workspaceDir = path.resolve(ctx.workspaceDir)
  const shadowDir = await initShadowRepo(ctx)
  await verifyCommitExists(shadowDir, workspaceDir, ctx.checkpointId)

  const backup =
    ctx.createBackupFirst !== false
      ? await createCheckpoint({
          workspaceDir,
          storageRoot: ctx.storageRoot,
          label: `Pre-rollback backup (before restoring ${ctx.checkpointId.slice(0, 8)})`,
        })
      : undefined

  // Refresh shadow index to discover files created after the target checkpoint.
  await runShadowGit(shadowDir, workspaceDir, ["add", "-A"])
  const currentTracked = new Set(splitNonEmptyLines(await runShadowGit(shadowDir, workspaceDir, ["ls-files"])))
  const targetTracked = new Set(
    splitNonEmptyLines(await runShadowGit(shadowDir, workspaceDir, ["ls-tree", "-r", "--name-only", ctx.checkpointId])),
  )

  const removedFiles: string[] = []
  for (const relPath of currentTracked) {
    if (targetTracked.has(relPath)) continue
    const absPath = path.join(workspaceDir, relPath)
    await fs.rm(absPath, { force: true }).catch(() => {})
    removedFiles.push(relPath)
  }

  const restoredFiles = Array.from(targetTracked).toSorted()
  if (restoredFiles.length > 0) {
    await runShadowGit(shadowDir, workspaceDir, ["checkout", ctx.checkpointId, "--", "."])
  }

  // Sync shadow index with restored workspace.
  await runShadowGit(shadowDir, workspaceDir, ["add", "-A"])

  return {
    restoredId: ctx.checkpointId,
    backupId: backup?.checkpoint.id,
    restoredFiles,
    removedFiles: removedFiles.toSorted(),
  }
}

async function runBareGit(shadowDir: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn([gitExecutable(), `--git-dir=${shadowDir}`, ...args], {
    cwd: shadowDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    throw new Error(`Shadow git command failed (git ${args.join(" ")}): ${stderr.trim() || stdout.trim()}`)
  }
  return stdout
}

async function runShadowGit(shadowDir: string, workspaceDir: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn([gitExecutable(), `--git-dir=${shadowDir}`, `--work-tree=${workspaceDir}`, ...args], {
    cwd: workspaceDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    throw new Error(`Shadow git command failed (git ${args.join(" ")}): ${stderr.trim() || stdout.trim()}`)
  }
  return stdout
}

async function hasShadowHead(shadowDir: string, workspaceDir: string): Promise<boolean> {
  try {
    await runShadowGit(shadowDir, workspaceDir, ["rev-parse", "--verify", "HEAD"])
    return true
  } catch {
    return false
  }
}

async function verifyCommitExists(shadowDir: string, workspaceDir: string, id: string): Promise<void> {
  try {
    await runShadowGit(shadowDir, workspaceDir, ["cat-file", "-e", `${id}^{commit}`])
  } catch {
    throw new Error(`Checkpoint not found: ${id}`)
  }
}

async function listStagedFiles(shadowDir: string, workspaceDir: string, hasHead: boolean): Promise<string[]> {
  const args = hasHead ? ["diff", "--cached", "--name-only"] : ["ls-files"]
  const out = await runShadowGit(shadowDir, workspaceDir, args)
  return splitNonEmptyLines(out)
}

async function readLatestCheckpoint(shadowDir: string, workspaceDir: string): Promise<CheckpointInfo | undefined> {
  const out = await runShadowGit(shadowDir, workspaceDir, ["log", "-1", "--format=%H%x1f%ct%x1f%s"])
  return parseLogLine(out.trim())
}

function encodeCommitMessage(label: string, sessionID?: string): string {
  const cleanLabel = label.replace(/[\r\n]+/g, " ").trim()
  if (!sessionID) return cleanLabel
  return `[session:${sessionID}] ${cleanLabel}`
}

function parseLogLine(line: string): CheckpointInfo | undefined {
  const parts = line.split("\x1f")
  const id = parts[0]?.trim()
  const seconds = Number(parts[1])
  const subject = parts[2]?.trim() ?? ""
  if (!id || Number.isNaN(seconds)) return undefined

  const sessionMatch = /^\[session:([^\]]+)\]\s*(.*)$/.exec(subject)
  return {
    id,
    timestamp: seconds * 1000,
    sessionID: sessionMatch?.[1],
    label: sessionMatch?.[2] ?? subject,
  }
}

function splitNonEmptyLines(input: string): string[] {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function truncateDiff(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) return diff
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at ${MAX_DIFF_CHARS} characters)`
}
