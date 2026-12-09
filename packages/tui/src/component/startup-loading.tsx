import { RGBA, TextAttributes } from "@opentui/core"
import { onAnimationTick, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useConfig } from "../config"
import { useTheme } from "../context/theme"
import { emblemFrames, wordmark } from "../logo"
import { tint } from "../theme/color"
import { Spinner } from "./spinner"

const SPLASH_MIN_MS = 1350
const FRAME_INTERVAL_MS = 115
const BAR_WIDTH = 24

function renderProgressBar(tick: number, ready: boolean, primary: RGBA, bright: RGBA, muted: RGBA) {
  const pulsePos = tick % (BAR_WIDTH + 6)
  return Array.from({ length: BAR_WIDTH }, (_, index) => {
    const distance = Math.abs(index - pulsePos)
    const fg = ready
      ? primary
      : distance === 0
        ? bright
        : distance <= 2
          ? primary
          : tint(muted, primary, 0.2)
    const char = ready || distance <= 2 ? "━" : "─"
    return { char, fg }
  })
}

export function StartupLoading(props: { ready: () => boolean }) {
  const theme = useTheme()
  const config = useConfig().data
  const dimensions = useTerminalDimensions()
  const animated = createMemo(() => config.animations ?? true)

  const [show, setShow] = createSignal(animated())
  const [tick, setTick] = createSignal(0)
  const [dismissed, setDismissed] = createSignal(false)

  const startedAt = Date.now()
  let wait: NodeJS.Timeout | undefined
  let hold: NodeJS.Timeout | undefined
  let stamp = 0

  onAnimationTick(
    () => (animated() && show() && !dismissed() ? 1000 / FRAME_INTERVAL_MS : undefined),
    (_deltaTime, ticks) => setTick((value) => value + ticks),
  )

  createEffect(() => {
    if (animated()) {
      if (dismissed()) {
        setShow(false)
        return
      }
      if (!props.ready()) {
        setShow(true)
        return
      }
      if (hold) return
      const left = SPLASH_MIN_MS - (Date.now() - startedAt)
      if (left <= 0) {
        setShow(false)
        return
      }
      hold = setTimeout(() => {
        hold = undefined
        setShow(false)
      }, left).unref()
      return
    }

    if (props.ready()) {
      if (wait) {
        clearTimeout(wait)
        wait = undefined
      }
      if (!show()) return
      if (hold) return

      const left = 3000 - (Date.now() - stamp)
      if (left <= 0) {
        setShow(false)
        return
      }

      hold = setTimeout(() => {
        hold = undefined
        setShow(false)
      }, left).unref()
      return
    }

    if (hold) {
      clearTimeout(hold)
      hold = undefined
    }
    if (show()) return
    if (wait) return

    wait = setTimeout(() => {
      wait = undefined
      stamp = Date.now()
      setShow(true)
    }, 500).unref()
  })

  onCleanup(() => {
    if (wait) clearTimeout(wait)
    if (hold) clearTimeout(hold)
  })

  const emblemFrame = createMemo(() => {
    const step = tick()
    if (step < emblemFrames.length) return emblemFrames[step]
    return emblemFrames[step % 2 === 0 ? emblemFrames.length - 1 : emblemFrames.length - 2]
  })

  const revealedChars = createMemo(() => {
    const maxLen = wordmark[0].length
    return Math.min(maxLen, Math.max(0, (tick() - 1) * 5))
  })

  const statusText = createMemo(() => {
    if (props.ready()) return "Workspace ready"
    if (tick() < 4) return "Igniting Phoenix…"
    return "Loading plugins & models…"
  })

  const emberLineColor = (index: number, total: number): RGBA => {
    const primary = theme.text.action.primary.selected
    const bright = theme.text.base
    const ratio = total <= 1 ? 0 : index / (total - 1)
    if (ratio < 0.35) return tint(primary, bright, 0.4)
    if (ratio < 0.7) return primary
    return tint(theme.background.base, primary, 0.72)
  }

  const barCells = createMemo(() =>
    renderProgressBar(
      tick(),
      props.ready(),
      theme.text.action.primary.selected,
      theme.text.base,
      theme.text.muted,
    ),
  )

  return (
    <Show when={show()}>
      <Show
        when={animated() && dimensions().height >= 14 && dimensions().width >= 38}
        fallback={
          <box position="absolute" zIndex={5000} left={0} right={0} bottom={1} justifyContent="center" alignItems="center">
            <box backgroundColor={theme.background.raised.base} paddingLeft={1} paddingRight={1}>
              <Spinner color={theme.text.muted}>
                {props.ready() ? "Finishing startup…" : "Loading plugins…"}
              </Spinner>
            </box>
          </box>
        }
      >
        <box
          position="absolute"
          zIndex={5000}
          top={0}
          left={0}
          right={0}
          bottom={0}
          backgroundColor={theme.background.base}
          justifyContent="center"
          alignItems="center"
          onMouseUp={() => {
            if (props.ready()) setDismissed(true)
          }}
        >
          <box alignItems="center" paddingTop={1} paddingBottom={1} paddingLeft={3} paddingRight={3}>
            <box alignItems="center">
              <For each={emblemFrame()}>
                {(line, index) => (
                  <text
                    fg={emberLineColor(index(), emblemFrame().length)}
                    attributes={TextAttributes.BOLD}
                    selectable={false}
                  >
                    {line}
                  </text>
                )}
              </For>
            </box>
            <box height={1} />
            <box alignItems="center">
              <For each={wordmark}>
                {(line, index) => {
                  const shown = () => line.slice(0, revealedChars())
                  const hidden = () => " ".repeat(Math.max(0, line.length - revealedChars()))
                  return (
                    <text
                      fg={index() === 0 ? theme.text.base : emberLineColor(index(), wordmark.length)}
                      attributes={TextAttributes.BOLD}
                      selectable={false}
                    >
                      {shown()}
                      {hidden()}
                    </text>
                  )
                }}
              </For>
            </box>
            <box height={1} />
            <box flexDirection="row">
              <For each={barCells()}>
                {(cell) => (
                  <text fg={cell.fg} attributes={TextAttributes.BOLD} selectable={false}>
                    {cell.char}
                  </text>
                )}
              </For>
            </box>
            <box paddingTop={1} flexDirection="row" gap={1} alignItems="center">
              <text fg={theme.text.action.primary.selected} selectable={false}>
                ▲
              </text>
              <text fg={theme.text.muted} selectable={false}>
                {statusText()}
              </text>
            </box>
          </box>
        </box>
      </Show>
    </Show>
  )
}
