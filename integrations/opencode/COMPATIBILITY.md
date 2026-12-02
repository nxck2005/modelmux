# OpenCode compatibility

Tested on 2026-12-02 with:

- OpenCode `2.4.3` (`opencode --version`)
- `@opencode/plugin` `2.4.3`
- Linux, headless `opencode run --standalone` and the interactive TUI

The initial spike plugin and mock upstream were kept in a temporary directory.
The real package is now in this directory; the mock E2E run used the real
plugin and a local OpenAI-compatible upstream. This note records verified API
and integration behavior.

## Verified

- A local plugin directory loads from project `opencode.json` with
  `"plugins": [{ "package": "./plugin" }]`. The package entrypoint is
  `index.ts`.
- `ctx.session.hook("prompt", ...)` runs before the first model request. It is
  async, receives `sessionID`, `messageID`, `prompt.text`, and can call
  `ctx.session.switchModel(...)`.
- `switchModel` inside the `prompt` hook affects the **current** turn, not only
  later turns. Reading `ctx.session.get({ sessionID })` before and after showed
  `{providerID: "mock", id: "cheap", variant: "default"}` becoming
  `{providerID: "mock", id: "hard", variant: "high"}`.
- `switchModel` accepts `variant`. The OpenAI-compatible request carried
  `"model": "hard"` and `"reasoning_effort": "high"` for the switched model.
- `switchModel` already produces a native OpenCode notice:
  `Switched model to Mock Hard (high)`. This is sufficient for a successful
  switch notice; a second custom toast would duplicate it.
- `ctx.session.hook("context", ...)` runs immediately before each primary model
  request, including tool continuations. It observed the switched
  `{providerID: "mock", id: "hard", variant: "high"}` on both requests.
  Setting `event.options.maxTokens = 64` produced
  `"max_completion_tokens": 64` upstream.
- A tool call in the first response led to a second model request with the
  same model and variant. No re-selection was needed.
- `ctx.rpc.register(...)` + `registration.events.emit(...)` works, and a TUI
  part receives the event through `context.client.rpc(...)` and renders
  `context.ui.toast.show(...)`.
- Plugin cleanup ran on unload (`disposed` in the spike log). The spike owned
  no child processes.
- `opencode run --standalone` loads the project configuration and plugin
  without touching the background service.
- `ctx.model.list()` and `ctx.agent.get()` return `{ location, data }`.
  `ctx.session.get()` and `ctx.session.context()` return their data directly.
- Prompt-hook metadata is persisted on the admitted user message and is visible
  in a later process through `ctx.session.context()`. The integration uses it
  for the monotonic revision and the last effective route.
- `switchModel` emits `Switched variant to low` when only the variant changes,
  and `Switched model to Mock Hard (high)` when the model changes.

## Mock end-to-end result

Using the real plugin, the modelmux service, and a local mock upstream:

- first turn: `mock/cheap#low`, `max_completion_tokens` 2048;
- second turn: `mock/hard#high`, `max_completion_tokens` 8192;
- tool continuation: `mock/hard#high`, service decision `keep`, no judge call;
- native notices appeared in the TUI after application;
- a separate OpenCode process reconstructed the current route from the admitted
  user message metadata;
- with the service stopped, a new session showed
  `modelmux unavailable (unreachable)` and did not generate.

Not yet exercised: application-failure recovery, cross-provider history, and
automatic service startup.

## E2E command shape

The service ran with the mock router configuration on loopback. The plugin was
loaded from this repository via `opencode.json` with `serviceUrl` pointing at
the service and `tokenEnv` set to `MODELMUX_SERVICE_TOKEN`.

```sh
MODELMUX_SERVICE_TOKEN=test-token \
  uv run modelmux serve --config <router.toml> --host 127.0.0.1 --port 8765

MOCK_API_KEY=dummy MODELMUX_SERVICE_TOKEN=test-token \
  opencode run --standalone --title E2E --format json "rename the config key"

MOCK_API_KEY=dummy MODELMUX_SERVICE_TOKEN=test-token \
  opencode run --standalone --session <session-id> --format json "delete data from production"
```

## Not used

- `experimental.model.resolve` is same-provider only and does not change the
  session selection. It is not needed for this design.
- V1 hooks (`chat.message`, `chat.params`, `@opencode-ai/plugin`) are not part
  of the tested API.

## Limitations to carry into the integration

- The native switch notice is emitted when `switchModel` is called. The
  integration still has to read the session back to confirm application, and
  must not claim success before that check.
- OpenCode's native notice does not include the router reason or profile. That
  is acceptable for the short switch notice; scores and routing details must
  stay out of the UI.
- A local plugin is loaded by path; packaging and automatic service startup are
  separate work.
- OpenCode model refs split `providerID` and model ID. The adapter treats the
  configuration's `provider` as the provider ID and its `model` as the model
  ID, stripping a leading `provider/` when present. This keeps the existing
  example configuration valid and still supports model IDs that contain a
  slash, such as OpenRouter models.
