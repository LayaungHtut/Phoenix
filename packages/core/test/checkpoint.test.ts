import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { PlanAct } from "../src/checkpoint/plan-act.js"
import { ShadowGit } from "../src/checkpoint/shadow-git.js"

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

describe("PlanAct.classifyShellCommand", () => {
  test("allows read-only inspection commands in Plan mode", () => {
    expect(PlanAct.classifyShellCommand("git status").readOnly).toBe(true)
    expect(PlanAct.classifyShellCommand("git diff --stat").readOnly).toBe(true)
    expect(PlanAct.classifyShellCommand("rg TODO src/").readOnly).toBe(true)
    expect(PlanAct.classifyShellCommand("ls -la | head -n 20").readOnly).toBe(true)
    expect(PlanAct.classifyShellCommand("Get-ChildItem src | Select-String foo").readOnly).toBe(true)
  })

  test("blocks mutating commands, redirections, and non-read-only git commands in Plan mode", () => {
    expect(PlanAct.classifyShellCommand("rm -rf dist").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("echo hi > notes.txt").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("git commit -m 'wip'").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("git reset --hard HEAD").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("bun add lodash").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("sed -i 's/a/b/g' file.ts").readOnly).toBe(false)
    expect(PlanAct.classifyShellCommand("node script.js").readOnly).toBe(false)
  })
})

describe("ShadowGit checkpoints", () => {
  test("creates isolated checkpoints, diffs live workspace, and restores cleanly with backup", async () => {
    const workspaceDir = await createTempDir("phoenix-ws-")
    const storageRoot = await createTempDir("phoenix-shadow-")

    await fs.writeFile(path.join(workspaceDir, "app.ts"), "export const version = 1\n", "utf8")
    await fs.mkdir(path.join(workspaceDir, "node_modules", "pkg"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "node_modules", "pkg", "index.js"), "ignored\n", "utf8")

    // 1. Initial checkpoint
    const first = await ShadowGit.createCheckpoint({
      workspaceDir,
      storageRoot,
      label: "Initial state",
      sessionID: "sess_1",
    })
    expect(first.unchanged).toBe(false)
    expect(first.checkpoint.label).toBe("Initial state")
    expect(first.checkpoint.sessionID).toBe("sess_1")
    expect(first.changedFiles).toEqual(["app.ts"])

    // Workspace must NOT contain a .git folder created by ShadowGit
    const hasWorkspaceGit = await fs
      .stat(path.join(workspaceDir, ".git"))
      .then(() => true)
      .catch(() => false)
    expect(hasWorkspaceGit).toBe(false)

    // 2. Duplicate checkpoint without changes returns unchanged
    const dup = await ShadowGit.createCheckpoint({
      workspaceDir,
      storageRoot,
      label: "No-op",
    })
    expect(dup.unchanged).toBe(true)
    expect(dup.checkpoint.id).toBe(first.checkpoint.id)

    // 3. Mutate workspace: edit existing file + add a new file
    await fs.writeFile(path.join(workspaceDir, "app.ts"), "export const version = 2\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "extra.ts"), "export const extra = true\n", "utf8")

    // 4. Diff against initial checkpoint
    const diff = await ShadowGit.diffCheckpoint({
      workspaceDir,
      storageRoot,
      fromId: first.checkpoint.id,
    })
    expect(diff.changedFiles.toSorted()).toEqual(["app.ts", "extra.ts"])
    expect(diff.diff).toContain("-export const version = 1")
    expect(diff.diff).toContain("+export const version = 2")

    // 5. Restore back to initial checkpoint (with automatic pre-rollback backup)
    const restored = await ShadowGit.restoreCheckpoint({
      workspaceDir,
      storageRoot,
      checkpointId: first.checkpoint.id,
      createBackupFirst: true,
    })
    expect(restored.restoredId).toBe(first.checkpoint.id)
    expect(restored.backupId).toBeDefined()
    const backupId = restored.backupId
    if (!backupId) throw new Error("Expected backupId")
    expect(restored.removedFiles).toEqual(["extra.ts"])

    expect(await fs.readFile(path.join(workspaceDir, "app.ts"), "utf8")).toBe("export const version = 1\n")
    const extraExists = await fs
      .stat(path.join(workspaceDir, "extra.ts"))
      .then(() => true)
      .catch(() => false)
    expect(extraExists).toBe(false)

    // 6. List checkpoints includes both initial and pre-rollback backup
    const list = await ShadowGit.listCheckpoints({ workspaceDir, storageRoot })
    expect(list.length).toBe(2)
    expect(list[0]?.id).toBe(backupId)
    expect(list[1]?.id).toBe(first.checkpoint.id)

    // 7. Restore to backup brings v2 and extra.ts back!
    await ShadowGit.restoreCheckpoint({
      workspaceDir,
      storageRoot,
      checkpointId: backupId,
      createBackupFirst: false,
    })
    expect(await fs.readFile(path.join(workspaceDir, "app.ts"), "utf8")).toBe("export const version = 2\n")
    expect(await fs.readFile(path.join(workspaceDir, "extra.ts"), "utf8")).toBe("export const extra = true\n")
  }, 20_000)
})
