import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { ProjectMemory } from "../src/memory/project-memory.js"
import { AutoVerify } from "../src/testing/auto-verify.js"

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe("ProjectMemory", () => {
  test("saves, updates, searches, formats for prompt, and deletes persistent project memories", async () => {
    const workspaceDir = await createTempDir("phoenix-memory-")

    const first = await ProjectMemory.saveMemory(workspaceDir, {
      category: "architecture",
      title: "Effect Service DAG",
      content: "Keep runtime dependencies directed from Schema -> Core -> Server.",
      tags: ["effect", "architecture"],
    })
    await ProjectMemory.saveMemory(workspaceDir, {
      category: "command",
      title: "Core Typecheck",
      content: "Run bun run typecheck:tsc from packages/core.",
      tags: ["tsc", "bun"],
    })

    // Search by query and category
    const archHits = await ProjectMemory.searchMemory(workspaceDir, { query: "schema server" })
    expect(archHits[0]?.id).toBe(first.id)

    const cmdHits = await ProjectMemory.searchMemory(workspaceDir, { category: "command" })
    expect(cmdHits.length).toBe(1)
    expect(cmdHits[0]?.title).toBe("Core Typecheck")

    // Update existing memory in place
    const updated = await ProjectMemory.saveMemory(workspaceDir, {
      id: first.id,
      category: "architecture",
      title: "Effect Service DAG (Updated)",
      content: "Schema -> Core & Protocol -> Server.",
      tags: ["effect"],
    })
    expect(updated.id).toBe(first.id)
    expect(updated.createdAt).toBe(first.createdAt)

    // Prompt formatting
    const all = await ProjectMemory.loadMemories(workspaceDir)
    const promptBlock = ProjectMemory.formatMemoryForPrompt(all, 1000)
    expect(promptBlock).toContain("# Phoenix Project Memory")
    expect(promptBlock).toContain("Effect Service DAG (Updated)")

    // Delete
    expect(await ProjectMemory.deleteMemory(workspaceDir, first.id)).toBe(true)
    expect(await ProjectMemory.deleteMemory(workspaceDir, "nonexistent")).toBe(false)
    expect((await ProjectMemory.loadMemories(workspaceDir)).length).toBe(1)
  })
})

describe("AutoVerify", () => {
  test("detects test runners across ecosystems", async () => {
    const bunDir = await createTempDir("phoenix-detect-bun-")
    await fs.writeFile(path.join(bunDir, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }), "utf8")
    await fs.writeFile(path.join(bunDir, "bun.lock"), "", "utf8")
    expect((await AutoVerify.detectTestRunner(bunDir))?.runner).toBe("bun")

    const rustDir = await createTempDir("phoenix-detect-rust-")
    await fs.writeFile(path.join(rustDir, "Cargo.toml"), "[package]\nname='demo'\n", "utf8")
    expect((await AutoVerify.detectTestRunner(rustDir))?.command).toBe("cargo test")

    const goDir = await createTempDir("phoenix-detect-go-")
    await fs.writeFile(path.join(goDir, "go.mod"), "module example.com/demo\n", "utf8")
    expect((await AutoVerify.detectTestRunner(goDir))?.command).toBe("go test ./...")

    const pyDir = await createTempDir("phoenix-detect-py-")
    await fs.writeFile(path.join(pyDir, "pyproject.toml"), "[project]\nname='demo'\n", "utf8")
    expect((await AutoVerify.detectTestRunner(pyDir))?.command).toBe("pytest")
  })

  test("parses TypeScript, Bun, Pytest, and Go failures accurately", () => {
    const output = [
      "src/auth.ts(42,10): error TS2322: Type 'string' is not assignable to type 'number'.",
      "(fail) Auth > rejects expired token [2.1ms]",
      "      at <anonymous> (D:/repo/test/auth.test.ts:18:5)",
      "FAILED tests/test_api.py::test_login - AssertionError: expected 200",
      "--- FAIL: TestRouter (0.01s)",
    ].join("\n")

    const parsed = AutoVerify.parseFailures(output)
    expect(parsed.length).toBe(4)
    expect(parsed[0]).toEqual({
      file: "src/auth.ts",
      line: 42,
      message: "TS2322: Type 'string' is not assignable to type 'number'.",
    })
    expect(parsed[1]?.file).toBe("D:/repo/test/auth.test.ts")
    expect(parsed[1]?.line).toBe(18)
    expect(parsed[2]?.file).toBe("tests/test_api.py")
    expect(parsed[3]?.message).toContain("TestRouter")
  })

  test("executes a real verification command and reports pass/fail status", async () => {
    const dir = await createTempDir("phoenix-run-verify-")
    const passResult = await AutoVerify.runAutoVerify({
      workspaceDir: dir,
      command: 'bun -e "console.log(123)"',
    })
    expect(passResult.passed).toBe(true)
    expect(passResult.exitCode).toBe(0)
    expect(passResult.failures).toEqual([])

    const failResult = await AutoVerify.runAutoVerify({
      workspaceDir: dir,
      command: 'bun -e "console.error(\'error: boom\'); process.exit(1)"',
    })
    expect(failResult.passed).toBe(false)
    expect(failResult.exitCode).toBe(1)
    expect(failResult.failures.length).toBeGreaterThan(0)
  }, 15_000)
})
