/**
 * Unit tests for the detection helpers in src/detect.ts.
 *
 * Fixtures — two real captured leaks, saved verbatim:
 * - ../example.txt — a leaked call in an assistant TEXT part (`question`
 *   call whose parameter JSON itself contains boundary markers).
 * - ../example-reasoning.txt — a leaked call in a REASONING ("thought")
 *   part: session ses_d83ae606cffe5tY1iQCyuPiUyR, message
 *   msg_27c73c389001oJ1ZWLNlvMRsP2 (2026-12-16T01:24:51Z), model
 *   Qwen/Qwen4-35B-A3B-FP8 via vLLM. The turn ended finish=stop with no
 *   text part and no tool part — the lost `read` call is why the plugin
 *   must also watch session.reasoning.ended.
 *   sha256: 373c04e8cef7ab399fea590f9bee822ff0e5695f8a37474c016e9fc720d1fce3
 *
 * Boundary tags are never written literally in this file; refer to them via
 * DEFAULTS.marker (see NOTES.md — emitting a literal closing tag inside a
 * tool-call argument is what breaks the provider's parsing in the first
 * place).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { DEFAULTS, belongsToLocation, buildRetryPrompt, endsWithLeakedCall, extractLeakedCall } from "../src/detect.ts"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const textFixture = readFileSync(path.join(root, "example.txt"), "utf8")
const reasoningFixture = readFileSync(path.join(root, "example-reasoning.txt"), "utf8")

test("reasoning fixture: tail check triggers with default options", () => {
  assert.equal(endsWithLeakedCall(reasoningFixture, DEFAULTS.marker, DEFAULTS.tailChars), true)
  const trimmed = reasoningFixture.replace(/\s+$/, "")
  const fromEnd = trimmed.length - trimmed.lastIndexOf(DEFAULTS.marker)
  assert.ok(fromEnd <= DEFAULTS.tailChars, "marker must sit inside the last tailChars characters")
})

test("reasoning fixture: extraction recovers the lost read call", () => {
  const call = extractLeakedCall(reasoningFixture, DEFAULTS.marker)
  assert.ok(call, "expected a leaked call to be extracted")
  assert.equal(call.tool, "read")
  assert.deepEqual(call.params, {
    path: "/home/sverasch/Source/lowping-web/packages/core/src/services/credit-escrow.ts",
  })
  assert.ok(call.block.endsWith(DEFAULTS.marker), "block must end at the closing marker")
  assert.ok(call.block.includes("function=read"), "block must contain the function tag")
})

test("reasoning fixture: retry prompt names the lost tool and parameter", () => {
  const prompt = buildRetryPrompt(extractLeakedCall(reasoningFixture, DEFAULTS.marker), 1, DEFAULTS.maxRetries)
  assert.ok(prompt.includes("[toolcall-failed]"))
  assert.ok(prompt.includes('"read"'), "prompt must name the lost tool")
  assert.ok(prompt.includes("path"), "prompt must list the parameter keys")
  assert.ok(prompt.includes("retry 1 of 2"))
})

test("text fixture (example.txt): tail check triggers", () => {
  assert.equal(endsWithLeakedCall(textFixture, DEFAULTS.marker, DEFAULTS.tailChars), true)
})

test("text fixture (example.txt): markers inside parameter JSON do not truncate extraction", () => {
  const call = extractLeakedCall(textFixture, DEFAULTS.marker)
  assert.ok(call, "expected a leaked call to be extracted")
  assert.equal(call.tool, "question")
  assert.ok("questions" in call.params, "the parameter JSON key must survive")
  assert.ok(call.block.endsWith(DEFAULTS.marker), "block must run to the LAST closing marker, not one inside a value")
})

test("synthetic: a mid-text marker mention does not trigger", () => {
  const mid = `Explaining the failure mode: the template closes a call with ${DEFAULTS.marker}, and then the prose continues on and on, well past the tail window, all the way to a clean stop.`
  assert.equal(endsWithLeakedCall(mid, DEFAULTS.marker, DEFAULTS.tailChars), false)
})

test("synthetic: a clean ending does not trigger", () => {
  assert.equal(endsWithLeakedCall("All done, the tests pass.", DEFAULTS.marker, DEFAULTS.tailChars), false)
})

test("belongsToLocation: same directory is owned; other directory is not", () => {
  const own = { directory: "/home/test/project" }
  assert.equal(belongsToLocation({ directory: "/home/test/project" }, own), true)
  assert.equal(belongsToLocation({ directory: "/home/other/project" }, own), false)
})

test("belongsToLocation: fails open when either side lacks a location", () => {
  const own = { directory: "/home/test/project" }
  assert.equal(belongsToLocation(undefined, own), true, "event without location must still be handled")
  assert.equal(belongsToLocation({ directory: "/home/other" }, undefined), true, "instance without location must still act")
})