/**
 * Event-routing tests for the plugin (src/index.ts) with a mocked context.
 *
 * Regression test for the 2026-12-16 incident: a tool call leaked into a
 * REASONING ("thought") part, the turn ended finish=stop with no text or
 * tool part, and the plugin stayed silent because it only watched
 * session.text.ended. The captured reasoning leak (../example-reasoning.txt;
 * provenance in test/detect.test.ts) is replayed as session.reasoning.ended
 * and must trigger the same retry flow as a text-part leak.
 */
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import plugin from "../src/index.ts"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const reasoningFixture = readFileSync(path.join(root, "example-reasoning.txt"), "utf8")

// The plugin handler logs via console; keep the suite output readable.
const logged: string[] = []
const realWarn = console.warn
const realLog = console.log
before(() => {
  console.warn = (...args: unknown[]) => void logged.push(args.join(" "))
  console.log = (...args: unknown[]) => void logged.push(args.join(" "))
})
after(() => {
  console.warn = realWarn
  console.log = realLog
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 15))

function makeCtx(options: Record<string, unknown> = {}) {
  const prompts: Array<{ sessionID: string; text: string }> = []
  const queue: Array<{ type: string; data: Record<string, unknown>; location?: { directory: string } }> = []
  const waiters: Array<() => void> = []
  const ctx = {
    options,
    location: { directory: "/home/test/project" },
    experimental: {},
    session: {
      prompt: async (p: { sessionID: string; text: string }) => {
        prompts.push(p)
      },
    },
    event: {
      // Faithful enough: delivers queued events whose type matches the
      // subscription filter, then parks until more arrive or we abort.
      subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        return {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              if (signal.aborted) return
              const idx = queue.findIndex((e) => types.includes(e.type))
              if (idx === -1) await new Promise<void>((resolve) => waiters.push(resolve))
              else yield queue.splice(idx, 1)[0]
            }
          },
        }
      },
    },
  }
  return {
    ctx,
    prompts,
    push: (type: string, data: Record<string, unknown>, location?: { directory: string }) => {
      queue.push({ type, data, location })
      for (const resolve of waiters.splice(0)) resolve()
    },
  }
}

const ended = (sessionID: string, assistantMessageID: string, text: string) => ({
  sessionID,
  assistantMessageID,
  ordinal: 0,
  text,
})

async function withPlugin(run: (h: ReturnType<typeof makeCtx>) => Promise<void>, options?: Record<string, unknown>) {
  const h = makeCtx(options)
  const cleanup = await plugin.setup(h.ctx as never)
  try {
    await run(h)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
}

test("a leak in a reasoning part triggers a retry (the 2026-12-16 incident)", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture))
    await flush()
    assert.equal(prompts.length, 1, "the reasoning leak must produce exactly one retry prompt")
    assert.ok(prompts[0].text.includes("[toolcall-failed]"))
    assert.ok(prompts[0].text.includes('"read"'), "the retry must name the lost tool")
  })
})

test("a leak in a text part still triggers a retry (existing behavior)", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.text.ended", ended("ses_test", "msg_1", reasoningFixture))
    await flush()
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0].text.includes('"read"'))
  })
})

test("clean text does not trigger", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.text.ended", ended("ses_test", "msg_1", "All done."))
    await flush()
    assert.equal(prompts.length, 0)
  })
})

test("an event from another instance's directory is ignored", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture), {
      directory: "/home/someone/else",
    })
    await flush()
    assert.equal(prompts.length, 0, "only the instance owning the session may act")
  })
})

test("an event from this instance's directory is handled", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture), {
      directory: "/home/test/project",
    })
    await flush()
    assert.equal(prompts.length, 1)
  })
})

test("the same message ending both part types retries only once", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture))
    push("session.text.ended", ended("ses_test", "msg_1", reasoningFixture))
    await flush()
    assert.equal(prompts.length, 1, "dedupe by assistantMessageID must hold across part types")
  })
})

test("consecutive leaks are capped at maxRetries", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture))
    push("session.reasoning.ended", ended("ses_test", "msg_2", reasoningFixture))
    push("session.reasoning.ended", ended("ses_test", "msg_3", reasoningFixture))
    await flush()
    assert.equal(prompts.length, 2, "default maxRetries is 2; the third leak must only alert")
  })
})

test("a successful tool call resets the failure streak", async () => {
  await withPlugin(async ({ prompts, push }) => {
    push("session.reasoning.ended", ended("ses_test", "msg_1", reasoningFixture))
    push("session.tool.success", { sessionID: "ses_test" })
    push("session.reasoning.ended", ended("ses_test", "msg_2", reasoningFixture))
    push("session.reasoning.ended", ended("ses_test", "msg_3", reasoningFixture))
    await flush()
    assert.equal(prompts.length, 3, "the reset must let a fresh streak retry again")
  })
})