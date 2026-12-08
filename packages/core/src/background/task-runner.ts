export * as BackgroundTasks from "./task-runner.js"

import crypto from "crypto"
import path from "path"

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "cancelled"

export interface BackgroundTaskSnapshot {
  readonly id: string
  readonly workspaceDir: string
  readonly cwd: string
  readonly label: string
  readonly command: string
  readonly status: BackgroundTaskStatus
  readonly startedAt: number
  readonly finishedAt?: number
  readonly exitCode?: number
  readonly outputTail: string
}

export interface StartBackgroundTaskOptions {
  readonly workspaceDir: string
  readonly label: string
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

interface ActiveTaskRecord {
  readonly id: string
  readonly workspaceDir: string
  readonly cwd: string
  readonly label: string
  readonly command: string
  readonly startedAt: number
  status: BackgroundTaskStatus
  finishedAt?: number
  exitCode?: number
  output: string
  readonly proc: ReturnType<typeof Bun.spawn>
  readonly done: Promise<BackgroundTaskSnapshot>
  readonly timer?: ReturnType<typeof setTimeout>
}

const MAX_LOG_CHARS = 32_000
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const tasks = new Map<string, ActiveTaskRecord>()

export function startBackgroundTask(options: StartBackgroundTaskOptions): BackgroundTaskSnapshot {
  const id = `bg_${crypto.randomBytes(4).toString("hex")}`
  const workspaceDir = path.resolve(options.workspaceDir)
  const cwd = options.cwd ? path.resolve(workspaceDir, options.cwd) : workspaceDir
  const startedAt = Date.now()

  const shellCmd =
    process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-Command", options.command]
      : ["sh", "-lc", options.command]

  const proc = Bun.spawn(shellCmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  })

  const record: ActiveTaskRecord = {
    id,
    workspaceDir,
    cwd,
    label: options.label.trim() || options.command.slice(0, 60),
    command: options.command,
    startedAt,
    status: "running",
    output: "",
    proc,
    done: Promise.resolve({
      id,
      workspaceDir,
      cwd,
      label: options.label,
      command: options.command,
      status: "running",
      startedAt,
      outputTail: "",
    }),
  }

  const timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const timer = setTimeout(() => {
    if (record.status !== "running") return
    record.output = appendTail(record.output, `\n[phoenix] Task timed out after ${timeoutMs}ms\n`)
    record.status = "cancelled"
    record.finishedAt = Date.now()
    try {
      proc.kill()
    } catch {}
  }, timeoutMs)

  const streamToBuffer = async (stream: ReadableStream<Uint8Array> | number | undefined) => {
    if (!stream || typeof stream === "number") return
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const chunk = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (chunk.done) break
      if (chunk.value) {
        record.output = appendTail(record.output, decoder.decode(chunk.value, { stream: true }))
      }
    }
  }

  const done = Promise.all([streamToBuffer(proc.stdout), streamToBuffer(proc.stderr), proc.exited])
    .then(([, , exitCode]) => {
      clearTimeout(timer)
      record.exitCode = exitCode
      record.finishedAt ??= Date.now()
      if (record.status === "running") {
        record.status = exitCode === 0 ? "completed" : "failed"
      }
      return toSnapshot(record)
    })
    .catch(() => {
      clearTimeout(timer)
      record.finishedAt ??= Date.now()
      if (record.status === "running") record.status = "failed"
      return toSnapshot(record)
    })

  const stored: ActiveTaskRecord = { ...record, timer, done }
  // Preserve mutable status/output references by mutating record directly.
  Object.defineProperties(record, {
    done: { value: done, enumerable: true },
    timer: { value: timer, enumerable: true },
  })
  void stored
  tasks.set(id, record)

  return toSnapshot(record)
}

export function getBackgroundTask(id: string): BackgroundTaskSnapshot | undefined {
  const record = tasks.get(id)
  if (!record) return undefined
  return toSnapshot(record)
}

export function listBackgroundTasks(workspaceDir?: string): readonly BackgroundTaskSnapshot[] {
  const target = workspaceDir ? path.resolve(workspaceDir) : undefined
  return Array.from(tasks.values())
    .filter((item) => !target || item.workspaceDir === target)
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .map(toSnapshot)
}

export function cancelBackgroundTask(id: string): BackgroundTaskSnapshot | undefined {
  const record = tasks.get(id)
  if (!record) return undefined
  if (record.status === "running") {
    record.status = "cancelled"
    record.finishedAt = Date.now()
    if (record.timer) clearTimeout(record.timer)
    try {
      record.proc.kill()
    } catch {}
  }
  return toSnapshot(record)
}

export async function waitForBackgroundTask(id: string): Promise<BackgroundTaskSnapshot | undefined> {
  const record = tasks.get(id)
  if (!record) return undefined
  return record.done
}

export function clearFinishedTasks(): number {
  let removed = 0
  for (const [id, record] of tasks.entries()) {
    if (record.status === "running") continue
    tasks.delete(id)
    removed++
  }
  return removed
}

function toSnapshot(record: ActiveTaskRecord): BackgroundTaskSnapshot {
  return {
    id: record.id,
    workspaceDir: record.workspaceDir,
    cwd: record.cwd,
    label: record.label,
    command: record.command,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    outputTail: record.output.trim(),
  }
}

function appendTail(current: string, chunk: string): string {
  const next = current + chunk
  if (next.length <= MAX_LOG_CHARS) return next
  return next.slice(-MAX_LOG_CHARS)
}
