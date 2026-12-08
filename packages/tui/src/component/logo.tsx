import { RGBA, TextAttributes } from "@opentui/core"
import { For, type JSX } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { useTheme } from "../context/theme"
import { tint } from "../theme/color"
import { emblem, go, logo } from "../logo"

export function Logo() {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()

  const renderLine = (line: string, fg: RGBA, bold: boolean, accent?: RGBA): JSX.Element[] => {
    const shadow = tint(theme.background.base, accent ?? fg, accent ? 0.32 : 0.25)
    const attrs = bold ? TextAttributes.BOLD : undefined
    return Array.from(line).map((char) => {
      if (char === "_") {
        return (
          <text fg={fg} bg={shadow} attributes={attrs} selectable={false}>
            {" "}
          </text>
        )
      }
      if (char === "^") {
        return (
          <text fg={fg} bg={shadow} attributes={attrs} selectable={false}>
            ▀
          </text>
        )
      }
      if (char === "~") {
        return (
          <text fg={shadow} attributes={attrs} selectable={false}>
            ▀
          </text>
        )
      }
      if (char === ",") {
        return (
          <text fg={shadow} attributes={attrs} selectable={false}>
            ▄
          </text>
        )
      }
      return (
        <text fg={fg} attributes={attrs} selectable={false}>
          {char}
        </text>
      )
    })
  }

  return (
    <box alignItems="center">
      {dimensions().height < 12 ? null : dimensions().width < 22 ? (
        <box alignItems="center">
          <For each={go.right.slice(1)}>
            {(line) => <box flexDirection="row">{renderLine(line, theme.text.action.primary.selected, true)}</box>}
          </For>
        </box>
      ) : dimensions().width < 56 ? (
        <box alignItems="center" gap={0}>
          <For each={emblem}>
            {(line) => <box flexDirection="row">{renderLine(line, theme.text.action.primary.selected, true)}</box>}
          </For>
          <For each={logo.left.slice(1)}>
            {(line) => (
              <box flexDirection="row">
                {renderLine(line, theme.text.action.primary.selected, false, theme.text.action.primary.selected)}
              </box>
            )}
          </For>
          <For each={logo.right}>
            {(line) => (
              <box flexDirection="row">
                {renderLine(line, theme.text.base, true, theme.text.action.primary.selected)}
              </box>
            )}
          </For>
        </box>
      ) : (
        <box flexDirection="row" alignItems="center" gap={2}>
          <box flexShrink={0}>
            <For each={emblem}>
              {(line) => <box flexDirection="row">{renderLine(line, theme.text.action.primary.selected, true)}</box>}
            </For>
          </box>
          <box flexShrink={0}>
            <For each={logo.left}>
              {(line, index) => (
                <box flexDirection="row" gap={1}>
                  <box flexDirection="row">
                    {renderLine(line, theme.text.action.primary.selected, true, theme.text.action.primary.selected)}
                  </box>
                  <box flexDirection="row">
                    {renderLine(logo.right[index()], theme.text.base, true, theme.text.action.primary.selected)}
                  </box>
                </box>
              )}
            </For>
          </box>
        </box>
      )}
    </box>
  )
}
