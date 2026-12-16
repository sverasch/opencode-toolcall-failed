import { Plugin } from "@opencode/plugin"
import {
  belongsToLocation,
  buildRetryPrompt,
  endsWithLeakedCall,
  extractLeakedCall,
  resolveOptions,
  type LeakedCall,
} from "./detect"

type PushSender = {
  send(notification: { id: string; sessionID: string; title?: string; body: string; attention?: boolean }): Promise<void>
}

export default Plugin.define({
  id: "toolcall-failed",
  async setup(ctx) {
    const cfg = resolveOptions(ctx.options)
    // Consecutive-failure streaks per session; reset on clean text endings
    // and successful tool calls.
    const streaks = new Map<string, { failures: number; lastFailedMessageID?: string }>()

    const notify = async (sessionID: string, body: string) => {
      if (!cfg.notify) return
      const push = (ctx.experimental as { push?: PushSender }).push
      if (!push) return
      try {
        await push.send({
          id: "toolcall-failed-" + sessionID,
          sessionID,
          title: "Tool call failure",
          body,
          attention: true,
        })
      } catch (err) {
        console.warn("[toolcall-failed] push notification failed:", err)
      }
    }

    const onPartEnded = async (
      data: { sessionID: string; assistantMessageID: string; text: string },
      source: "text" | "reasoning",
    ) => {
      const { sessionID, assistantMessageID, text } = data
      if (!endsWithLeakedCall(text, cfg.marker, cfg.tailChars)) {
        streaks.delete(sessionID)
        return
      }
      const streak = streaks.get(sessionID)
      if (streak?.lastFailedMessageID === assistantMessageID) return // already handled this message

      const failures = (streak?.failures ?? 0) + 1
      streaks.set(sessionID, { failures, lastFailedMessageID: assistantMessageID })

      const call: LeakedCall | undefined = extractLeakedCall(text, cfg.marker)
      const target = call?.tool ?? "(unknown tool)"
      console.warn(
        `[toolcall-failed] session ${sessionID}: assistant message ${assistantMessageID} (${source} part) ends with the leaked-call marker; tool call \`${target}\` was not executed (failure ${failures}, maxRetries ${cfg.maxRetries})`,
      )
      await notify(sessionID, `Tool call "${target}" leaked into text and was not executed. Auto-retry ${Math.min(failures, cfg.maxRetries)} of ${cfg.maxRetries}.`)

      if (failures > cfg.maxRetries) {
        console.warn(`[toolcall-failed] session ${sessionID}: retry limit reached; giving up on this streak. Check the provider's tool-call parser configuration.`)
        await notify(sessionID, `Tool call failure: retry limit reached (${cfg.maxRetries}). The provider's tool-call parser is likely misconfigured; manual fix required.`)
        return
      }

      await ctx.session.prompt({ sessionID, text: buildRetryPrompt(call, failures, cfg.maxRetries) })
      console.log(`[toolcall-failed] session ${sessionID}: re-issued ${target} via session prompt (retry ${failures}/${cfg.maxRetries})`)
    }

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          // Leaks are not confined to text parts: the 2026-12-16 incident had
          // the lost call surface at the tail of a REASONING ("thought") part
          // with no text part at all, so reasoning endings must be checked too.
          types: ["session.text.ended", "session.reasoning.ended", "session.tool.success"],
          signal: controller.signal,
        })) {
          try {
            // Only this instance's directory: the event bus is shared and
            // unscoped, and every open OpenCode instance loads this plugin -
            // without the check each instance would retry the same leak.
            const location = (event as { location?: { directory?: string } }).location
            if (!belongsToLocation(location, ctx.location)) continue
            if (event.type === "session.text.ended" || event.type === "session.reasoning.ended") {
              await onPartEnded(event.data, event.type === "session.text.ended" ? "text" : "reasoning")
            } else if (event.type === "session.tool.success") streaks.delete(event.data.sessionID)
          } catch (err) {
            console.error("[toolcall-failed] event handling failed:", err)
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) console.error("[toolcall-failed] event stream ended:", err)
      }
    })()

    console.log(
      `[toolcall-failed] loaded (marker tail check: last ${cfg.tailChars} chars of text+reasoning parts, maxRetries ${cfg.maxRetries})`,
    )
    return () => controller.abort()
  },
})
