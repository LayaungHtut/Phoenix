import { RGBA, TextAttributes } from "@opentui/core"
import { createMemo, createSignal, For } from "solid-js"
import { onAnimationTick, useTerminalDimensions } from "@opentui/solid"
import { useConfig } from "../config"
import { useTheme } from "../context/theme"
import { tint } from "../theme/color"
import { emblem, emblemFrames, emblemLarge, go, wordmark } from "../logo"

export function Logo() {
  const theme = useTheme()
  const config = useConfig().data
  const dimensions = useTerminalDimensions()
  const [replayFrame, setReplayFrame] = createSignal<number | undefined>(undefined)

  onAnimationTick(
    () => ((config.animations ?? true) && replayFrame() !== undefined ? 1000 / 100 : undefined),
    (_deltaTime, ticks) => {
      setReplayFrame((current) => {
        if (current === undefined) return undefined
        const next = current + ticks
        if (next >= emblemFrames.length) return undefined
        return next
      })
    },
  )

  const activeEmblem = createMemo(() => {
    const frame = replayFrame()
    if (frame !== undefined) return emblemFrames[frame]
    return emblemLarge
  })

  const emberLineColor = (index: number, total: number): RGBA => {
    const primary = theme.text.action.primary.selected
    const bright = theme.text.base
    const ratio = total <= 1 ? 0 : index / (total - 1)
    if (ratio < 0.35) return tint(primary, bright, 0.35)
    if (ratio < 0.7) return primary
    return tint(theme.background.base, primary, 0.72)
  }

  const triggerReplay = () => {
    if (!(config.animations ?? true)) return
    setReplayFrame(0)
  }

  return (
    <box alignItems="center" onMouseUp={triggerReplay}>
      {dimensions().height < 12 ? null : dimensions().width < 22 ? (
        <box alignItems="center">
          <For each={go.right.slice(1)}>
            {(line, index) => (
              <text fg={emberLineColor(index(), 3)} attributes={TextAttributes.BOLD} selectable={false}>
                {line}
              </text>
            )}
          </For>
        </box>
      ) : dimensions().width < 58 ? (
        <box alignItems="center" gap={0}>
          <For each={emblem}>
            {(line, index) => (
              <text fg={emberLineColor(index(), emblem.length)} attributes={TextAttributes.BOLD} selectable={false}>
                {line}
              </text>
            )}
          </For>
          <box height={1} />
          <For each={wordmark}>
            {(line, index) => (
              <text
                fg={index() === 0 ? theme.text.base : emberLineColor(index(), wordmark.length)}
                attributes={TextAttributes.BOLD}
                selectable={false}
              >
                {line}
              </text>
            )}
          </For>
        </box>
      ) : (
        <box flexDirection="row" alignItems="center" gap={2}>
          <box flexShrink={0} alignItems="center">
            <For each={activeEmblem()}>
              {(line, index) => (
                <text
                  fg={emberLineColor(index(), activeEmblem().length)}
                  attributes={TextAttributes.BOLD}
                  selectable={false}
                >
                  {line}
                </text>
              )}
            </For>
          </box>
          <box flexShrink={0} flexDirection="column" gap={0}>
            <For each={wordmark}>
              {(line, index) => (
                <text
                  fg={index() === 0 ? theme.text.base : emberLineColor(index(), wordmark.length)}
                  attributes={TextAttributes.BOLD}
                  selectable={false}
                >
                  {line}
                </text>
              )}
            </For>
            <box flexDirection="row" gap={1} paddingTop={1}>
              <text fg={theme.text.action.primary.selected} selectable={false}>
                ━━━━━━━━━━
              </text>
              <text fg={theme.text.muted} selectable={false}>
                PHOENIX CODING AGENT
              </text>
            </box>
          </box>
        </box>
      )}
    </box>
  )
}
