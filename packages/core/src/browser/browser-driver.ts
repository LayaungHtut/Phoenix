export * as BrowserDriver from "./browser-driver.js"

import fs from "fs/promises"
import path from "path"

export type BrowserActionKind = "inspect" | "screenshot" | "click" | "fill" | "evaluate"

export interface BrowserActionInput {
  readonly action: BrowserActionKind
  readonly url: string
  readonly selector?: string
  readonly value?: string
  readonly expression?: string
  readonly screenshotPath?: string
  readonly timeoutMs?: number
  readonly fetcher?: typeof fetch
}

export interface BrowserActionResult {
  readonly engine: "playwright" | "http-fallback"
  readonly url: string
  readonly status?: number
  readonly title: string
  readonly textExcerpt: string
  readonly links: readonly string[]
  readonly evaluated?: string
  readonly screenshotPath?: string
}

const MAX_TEXT_CHARS = 6000
const MAX_LINKS = 30

export function validateUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`)
  }
  return parsed
}

export function extractHtmlSummary(html: string, baseUrl: string): {
  readonly title: string
  readonly textExcerpt: string
  readonly links: readonly string[]
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = decodeHtmlEntities((titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim())

  const links: string[] = []
  const seen = new Set<string>()
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    const href = match[1]?.trim()
    if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:")) continue
    try {
      const resolved = new URL(href, baseUrl).toString()
      if (seen.has(resolved)) continue
      seen.add(resolved)
      links.push(resolved)
      if (links.length >= MAX_LINKS) break
    } catch {
      // ignore malformed href
    }
  }

  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()

  const decoded = decodeHtmlEntities(stripped)
  const textExcerpt = decoded.length <= MAX_TEXT_CHARS ? decoded : `${decoded.slice(0, MAX_TEXT_CHARS)}...`

  return { title, textExcerpt, links }
}

export async function runBrowserAction(input: BrowserActionInput): Promise<BrowserActionResult> {
  const url = validateUrl(input.url).toString()
  const timeoutMs = Math.max(2000, Math.min(60_000, input.timeoutMs ?? 20_000))

  const playwright = await tryLoadPlaywright()
  if (playwright) {
    return runWithPlaywright(playwright, { ...input, url, timeoutMs })
  }

  if (input.action !== "inspect") {
    throw new Error(
      `Browser action "${input.action}" requires Playwright (not installed in this runtime). Use action "inspect" for lightweight HTTP page inspection, or install Playwright.`,
    )
  }

  return runWithHttpFallback(url, timeoutMs, input.fetcher ?? fetch)
}

interface PlaywrightModule {
  readonly chromium: {
    launch(options?: { readonly headless?: boolean }): Promise<{
      newPage(): Promise<{
        goto(url: string, options?: { readonly timeout?: number; readonly waitUntil?: string }): Promise<{ status(): number } | null>
        title(): Promise<string>
        content(): Promise<string>
        click(selector: string, options?: { readonly timeout?: number }): Promise<void>
        fill(selector: string, value: string, options?: { readonly timeout?: number }): Promise<void>
        evaluate(expression: string): Promise<unknown>
        screenshot(options: { readonly path: string; readonly fullPage?: boolean }): Promise<Uint8Array>
      }>
      close(): Promise<void>
    }>
  }
}

async function tryLoadPlaywright(): Promise<PlaywrightModule | undefined> {
  try {
    const modName = "playwright"
    const loaded = (await import(modName)) as Partial<PlaywrightModule>
    if (loaded?.chromium?.launch) return loaded as PlaywrightModule
    return undefined
  } catch {
    return undefined
  }
}

async function runWithPlaywright(
  pw: PlaywrightModule,
  input: BrowserActionInput & { readonly timeoutMs: number },
): Promise<BrowserActionResult> {
  const browser = await pw.chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const response = await page.goto(input.url, { timeout: input.timeoutMs, waitUntil: "domcontentloaded" })

    if (input.action === "click") {
      if (!input.selector) throw new Error('Browser action "click" requires a CSS selector.')
      await page.click(input.selector, { timeout: input.timeoutMs })
    }
    if (input.action === "fill") {
      if (!input.selector) throw new Error('Browser action "fill" requires a CSS selector.')
      await page.fill(input.selector, input.value ?? "", { timeout: input.timeoutMs })
    }

    let evaluated: string | undefined
    if (input.action === "evaluate") {
      if (!input.expression) throw new Error('Browser action "evaluate" requires an expression.')
      const value = await page.evaluate(input.expression)
      evaluated = typeof value === "string" ? value : JSON.stringify(value)
    }

    let screenshotPath: string | undefined
    if (input.action === "screenshot") {
      if (!input.screenshotPath) throw new Error('Browser action "screenshot" requires a screenshotPath.')
      const resolved = path.resolve(input.screenshotPath)
      await fs.mkdir(path.dirname(resolved), { recursive: true })
      await page.screenshot({ path: resolved, fullPage: true })
      screenshotPath = resolved
    }

    const html = await page.content()
    const summary = extractHtmlSummary(html, input.url)
    const pageTitle = (await page.title()) || summary.title

    return {
      engine: "playwright",
      url: input.url,
      status: response?.status(),
      title: pageTitle,
      textExcerpt: summary.textExcerpt,
      links: summary.links,
      ...(evaluated !== undefined ? { evaluated } : {}),
      ...(screenshotPath ? { screenshotPath } : {}),
    }
  } finally {
    await browser.close()
  }
}

async function runWithHttpFallback(
  url: string,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<BrowserActionResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetcher(url, {
      signal: controller.signal,
      headers: { "user-agent": "Phoenix-Browser-Inspector/1.0" },
    })
    const html = await res.text()
    const summary = extractHtmlSummary(html, url)
    return {
      engine: "http-fallback",
      url,
      status: res.status,
      title: summary.title,
      textExcerpt: summary.textExcerpt,
      links: summary.links,
    }
  } finally {
    clearTimeout(timer)
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
}
