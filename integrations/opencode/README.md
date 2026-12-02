# modelmux OpenCode integration

OpenCode V2 plugin that routes each root-session user turn through the local
modelmux control service. Tested with OpenCode `2.4.3` and
`@opencode/plugin` `2.4.3`; see [COMPATIBILITY.md](COMPATIBILITY.md).

## What it does

- Sends bounded task input and available-model facts to the local service.
- Applies a `switch` decision with `session.switchModel`, including the
  configured reasoning variant, before generation.
- Sets `maxTokens` from the decision's effective output limit on each model
  request.
- Keeps the applied route through tool continuations.
- Relies on OpenCode's native model/variant switch notice. The TUI part shows a
  toast only for routing failures and unavailable-service errors.
- Skips child/subagent sessions, empty prompts, and sessions whose current model
  no longer matches the last modelmux decision (a manual override).
- Fails closed on a new session when the service is unavailable. An
  already-applied route can continue when the service goes down mid-turn.

## Install

The integration is currently loaded from this repository, so keep the checkout
in place.

1. Install its dependencies once:

   ```sh
   cd integrations/opencode
   bun install --frozen-lockfile
   ```

2. Start the local service with a token and a configuration whose provider and
   model IDs match OpenCode:

   ```sh
   export MODELMUX_SERVICE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
   uv run modelmux serve --config /path/to/router.toml --host 127.0.0.1 --port 8765
   ```

3. Add the plugin to `opencode.json(c)`:

   ```jsonc
   {
     "plugins": [
       {
         "package": "/absolute/path/to/modelmux/integrations/opencode",
         "options": {
           "serviceUrl": "http://127.0.0.1:8765",
           "tokenEnv": "MODELMUX_SERVICE_TOKEN"
         }
       }
     ]
   }
   ```

4. Open OpenCode normally. The service and plugin must be running in the same
   environment so `tokenEnv` is visible to the OpenCode server.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `serviceUrl` | `http://127.0.0.1:8765` | Loopback modelmux service URL. Non-loopback URLs are refused. |
| `tokenEnv` | `MODELMUX_SERVICE_TOKEN` | Environment variable holding the bearer token. |

A missing or empty token disables routing and logs a startup warning; OpenCode
continues without modelmux.

## Configuration mapping

`profile.provider` is the OpenCode provider ID and `profile.model` is the
OpenCode model ID. A leading `provider/` on `model` is stripped, so both
`model = "cheap"` and `model = "mock/cheap"` work with provider `mock`. Model
IDs that contain a slash, such as OpenRouter IDs, keep the rest of the path.

`profile.reasoning_effort` must name an OpenCode variant on that model. A
profile whose variant is not present is reported as unavailable and is not
selected.

## Development

```sh
cd integrations/opencode
bun install --frozen-lockfile
bun run typecheck
bun test
```

The tests are offline. They validate translations and the loopback client
against the committed `contracts/v1` schemas and fixtures.

## Current limits

- The service is not started automatically by the plugin yet.
- The plugin loads from this repository and needs its Bun dependencies; there
  is no published bundle or npm package yet.
- Cross-provider history portability is reported as `true`; it has only been
  proven with one mock provider so far.
- Application-failure recovery is implemented but not yet exercised end to end.
- Usage, cost, and cache facts are not reported.
- The plugin is repo-local; it is not published as an npm package.
