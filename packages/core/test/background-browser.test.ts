import { afterEach, describe, expect, test } from "bun:test"
import os from "os"
import { BackgroundTasks } from "../src/background/task-runner.js"
import { BrowserDriver } from "../src/browser/browser-driver.js"

afterEach(() => {
  for (const task of BackgroundTasks.listBackgroundTasks()) {
    if (task.status === "running") BackgroundTasks.cancelBackgroundTask(task.id)
  }
  BackgroundTasks.clearFinishedTasks()
})

describe("BackgroundTasks", () => {
  test("starts async tasks, captures output on completion, and handles failures", async () => {
    const workspaceDir = os.tmpdir()
    const started = BackgroundTasks.startBackgroundTask({
      workspaceDir,
      label: "Echo hello",
      command: 'bun -e "console.log(\'phoenix-bg-ok\')"',
    })
    expect(started.id.startsWith("bg_")).toBe(true)

    const finished = await BackgroundTasks.waitForBackgroundTask(started.id)
    expect(finished?.status).toBe("completed")
    expect(finished?.exitCode).toBe(0)
    expect(finished?.outputTail).toContain("phoenix-bg-ok")

    const failedStart = BackgroundTasks.startBackgroundTask({
      workspaceDir,
      label: "Failing job",
      command: 'bun -e "console.error(\'boom\'); process.exit(2)"',
    })
    const failed = await BackgroundTasks.waitForBackgroundTask(failedStart.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.exitCode).toBeGreaterThan(0)
    expect(failed?.outputTail).toContain("boom")
  }, 15_000)

  test("cancels a long-running background task cleanly", async () => {
    const workspaceDir = os.tmpdir()
    const started = BackgroundTasks.startBackgroundTask({
      workspaceDir,
      label: "Long sleeper",
      command: 'bun -e "await Bun.sleep(30000)"',
    })
    expect(BackgroundTasks.getBackgroundTask(started.id)?.status).toBe("running")

    const cancelled = BackgroundTasks.cancelBackgroundTask(started.id)
    expect(cancelled?.status).toBe("cancelled")
    const settled = await BackgroundTasks.waitForBackgroundTask(started.id)
    expect(settled?.status).toBe("cancelled")
  }, 15_000)
})

describe("BrowserDriver", () => {
  test("validates URLs and rejects unsafe protocols", () => {
    expect(BrowserDriver.validateUrl("https://example.com/docs").hostname).toBe("example.com")
    expect(BrowserDriver.validateUrl("http://127.0.0.1:3000").port).toBe("3000")
    expect(() => BrowserDriver.validateUrl("file:///etc/passwd")).toThrow(/Unsupported URL protocol/)
    expect(() => BrowserDriver.validateUrl("javascript:alert(1)")).toThrow(/Unsupported URL protocol/)
    expect(() => BrowserDriver.validateUrl("not a url")).toThrow(/Invalid URL/)
  })

  test("extracts title, readable text, and resolved links from HTML while stripping scripts and styles", () => {
    const html = `
      <html>
        <head>
          <title>Phoenix &amp; Friends</title>
          <style>body { color: red; }</style>
        </head>
        <body>
          <h1>Welcome to Phoenix</h1>
          <script>const secret = "hidden";</script>
          <p>Fast AI coding workspace.</p>
          <a href="/docs/start">Docs</a>
          <a href="javascript:void(0)">Skip</a>
          <a href="#top">Anchor</a>
        </body>
      </html>
    `
    const summary = BrowserDriver.extractHtmlSummary(html, "http://localhost:8080/home")
    expect(summary.title).toBe("Phoenix & Friends")
    expect(summary.textExcerpt).toContain("Welcome to Phoenix")
    expect(summary.textExcerpt).toContain("Fast AI coding workspace.")
    expect(summary.textExcerpt).not.toContain("hidden")
    expect(summary.textExcerpt).not.toContain("color: red")
    expect(summary.links).toEqual(["http://localhost:8080/docs/start"])
  })

  test("inspects a web page via HTTP fallback driver", async () => {
    const fetcher = (async () =>
      new Response(
        "<html><head><title>Phoenix Local</title></head><body><main>Hello from live server</main><a href='/api'>API</a></body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      )) as unknown as typeof fetch

    const result = await BrowserDriver.runBrowserAction({
      action: "inspect",
      url: "http://127.0.0.1:4321/",
      fetcher,
    })
    expect(result.engine).toBe("http-fallback")
    expect(result.status).toBe(200)
    expect(result.title).toBe("Phoenix Local")
    expect(result.textExcerpt).toContain("Hello from live server")
    expect(result.links).toEqual(["http://127.0.0.1:4321/api"])
  })
})
