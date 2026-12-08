import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { CustomModes } from "../src/modes/custom-modes.js"
import { Recipes } from "../src/modes/recipes.js"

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

describe("CustomModes", () => {
  test("discovers built-in, global, and project modes with project overriding global", async () => {
    const workspaceDir = await createTempDir("phoenix-modes-ws-")
    const globalDir = await createTempDir("phoenix-modes-global-")

    await fs.mkdir(path.join(globalDir, "modes"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".phoenix", "modes"), { recursive: true })

    await fs.writeFile(
      path.join(globalDir, "modes", "security.md"),
      [
        "---",
        "id: security",
        "name: Global Security",
        "description: Global auditor",
        "allowTools: read, repo_map",
        "denyTools: edit, shell",
        "---",
        "Audit everything globally.",
      ].join("\n"),
      "utf8",
    )

    await fs.writeFile(
      path.join(workspaceDir, ".phoenix", "modes", "security.md"),
      [
        "---",
        "id: security",
        "name: Project Security",
        "description: Project-specific security auditor",
        "mode: subagent",
        "allowTools: [read, code_search]",
        "denyTools: [edit, write, shell]",
        "fileGlobs: [src/**/*.ts, packages/**/*.ts]",
        "---",
        "Check auth middleware and SQL queries.",
      ].join("\n"),
      "utf8",
    )

    const modes = await CustomModes.discoverCustomModes({ workspaceDir, globalDir })
    const ids = modes.map((m) => m.id)
    expect(ids).toContain("architect")
    expect(ids).toContain("debug")
    expect(ids).toContain("review")
    expect(ids).toContain("security")

    const security = modes.find((m) => m.id === "security")
    expect(security?.name).toBe("Project Security")
    expect(security?.source).toBe("project")
    expect(security?.kind).toBe("subagent")
    expect(security?.allowTools).toEqual(["read", "code_search"])
    expect(security?.denyTools).toEqual(["edit", "write", "shell"])
    expect(security?.fileGlobs).toEqual(["src/**/*.ts", "packages/**/*.ts"])
    expect(security?.instructions).toBe("Check auth middleware and SQL queries.")
  })
})

describe("Recipes", () => {
  test("discovers YAML, JSON, and Markdown recipes and renders parameterized prompts", async () => {
    const workspaceDir = await createTempDir("phoenix-recipes-ws-")
    const globalDir = await createTempDir("phoenix-recipes-global-")

    await fs.mkdir(path.join(globalDir, "recipes"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".phoenix", "recipes"), { recursive: true })

    await fs.writeFile(
      path.join(globalDir, "recipes", "pr-review.yaml"),
      [
        "id: pr-review",
        "name: PR Review",
        "description: Review a pull request diff",
        "mode: review",
        "extensions: [github]",
        "parameters: branch, focus=security",
        "prompt: |",
        "  Review branch {{branch}} with emphasis on {{focus}}.",
        "  Check tests and edge cases.",
      ].join("\n"),
      "utf8",
    )

    await fs.writeFile(
      path.join(workspaceDir, ".phoenix", "recipes", "fix-bug.json"),
      JSON.stringify({
        id: "fix-bug",
        name: "Fix Bug",
        description: "Reproduce and fix an issue",
        mode: "debug",
        extensions: ["playwright"],
        parameters: [
          { name: "issue", required: true },
          { name: "area", required: false, default: "core" },
        ],
        prompt: "Investigate {{issue}} in {{area}} and add a regression test.",
      }),
      "utf8",
    )

    const recipes = await Recipes.discoverRecipes({ workspaceDir, globalDir })
    expect(recipes.map((r) => r.id)).toEqual(["fix-bug", "pr-review"])

    const prReview = recipes.find((r) => r.id === "pr-review")!
    const renderedPr = Recipes.renderRecipe(prReview, { branch: "feat/auth" })
    expect(renderedPr.mode).toBe("review")
    expect(renderedPr.extensions).toEqual(["github"])
    expect(renderedPr.prompt).toContain("Review branch feat/auth with emphasis on security.")

    const fixBug = recipes.find((r) => r.id === "fix-bug")!
    expect(() => Recipes.renderRecipe(fixBug, {})).toThrow(/missing required parameter\(s\): issue/)

    const renderedBug = Recipes.renderRecipe(fixBug, { issue: "#42", area: "tui" })
    expect(renderedBug.prompt).toBe("Investigate #42 in tui and add a regression test.")
  })
})
