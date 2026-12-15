# Notes

Investigation and design notes for the toolcall-failed plugin.

## Failure mode (what example.txt shows)

- With vLLM serving Qwen-style models over an OpenAI-compatible API, the
  provider's tool-call parser can fail on a model tool call.
- The raw chat-template markup then leaks into the assistant's plain-text
  output; the response ends with the template's closing tool-call tag.
- OpenCode treats that text as the final answer: the tool call is never
  executed and the turn just ends.
- `example.txt` is a real captured response of exactly this shape: prose,
  then a raw tool-call block (a `question` call) ending with the closing tag.

## Root-cause insights

- These leaks often happen because the intended tool-call argument content
  itself contains the template's boundary tags (closing tags, function tags).
  The provider's XML tool-call parser ends the call early, and the remainder
  leaks into content. example.txt demonstrates both: its parameter JSON
  contains the opening tag once and the closing tag once.
- The closing tag behaves like a tokenizer special token: the model cannot
  echo it on demand as plain content (an explicit echo test returned clean
  text). Leaks therefore cannot be reproduced deliberately - detection is
  unit-tested against the captured example, and the event pipeline was
  proven with a throwaway probe plugin.
- Separately observed in this environment: intermittent corrupted/special
  tokens inside tool-call arguments (e.g. a leaked `<|` fragment) cause
  random "tool call failed" errors, independent of the marker bug.
- Consequence for this repo: the plugin's source assembles boundary tags
  from fragments (`"<" + "/tool_call>"`) and never emits a literal closing
  tag inside a tool-call argument - a plugin must not trip its own bug.

## What the plugin does

1. Subscribes to `session.text.ended` (every finished assistant text part).
2. Checks the tail of each part - the last `tailChars` characters, ignoring
   trailing whitespace - for the leaked-call marker. Mid-text mentions do
   not trigger; mentions inside the final window do (tune `tailChars`).
3. On a match, the call is considered lost, and the plugin:
   - draws attention: server-log warning plus an attention push
     notification (best effort; requires a registered phone);
   - re-issues the call: parses the leaked block for the tool name and
     parameter keys, then prompts the session to retry that exact call
     through the native tool-calling mechanism. The lost call stays visible
     in history, so the model can copy it.
4. Caps consecutive re-issues (`maxRetries`, default 2). Clean text endings
   and successful tool calls reset the streak. After the cap the plugin only
   alerts: a persistent leak usually means the provider's tool-call parser
   is misconfigured (e.g. vLLM `--tool-call-parser`), which no retry fixes.

## Verification performed

- Unit: tail detection and block extraction against example.txt, including
  the parameter-JSON-contains-markers case. Extraction anchors on the
  opening tag immediately followed by the function tag (the template always
  emits that pair adjacent) and ends the block at the last closing marker,
  so marker strings inside parameter values neither mis-start nor truncate
  it.
- Live: a probe plugin captured `session.text.ended` events carrying exactly
  the fields the handler reads (`sessionID`, `assistantMessageID`, `text`).
- Load: plugin loads into OpenCode 2.5.1 with zero server-log errors;
  plugin reconciliation completed with it active.

## Install / operations

- Registered globally in `~/.config/opencode/opencode.json`:
  `plugins: ["/home/sverasch/Source/opencode-toolcall-failed"]`.
  Absolute path - update the entry if this repo moves.
- Config is watched and hot-reloaded; `/reload` forces a full reload.
- Options (object form in `plugins`): `marker` (default: the template's
  closing tool-call tag), `tailChars` (64), `maxRetries` (2; 0 = detect and
  alert only), `notify` (true).
- Observability: `[toolcall-failed]` lines in the server log, the retry
  message visible in the session, and phone notifications when `notify` is
  on and a phone is registered.
