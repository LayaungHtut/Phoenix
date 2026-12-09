import { expect, test } from "bun:test"
/** @jsxImportSource @opentui/solid */
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Config, ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { Logo } from "../../src/component/logo"
import { StartupLoading } from "../../src/component/startup-loading"
import { TestTuiContexts } from "../fixture/tui-environment"

const emptyThemeSource = {
  async discover() {
    return {}
  },
}

test("StartupLoading renders animated Phoenix logo splash and updates status as startup progresses", async () => {
  const [ready, setReady] = createSignal(false)
  const clock = new ManualClock()
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={Config.resolve({ animations: true, theme: { name: "phoenix" } }, { terminalSuspend: false })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <box width="100%" height="100%">
              <StartupLoading ready={ready} />
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24, clock, maxFps: Number.POSITIVE_INFINITY },
  )

  try {
    await app.renderOnce()
    const initialFrame = app.captureCharFrame()
    expect(initialFrame).toContain("Igniting Phoenix…")
    expect(initialFrame).toContain("▄█▄")

    for (let step = 0; step < 8; step++) {
      clock.advance(120)
      await app.renderer.idle()
    }
    await app.renderOnce()
    const midFrame = app.captureCharFrame()
    expect(midFrame).toContain("Loading plugins & models…")
    expect(midFrame).toContain("▄▀▀███▀███▀███▀▀▄")

    setReady(true)
    await app.renderOnce()
    const readyFrame = app.captureCharFrame()
    expect(readyFrame).toContain("Workspace ready")
  } finally {
    app.renderer.destroy()
  }
})

test("Logo renders Phoenix crest and wordmark banner at wide width", async () => {
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={Config.resolve({ animations: false, theme: { name: "phoenix" } }, { terminalSuspend: false })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <box width="100%" height="100%" justifyContent="center" alignItems="center">
              <Logo />
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 90, height: 20 },
  )

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("PHOENIX CODING AGENT")
    expect(frame).toContain("▄▀▀███▀███▀███▀▀▄")
  } finally {
    app.renderer.destroy()
  }
})
