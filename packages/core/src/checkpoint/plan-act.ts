export * as PlanAct from "./plan-act.js"

export interface ShellClassification {
  readonly readOnly: boolean
  readonly reason?: string
}

const READ_ONLY_BINARIES = new Set([
  "ls",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "wc",
  "rg",
  "grep",
  "find",
  "fd",
  "tree",
  "which",
  "where",
  "whoami",
  "env",
  "echo",
  "printf",
  "stat",
  "file",
  "du",
  "df",
  "ps",
  "uname",
  "get-childitem",
  "get-content",
  "get-location",
  "select-string",
  "test-path",
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "remote",
  "config",
])

const MUTATING_PATTERNS: readonly { readonly regex: RegExp; readonly reason: string }[] = [
  { regex: /(?:^|[^0-9&])>>?/, reason: "output redirection writes to files" },
  { regex: /\|\s*tee\b/i, reason: "piping to tee writes to files" },
  { regex: /\b(?:rm|del|erase|rmdir|remove-item|mv|move-item|cp|copy-item|mkdir|new-item|touch|chmod|chown|set-content|add-content|out-file)\b/i, reason: "filesystem mutation command" },
  { regex: /\bgit\s+(?:add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|clean|cherry-pick|revert|stash|rm|mv|init|clone)\b/i, reason: "mutating git command" },
  { regex: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|rm|uninstall|update|upgrade|publish|link)\b/i, reason: "package manager mutation command" },
  { regex: /\bsed\s+[^\n]*-i\b/i, reason: "in-place file edit with sed -i" },
]

/**
 * Classifies whether a shell command is safe to run in read-only Plan mode.
 * Conservative by default: unknown or mutating commands require switching to Act/Build mode.
 */
export function classifyShellCommand(command: string): ShellClassification {
  const trimmed = command.trim()
  if (!trimmed) return { readOnly: true }

  for (const rule of MUTATING_PATTERNS) {
    if (rule.regex.test(trimmed)) {
      return { readOnly: false, reason: rule.reason }
    }
  }

  // Split chained segments on ;, &&, ||, | and verify every segment starts with an allowlisted read-only command.
  const segments = trimmed
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((part) => part.trim())
    .filter(Boolean)

  for (const segment of segments) {
    const tokens = segment.split(/\s+/).filter(Boolean)
    const first = tokens[0]?.replace(/^['"]|['"]$/g, "").toLowerCase()
    if (!first) continue

    if (first === "git") {
      const sub = tokens[1]?.toLowerCase()
      if (sub && READ_ONLY_GIT_SUBCOMMANDS.has(sub)) continue
      return { readOnly: false, reason: `git ${sub ?? ""} is not a read-only git subcommand` }
    }

    if (READ_ONLY_BINARIES.has(first)) continue

    return { readOnly: false, reason: `command "${first}" is not allowlisted for read-only Plan mode` }
  }

  return { readOnly: true }
}
