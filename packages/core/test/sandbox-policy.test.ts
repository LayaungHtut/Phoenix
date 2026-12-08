import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { SandboxPolicy, type SandboxConfig } from "../src/shell/sandbox-policy.js"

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

const defaultWorkspaceConfig: SandboxConfig = {
  sandboxMode: "workspace-write",
  approvalPolicy: "on-request",
  allowNetwork: false,
  deniedPaths: [".env", ".ssh/", "id_rsa"],
  allowedCommands: [],
  source: "default",
}

describe("SandboxPolicy.evaluateShellPolicy", () => {
  test("hard-denies catastrophic commands even in danger-full-access", () => {
    const fullAccess: SandboxConfig = { ...defaultWorkspaceConfig, sandboxMode: "danger-full-access" }
    expect(SandboxPolicy.evaluateShellPolicy({ command: "rm -rf /", config: fullAccess }).decision).toBe("deny")
    expect(SandboxPolicy.evaluateShellPolicy({ command: "shutdown -h now", config: fullAccess }).decision).toBe("deny")
    expect(SandboxPolicy.evaluateShellPolicy({ command: "mkfs.ext4 /dev/sda1", config: fullAccess }).decision).toBe("deny")
  })

  test("enforces read-only, workspace-write, network, secret path, and cwd boundaries", () => {
    // Workspace-write allows local test/build commands inside workspace
    expect(
      SandboxPolicy.evaluateShellPolicy({
        command: "bun test",
        config: defaultWorkspaceConfig,
        cwd: "/repo/packages/core",
        workspaceDir: "/repo",
      }).decision,
    ).toBe("allow")

    // Protected secret path escalates under on-request, denies under never
    const secretEscalate = SandboxPolicy.evaluateShellPolicy({
      command: "cat .env",
      config: defaultWorkspaceConfig,
    })
    expect(secretEscalate.decision).toBe("escalate")
    expect(secretEscalate.matchedRule).toBe("denied-path")

    const secretDeny = SandboxPolicy.evaluateShellPolicy({
      command: "cat .env",
      config: { ...defaultWorkspaceConfig, approvalPolicy: "never" },
    })
    expect(secretDeny.decision).toBe("deny")

    // Network command escalates when allowNetwork is false, allows when true
    expect(
      SandboxPolicy.evaluateShellPolicy({
        command: "curl https://example.com",
        config: defaultWorkspaceConfig,
      }).decision,
    ).toBe("escalate")

    expect(
      SandboxPolicy.evaluateShellPolicy({
        command: "curl https://example.com",
        config: { ...defaultWorkspaceConfig, allowNetwork: true },
      }).decision,
    ).toBe("allow")

    // Read-only sandbox blocks mutating commands
    const readOnly: SandboxConfig = { ...defaultWorkspaceConfig, sandboxMode: "read-only" }
    expect(SandboxPolicy.evaluateShellPolicy({ command: "git status", config: readOnly }).decision).toBe("allow")
    expect(SandboxPolicy.evaluateShellPolicy({ command: "mkdir tmp", config: readOnly }).decision).toBe("escalate")

    // Workspace escape cwd escalates
    expect(
      SandboxPolicy.evaluateShellPolicy({
        command: "ls",
        config: defaultWorkspaceConfig,
        cwd: "/etc",
        workspaceDir: "/repo",
      }).matchedRule,
    ).toBe("cwd-outside-workspace")
  })

  test("loads per-project .phoenix/sandbox.json overrides", async () => {
    const workspaceDir = await createTempDir("phoenix-sandbox-")
    await fs.mkdir(path.join(workspaceDir, ".phoenix"), { recursive: true })
    await fs.writeFile(
      path.join(workspaceDir, ".phoenix", "sandbox.json"),
      JSON.stringify({
        sandboxMode: "read-only",
        approvalPolicy: "never",
        allowNetwork: true,
        deniedPaths: [".env", "secrets/"],
        allowedCommands: ["bun test"],
      }),
      "utf8",
    )

    const loaded = await SandboxPolicy.loadSandboxConfig(workspaceDir)
    expect(loaded.source).toBe("project")
    expect(loaded.sandboxMode).toBe("read-only")
    expect(loaded.approvalPolicy).toBe("never")
    expect(loaded.allowNetwork).toBe(true)
    expect(loaded.allowedCommands).toEqual(["bun test"])
    expect(SandboxPolicy.evaluateShellPolicy({ command: "bun test src/", config: loaded }).decision).toBe("allow")
    expect(SandboxPolicy.evaluateShellPolicy({ command: "mkdir foo", config: loaded }).decision).toBe("deny")
  })
})
