export * as SymbolExtractor from "./symbol-extractor.js"

import path from "path"

export type SymbolKind =
  | "class"
  | "interface"
  | "type"
  | "function"
  | "method"
  | "struct"
  | "enum"
  | "trait"
  | "const"

export interface SymbolDefinition {
  readonly name: string
  readonly kind: SymbolKind
  readonly line: number
  readonly signature: string
  readonly exported: boolean
}

export interface ExtractedFileSymbols {
  readonly language: Language
  readonly definitions: readonly SymbolDefinition[]
  readonly references: ReadonlySet<string>
}

export type Language =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "csharp"
  | "cpp"
  | "ruby"
  | "php"
  | "swift"

const EXTENSION_MAP = new Map<string, Language>([
  [".ts", "typescript"],
  [".tsx", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".js", "javascript"],
  [".jsx", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".py", "python"],
  [".pyi", "python"],
  [".go", "go"],
  [".rs", "rust"],
  [".java", "java"],
  [".kt", "java"],
  [".kts", "java"],
  [".cs", "csharp"],
  [".c", "cpp"],
  [".h", "cpp"],
  [".cc", "cpp"],
  [".cpp", "cpp"],
  [".cxx", "cpp"],
  [".hpp", "cpp"],
  [".rb", "ruby"],
  [".php", "php"],
  [".swift", "swift"],
])

const STOP_IDENTIFIERS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "return",
  "throw",
  "try",
  "catch",
  "finally",
  "new",
  "delete",
  "typeof",
  "instanceof",
  "in",
  "of",
  "void",
  "this",
  "super",
  "class",
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "impl",
  "fn",
  "func",
  "function",
  "def",
  "async",
  "await",
  "yield",
  "import",
  "export",
  "from",
  "as",
  "default",
  "const",
  "let",
  "var",
  "pub",
  "public",
  "private",
  "protected",
  "static",
  "readonly",
  "abstract",
  "override",
  "final",
  "extends",
  "implements",
  "true",
  "false",
  "null",
  "undefined",
  "nil",
  "none",
  "self",
  "string",
  "number",
  "boolean",
  "object",
  "unknown",
  "never",
  "any",
  "int",
  "float",
  "bool",
  "char",
  "byte",
  "error",
  "err",
  "ctx",
  "req",
  "res",
  "props",
  "state",
  "value",
  "data",
  "item",
  "index",
  "key",
  "name",
  "id",
  "get",
  "set",
  "map",
  "filter",
  "reduce",
  "push",
  "length",
  "toString",
  "console",
  "log",
])

interface PatternRule {
  readonly regex: RegExp
  readonly kind: SymbolKind
  readonly nameGroup: number
  readonly exportedCheck?: (line: string) => boolean
}

const TS_JS_RULES: readonly PatternRule[] = [
  {
    regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    kind: "class",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*export\b/.test(line),
  },
  {
    regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
    kind: "interface",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*export\b/.test(line),
  },
  {
    regex: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/,
    kind: "type",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*export\b/.test(line),
  },
  {
    regex: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
    kind: "enum",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*export\b/.test(line),
  },
  {
    regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/,
    kind: "function",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*export\b/.test(line),
  },
  {
    regex: /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    kind: "function",
    nameGroup: 1,
    exportedCheck: () => true,
  },
  {
    regex: /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/,
    kind: "const",
    nameGroup: 1,
    exportedCheck: () => true,
  },
]

const PYTHON_RULES: readonly PatternRule[] = [
  {
    regex: /^\s*class\s+([A-Za-z_]\w*)/,
    kind: "class",
    nameGroup: 1,
    exportedCheck: (line) => !/^\s*class\s+_/.test(line),
  },
  {
    regex: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
    kind: "function",
    nameGroup: 2,
    exportedCheck: (line) => !/^\s*(?:async\s+)?def\s+_/.test(line),
  },
]

const GO_RULES: readonly PatternRule[] = [
  {
    regex: /^\s*type\s+([A-Za-z_]\w*)\s+struct\b/,
    kind: "struct",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*type\s+[A-Z]/.test(line),
  },
  {
    regex: /^\s*type\s+([A-Za-z_]\w*)\s+interface\b/,
    kind: "interface",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*type\s+[A-Z]/.test(line),
  },
  {
    regex: /^\s*type\s+([A-Za-z_]\w*)\s+/,
    kind: "type",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*type\s+[A-Z]/.test(line),
  },
  {
    regex: /^\s*func\s+\([^)]+\)\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/,
    kind: "method",
    nameGroup: 1,
    exportedCheck: (line) => /\)\s+[A-Z]/.test(line),
  },
  {
    regex: /^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/,
    kind: "function",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*func\s+[A-Z]/.test(line),
  },
]

