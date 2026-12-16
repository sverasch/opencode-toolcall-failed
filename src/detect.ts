/**
 * Pure detection helpers for the toolcall-failed plugin.
 *
 * Failure mode (see ../example.txt): the model emits a tool call in its
 * chat-template XML form (Qwen/vLLM style), but the provider's tool-call
 * parser does not convert it, so the raw markup leaks into the assistant's
 * plain-text output and the tool call is never executed. The response then
 * ends with the template's closing tool-call tag.
 *
 * NOTE: boundary tags are assembled from fragments below so this source
 * never contains a literal closing tag: emitting one inside a tool-call
 * argument is what breaks the provider's tool-call parsing in the first
 * place (that is the bug this plugin detects and works around).
 */

export type PluginOptions = {
  /** Closing marker that signals a leaked tool call. Defaults to the template's closing tag. */
  marker?: string
  /** How many trailing characters of each assistant text part to inspect. Default 64. */
  tailChars?: number
  /** Maximum re-issues per consecutive failure streak. Default 2. */
  maxRetries?: number
  /** Send a push notification with attention=true on failure. Default true. */
  notify?: boolean
}

export type ResolvedOptions = Required<PluginOptions>

const OPEN_TAG = "<tool_call>"
const CLOSE_TAG = "<" + "/tool_call>"

export const DEFAULTS: ResolvedOptions = {
  marker: CLOSE_TAG,
  tailChars: 64,
  maxRetries: 2,
  notify: true,
}

export function resolveOptions(options: unknown): ResolvedOptions {
  const o = (options ?? {}) as PluginOptions
  return {
    marker: typeof o.marker === "string" && o.marker.trim() !== "" ? o.marker : DEFAULTS.marker,
    tailChars: typeof o.tailChars === "number" && o.tailChars > 0 ? Math.floor(o.tailChars) : DEFAULTS.tailChars,
    maxRetries: typeof o.maxRetries === "number" && o.maxRetries >= 0 ? Math.floor(o.maxRetries) : DEFAULTS.maxRetries,
    notify: o.notify !== false,
  }
}

export type LeakedCall = {
  /** The raw leaked block, from the opening tag through the closing marker (or end of text). */
  block: string
  /** Tool name parsed from the function tag, when present. */
  tool?: string
  /** Parameters parsed from parameter-tag pairs. */
  params: Record<string, string>
}

/**
 * Extract the last tool-call block from text. Handles both terminated blocks
 * and truncated (never-closed) trailing blocks. Best effort: malformed inner
 * tags (e.g. a doubled close) do not prevent extracting the tool name and
 * the well-formed parameters around them.
 *
 * The block is anchored on the opening tag immediately followed by the
 * function tag - the template always emits that pair adjacent. Bare mentions
 * of the opening tag inside prose or parameter values (example.txt contains
 * one of each) are skipped, and the block ends at the last closing marker in
 * the text, so marker strings inside parameter values do not truncate it.
 */
export function extractLeakedCall(text: string, marker = CLOSE_TAG): LeakedCall | undefined {
  const startRe = /<tool_call>\s*<function\s*=\s*["']?([^"'\s>]+)["']?\s*\/?>/g
  let start: RegExpExecArray | null = null
  let found: RegExpExecArray | null
  while ((found = startRe.exec(text)) !== null) start = found
  if (!start) return undefined

  const from = start.index
  const tool = start[1]
  const lastClose = text.lastIndexOf(marker)
  const block = text.slice(from, lastClose > from ? lastClose + marker.length : text.length)

  const params: Record<string, string> = {}
  const paramRe = /<parameter\s*=\s*["']?([^"'\s>]+)["']?\s*>([\s\S]*?)<\/parameter>/g
  let match: RegExpExecArray | null
  while ((match = paramRe.exec(block)) !== null) {
    // Strip the newlines the template puts around parameter values, keep the rest.
    params[match[1]] = match[2].replace(/^\n+|\n+$/g, "")
  }

  return { block, tool, params }
}
/**
 * True when the tail of the text contains the marker: the last `tailChars`
 * characters, ignoring trailing whitespace, include it. A mid-text mention
 * of the marker (e.g. discussing it in prose) does not match.
 */
export function endsWithLeakedCall(text: string, marker: string, tailChars: number): boolean {
  const trimmed = text.replace(/\s+$/, "")
  return trimmed.slice(-tailChars).includes(marker)
}

/** Message that re-issues the lost call by asking the model to retry it natively. */
export function buildRetryPrompt(call: LeakedCall | undefined, attempt: number, maxRetries: number): string {
  const target = call?.tool ? `"${call.tool}"` : "your tool call"
  const keys = call ? Object.keys(call.params) : []
  const paramNote = keys.length > 0 ? ` (parameters: ${keys.join(", ")})` : ""
  return [
    `[toolcall-failed] Tool call failure - retry ${attempt} of ${maxRetries}`,
    ``,
    `Your previous response ended with raw tool-call markup that was never parsed or executed: ${target}${paramNote} was lost.`,
    ``,
    `Re-issue that exact tool call now using the native tool-calling mechanism. Do not write the call as plain XML text.`,
    `If you cannot re-issue it, say so explicitly instead of emitting markup.`,
  ].join("\n")
}

/**
 * Whether an event belongs to this plugin instance. One OpenCode server
 * serves several project instances and loads a global plugin once per
 * instance, while the event bus is a shared, unscoped stream - without this
 * check every open instance reacts to every session's events, each with its
 * own streak state, and duplicates the retry prompt (observed 2026-12-16:
 * two identical prompts, same millisecond, two open windows).
 *
 * Fail-open: events without a location - and instances without a known
 * location - are handled, because missing a lost call is worse than a
 * duplicate.
 */
export function belongsToLocation(
  eventLocation: { directory?: string } | undefined,
  ownLocation: { directory?: string } | undefined,
): boolean {
  if (!eventLocation?.directory) return true
  if (!ownLocation?.directory) return true
  return eventLocation.directory === ownLocation.directory
}
