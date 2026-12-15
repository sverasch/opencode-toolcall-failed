# opencode-toolcall-failed

OpenCode plugin that detects leaked tool-call failures, re-issues the lost
call, and draws attention to the failure.

## Failure mode

With some providers (typically vLLM serving Qwen-style models over an
OpenAI-compatible API), a model tool call can fail to parse: the raw
chat-template markup leaks into the assistant's plain-text output and the
response ends with the template's closing tool-call tag. OpenCode treats that
text as the final answer; the tool call is never executed.

`example.txt` is a real captured response of exactly this shape (prose, then
a raw tool-call block ending with the closing tag).

Root-cause note: these leaks often happen because the intended tool-call
argument content itself contains the template's boundary tags (closing tags,
function tags). The provider's XML tool-call parser then ends the call early
and the remainder leaks into content. This plugin's own source therefore
assembles the marker from fragments (`"<" + "/tool_call>"`) and never emits a
literal boundary tag inside a tool-call argument.

## What the plugin does

1. Subscribes to `session.text.ended` events (every finished assistant text part).
2. Checks the tail of each text part - the last `tailChars` characters,
   ignoring trailing whitespace - for the leaked-call marker.
3. On a match the tool call is considered lost, and the plugin:
   - draws attention: server-log warning plus a push notification
     (`attention: true`, best effort, requires a registered phone);
   - re-issues the call: prompts the session to retry the exact call through
     the native tool-calling mechanism. The lost call stays visible in the
     conversation history, so the model can copy it; the retry message names
     the parsed tool and its parameter keys.
4. Caps consecutive re-issues (`maxRetries`). Clean text endings and
   successful tool calls reset the streak. After the cap the plugin only
   alerts - a persistent leak usually means the provider's tool-call parser
   is misconfigured (e.g. vLLM `--tool-call-parser`), which no retry fixes.

Detection is tail-only by design: mentioning the marker mid-text (e.g.
explaining it) does not trigger a retry. Mentions inside the final
`tailChars` characters do - tune `tailChars` to taste.

## Options

Set in `opencode.json(c)` under the plugin entry:

| Option       | Default                              | Description |
| ------------ | ------------------------------------ | ----------- |
| `marker`     | the template's closing tool-call tag | String that marks a leaked call in the text tail |
| `tailChars`  | `64`                                 | How many trailing characters of each text part to inspect |
| `maxRetries` | `2`                                  | Max re-issues per consecutive failure streak (`0` = detect + alert only) |
| `notify`     | `true`                               | Send the attention push notification on failure |

## Install

Add the plugin to `~/.config/opencode/opencode.json` (global) or a project
`opencode.json(c)`:

```jsonc
{
  "plugins": ["/home/sverasch/Source/opencode-toolcall-failed"]
}
```

With options:

```jsonc
{
  "plugins": [
    { "package": "/home/sverasch/Source/opencode-toolcall-failed", "options": { "maxRetries": 3 } }
  ]
}
```

Config is watched and hot-reloaded; use `/reload` to force it.
