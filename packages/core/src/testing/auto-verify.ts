export * as AutoVerify from "./auto-verify.js"

import fs from "fs/promises"
import path from "path"

export interface DetectedTestRunner {
  readonly runner: "bun" | "npm" | "pnpm" | "cargo" | "go" | "pytest" | "custom"
  readonly command: string
  readonly reason: string
}

export interface ParsedFailure {
  readonly file?: string
  readonly line?: number
  readonly message: string
}

export interface AutoVerifyResult {
  readonly command: string
  readonly runner: DetectedTestRunner["runner"]
  readonly passed: boolean
  readonly exitCode: number
  readonly durationMs: number
  readonly failures: readonly ParsedFailure[]
  readonly outputTail: string
}

const MAX_OUTPUT_CHARS = 8000

export async function detectTestRunner(workspaceDir: string): Promise<DetectedTestRunner | undefined> {
  const root = path.resolve(workspaceDir)

  const pkgRaw = await fs.readFile(path.join(root, "package.json"), "utf8").catch(() => undefined)
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> }
      const testScript = pkg.scripts?.test
      const hasBunLock = await exists(path.join(root, "bun.lock")) || await exists(path.join(root, "bun.lockb"))
      const hasPnpmLock = await exists(path.join(root, "pnpm-lock.yaml"))
      if (hasBunLock) {
        return { runner: "bun", command: testScript ? "bun test" : "bun test", reason: "Detected bun.lock + package.json" }
      }
      if (hasPnpmLock && testScript) {
        return { runner: "pnpm", command: "pnpm test", reason: "Detected pnpm-lock.yaml + package.json test script" }
      }
      if (testScript) {
        return { runner: "npm", command: "npm test", reason: "Detected package.json test script" }
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (await exists(path.join(root, "Cargo.toml"))) {
    return { runner: "cargo", command: "cargo test", reason: "Detected Cargo.toml" }
  }
  if (await exists(path.join(root, "go.mod"))) {
    return { runner: "go", command: "go test ./...", reason: "Detected go.mod" }
  }
  if ((await exists(path.join(root, "pyproject.toml"))) || (await exists(path.join(root, "pytest.ini")))) {
    return { runner: "pytest", command: "pytest", reason: "Detected Python project configuration" }
  }

  return undefined
}

export function parseFailures(output: string): readonly ParsedFailure[] {
  const failures: ParsedFailure[] = []
  const seen = new Set<string>()
  const lines = output.split(/\r?\n/)

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    // TypeScript compiler: path/to/file.ts(12,5): error TS2322: ...
    const tscMatch = /^([^\s(]+\.[a-zA-Z0-9]+)\((\d+),\d+\):\s*error\s+(TS\d+:\s*.+)$/.exec(line)
    if (tscMatch) {
      pushUnique(failures, seen, {
        file: tscMatch[1],
        line: Number(tscMatch[2]),
        message: tscMatch[3] ?? line,
      })
      continue
    }

    // Bun / Vitest / Jest: (fail) test name [1.2ms] OR FAIL path/to/test.ts
    const bunFail = /^\(fail\)\s+(.+?)(?:\s+\[[^\]]+\])?$/.exec(line)
    if (bunFail) {
      pushUnique(failures, seen, { message: `Test failed: ${bunFail[1]}` })
      continue
    }

    // Pytest: FAILED tests/test_foo.py::test_bar - AssertionError: ...
    const pytestFail = /^FAILED\s+([^\s:]+)::(.+)$/.exec(line)
    if (pytestFail) {
      pushUnique(failures, seen, {
        file: pytestFail[1],
        message: pytestFail[2] ?? line,
      })
      continue
    }

    // Go test: --- FAIL: TestFoo (0.00s) or file_test.go:42: expected ...
    const goFail = /^---\s+FAIL:\s+(.+)$/.exec(line)
    if (goFail) {
      pushUnique(failures, seen, { message: `Go test failed: ${goFail[1]}` })
      continue
    }

    // Stack frame or file:line:col error line (supports Windows drive letters like D:/path/file.ts:18:5)
    const stackMatch = /\(((?:[A-Za-z]:)?[^():\s]+\.[a-zA-Z0-9]+):(\d+):\d+\)/.exec(line)
    if (stackMatch && failures.length > 0 && !failures[failures.length - 1]?.file) {
      const prev = failures[failures.length - 1]
      if (prev) {
        failures[failures.length - 1] = {
          ...prev,
          file: stackMatch[1],
          line: Number(stackMatch[2]),
        }
      }
      continue
    }

    if (/^error:\s+/i.test(line) && failures.length < 25) {
      pushUnique(failures, seen, { message: line })
    }
  }

  return failures.slice(0, 25)
}

export async function runAutoVerify(options: {
  readonly workspaceDir: string
  readonly command?: string
  readonly timeoutMs?: number
}): Promise<AutoVerifyResult> {
  const cwd = path.resolve(options.workspaceDir)
  const detected = options.command
    ? ({ runner: "custom", command: options.command, reason: "Caller-provided command" } as const)
    : await detectTestRunner(cwd)

  if (!detected) {
    throw new Error("Could not auto-detect a test runner in this workspace. Pass an explicit command.")
  }

  const started = Date.now()
  const shellCmd =
    process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-Command", detected.command]
      : ["sh", "-lc", detected.command]

  const proc = Bun.spawn(shellCmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  })

  const timeoutMs = Math.max(2000, Math.min(300_000, options.timeoutMs ?? 60_000))
  const timer = setTimeout(() => {
    try {
      proc.kill()
    } catch {}
  }, timeoutMs)

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => clearTimeout(timer))

  const combined = [stdout, stderr].filter(Boolean).join("\n").trim()
  const failures = exitCode === 0 ? [] : parseFailures(combined)
  const outputTail =
    combined.length <= MAX_OUTPUT_CHARS ? combined : `... (truncated)\n${combined.slice(-MAX_OUTPUT_CHARS)}`

  return {
    command: detected.command,
    runner: detected.runner,
    passed: exitCode === 0,
    exitCode,
    durationMs: Date.now() - started,
    failures,
    outputTail,
  }
}

async function exists(filePath: string): Promise<boolean> {
  return fs
    .stat(filePath)
    .then(() => true)
    .catch(() => false)
}

function pushUnique(list: ParsedFailure[], seen: Set<string>, item: ParsedFailure) {
  const key = `${item.file ?? ""}:${item.line ?? ""}:${item.message}`
  if (seen.has(key)) return
  seen.add(key)
  list.push(item)
}