const RUST_RULES: readonly PatternRule[] = [
  {
    regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/,
    kind: "struct",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*pub\b/.test(line),
  },
  {
    regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/,
    kind: "enum",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*pub\b/.test(line),
  },
  {
    regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/,
    kind: "trait",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*pub\b/.test(line),
  },
  {
    regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/,
    kind: "type",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*pub\b/.test(line),
  },
  {
    regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/,
    kind: "function",
    nameGroup: 1,
    exportedCheck: (line) => /^\s*pub\b/.test(line),
  },
]

const GENERIC_CLASS_RULES: readonly PatternRule[] = [
  {
    regex: /^\s*(?:public|private|protected|internal|export|abstract|final|open|data|sealed|\s)*class\s+([A-Za-z_]\w*)/,
    kind: "class",
    nameGroup: 1,
    exportedCheck: (line) => !/\bprivate\b/.test(line),
  },
  {
    regex: /^\s*(?:public|private|protected|internal|export|\s)*interface\s+([A-Za-z_]\w*)/,
    kind: "interface",
    nameGroup: 1,
    exportedCheck: (line) => !/\bprivate\b/.test(line),
  },
  {
    regex: /^\s*(?:public|private|protected|internal|export|\s)*struct\s+([A-Za-z_]\w*)/,
    kind: "struct",
    nameGroup: 1,
    exportedCheck: (line) => !/\bprivate\b/.test(line),
  },
  {
    regex: /^\s*(?:public|private|protected|internal|export|\s)*enum\s+([A-Za-z_]\w*)/,
    kind: "enum",
    nameGroup: 1,
    exportedCheck: (line) => !/\bprivate\b/.test(line),
  },
  {
    regex: /^\s*(?:public|private|protected|static|async|virtual|override|inline|\s)*(?:func|function|def)\s+([A-Za-z_]\w*)/,
    kind: "function",
    nameGroup: 1,
    exportedCheck: (line) => !/\bprivate\b/.test(line),
  },
]

export function detectLanguage(filePath: string): Language | undefined {
  return EXTENSION_MAP.get(path.extname(filePath).toLowerCase())
}

export function isSupportedCodeFile(filePath: string): boolean {
  return detectLanguage(filePath) !== undefined
}

export function extractSymbols(filePath: string, content: string): ExtractedFileSymbols | undefined {
  const language = detectLanguage(filePath)
  if (!language) return undefined

  const rules = rulesForLanguage(language)
  const lines = content.split(/\r?\n/)
  const definitions: SymbolDefinition[] = []
  const seen = new Set<string>()

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index] ?? ""
    const trimmed = rawLine.trim()
    if (!trimmed || isCommentLine(trimmed, language)) continue

    const match = matchDefinition(rawLine, rules, language)
    if (!match) continue

    const key = `${match.kind}:${match.name}:${index + 1}`
    if (seen.has(key)) continue
    seen.add(key)

    definitions.push({
      name: match.name,
      kind: match.kind,
      line: index + 1,
      signature: formatSignature(trimmed),
      exported: match.exported,
    })
  }

  const references = extractReferences(content, language)
  return { language, definitions, references }
}

function rulesForLanguage(language: Language): readonly PatternRule[] {
  if (language === "typescript" || language === "javascript") return TS_JS_RULES
  if (language === "python") return PYTHON_RULES
  if (language === "go") return GO_RULES
  if (language === "rust") return RUST_RULES
  return GENERIC_CLASS_RULES
}

function isCommentLine(trimmed: string, language: Language): boolean {
  if (language === "python" || language === "ruby") return trimmed.startsWith("#")
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")
}

function matchDefinition(
  rawLine: string,
  rules: readonly PatternRule[],
  language: Language,
): { name: string; kind: SymbolKind; exported: boolean } | undefined {
  for (const rule of rules) {
    const result = rule.regex.exec(rawLine)
    if (!result) continue
    const name = result[rule.nameGroup]
    if (!name) continue
    const kind = language === "python" && rule.kind === "function" && (result[1]?.length ?? 0) > 0 ? "method" : rule.kind
    const exported = rule.exportedCheck ? rule.exportedCheck(rawLine) : false
    return { name, kind, exported }
  }
  return undefined
}

function formatSignature(trimmed: string): string {
  const cleaned = trimmed.replace(/\s*\{\s*$/, "").replace(/\s*:\s*$/, "").trim()
  if (cleaned.length <= 120) return cleaned
  return `${cleaned.slice(0, 117)}...`
}

function extractReferences(content: string, language: Language): ReadonlySet<string> {
  const stripped = stripCommentsAndStrings(content, language)
  const identifiers = new Set<string>()
  const matches = stripped.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g)
  for (const match of matches) {
    const token = match[0]
    if (STOP_IDENTIFIERS.has(token)) continue
    identifiers.add(token)
  }
  return identifiers
}

function stripCommentsAndStrings(content: string, language: Language): string {
  if (language === "python" || language === "ruby") {
    return content
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, " ")
      .replace(/#[^\n]*/g, " ")
      .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, " ")
  }
  return content
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, " ")
}
