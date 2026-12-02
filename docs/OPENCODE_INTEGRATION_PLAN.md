# OpenCode integration plan

Target: OpenCode 2.4.3 with the V2 plugin API (`@opencode/plugin` 2.4.3). The
V1 hooks (`chat.message`, `chat.params`, `@opencode-ai/plugin`) are not used.

## Verified extension points

- `ctx.session.hook("prompt", ...)` runs before durable prompt admission.
- `ctx.session.switchModel(...)` changes the session model and accepts a
  `variant`.
- `ctx.session.hook("context", ...)` runs immediately before each agent model
  request, including tool continuations, and can set `maxTokens`.
- `experimental.model.resolve` is same-provider only and does not change the
  session selection, so it is not the primary mechanism.
- A TUI part can show a native toast with `context.ui.toast.show(...)`.
- `ctx.rpc` events connect the server part to the TUI part.

## M2B.0: feasibility spike (gate)

Build a minimal plugin and two local mock models, then verify:

1. the `prompt` hook runs before the first model request;
2. `switchModel` inside the `prompt` hook affects the current turn;
3. a variant reaches the upstream request;
4. a tool continuation keeps the switched model;
5. the toast appears after apply;
6. unloading disposes hooks and child processes.

Record the tested version, call sites, event order, and limitations in
`integrations/opencode/COMPATIBILITY.md`.

If `switchModel` does not affect the current turn, evaluate
`experimental.model.resolve` or a small patch. Do not build a gateway first.

### Phase 0 result

Passed on OpenCode 2.4.3 with a local mock provider:

- `switchModel` inside the `prompt` hook changed the current turn from
  `mock/cheap` to `mock/hard#high`;
- the variant produced `reasoning_effort: "high"` in the upstream request;
- the tool continuation used the same model and variant;
- `context` options produced `max_completion_tokens: 64`;
- the RPC event reached the TUI and the toast rendered;
- OpenCode itself showed `Switched model to Mock Hard (high)`.

The native switch notice is sufficient for successful switches. Do not add a
second success toast; keep a custom TUI notice only for failure or special
cases. Details are in `integrations/opencode/COMPATIBILITY.md`.

## M2B.1: core and service additions

- Add a harness-neutral `TaskInput` path to `/v1/route`: messages and tools,
  plus explicit upstream omission counts. The service calls
  `extract_task_state` before routing. Keep the v1 contract additive.
- Add authenticated `GET /v1/profiles` returning the safe profile catalog:
  profile ID, provider, model, reasoning effort, capabilities, rank, context
  and output limits. No credentials.
- Define the adapter mapping: `provider` is the OpenCode provider ID and
  `model` is the OpenCode model ID, with an optional leading `provider/`
  prefix stripped for compatibility with the existing example configuration.
- Test extraction, omission flags, request bounds, and catalog contents.

### Phase 1 result

The `task_input` path and `GET /v1/profiles` endpoint are implemented with
generated schemas and fixtures. The existing example configuration remains
valid under the adapter mapping.

## M2B.2: plugin package

```text
integrations/opencode/
  package.json
  bun.lock
  tsconfig.json
  src/index.ts       # server hooks, RPC, per-session state
  src/client.ts      # loopback client and schema validation
  src/translate.ts   # OpenCode facts <-> modelmux contract
  src/rpc.ts         # applied-route event for the TUI
  src/tui.tsx        # native toast
  tests/
  README.md
  COMPATIBILITY.md
```

- `client.ts`: bearer token from an environment variable, loopback URL,
  timeout, abort, schema validation, safe errors.
- `translate.ts`: transcript to `TaskInput`, model catalog to availability,
  model refs to profiles, decision to apply plan.
- No policy, thresholds, fallback selection, or scoring in TypeScript.
- Add a Bun CI job for typecheck, tests, and schema validation.

### Phase 2 result

The package is in `integrations/opencode` with a typed loopback client,
translation helpers, RPC notice event, and TUI failure toast. Bun typecheck and
20 offline tests pass. `ctx.model.list()` and `ctx.agent.get()` return
`{location, data}`; `ctx.session.get()` and `ctx.session.context()` return their
data directly. The client validates every outgoing request and incoming
response against the committed v1 schemas.

## M2B.3: apply and protocol

On a new user prompt:

1. Skip child sessions, non-text prompts, and explicitly unmanaged models.
2. Collect session, transcript, agent instructions, and available models.
3. Call `/v1/route` with `event_kind=new_user_turn`,
   `user_turn_id=messageID`, and a monotonic revision.
4. Apply `switch` with `switchModel`, read back the session model, and post
   `ApplicationResult` `applied`. Keep `keep`/`defer`. Stop without generating
   on `stop`.
5. Store `decision_id`, `profile_id`, and `revision` in the admitted user
   message metadata.
6. On apply failure, post `rejected`, call route once with
   `application_failed` and `rejected_effective`, apply one fallback, then
   stop on exhaustion.

On `context`:

- primary requests only;
- set `maxTokens` from the pinned output limit;
- reuse the prompt-hook decision for the first request;
- call route with `event_kind=tool_continuation` once per turn, then reuse the
  service's deduplicated decision;
- if the request model no longer matches the pin, re-apply once or stop.

On switch success, rely on OpenCode's native model-switch notice. Emit an RPC
event only for a failure notice or another case the native UI does not cover,
and deduplicate it per decision.

### Phase 3 result

The prompt hook routes, applies the model/variant, reads the session back, and
posts an application result. The admitted user message carries the decision,
revision, and effective configuration, so a later process reconstructs the
current route without plugin storage. The context hook applies the output limit
and checks one tool continuation per turn. A service outage on a new session
emits a warning toast and blocks admission; an existing applied route continues.

## M2B.4: failure and lifecycle

- Service down or timeout: keep an already-applied route for tool
  continuations; for a new turn with no applied route, fail closed with an
  error. Never invent a model.
- Reconstruct current state after restart from message metadata and
  `session.model`.
- Detect manual model changes and follow the override rule.
- Bound per-session memory and keep logs free of prompts and credentials.
- Decide between a plugin-managed service child and a documented persistent
  service after the spike.

### Phase 4 status

Restart recovery, manual override detection, service-down behavior, and bounded
per-session state are implemented. Service startup is still manual; deciding
between a plugin-managed child and a persistent service remains.

## M2B.5: end-to-end proof

With OpenCode 2.4.3 and mock upstreams:

1. routine prompt selects cheap and the mock sees the expected model and
   variant before generation;
2. a hard follow-up escalates and shows exactly one native notice;
3. a tool continuation keeps the route without a second judge call;
4. no duplicate generation per user turn;
5. application failure recovers at most once;
6. service-down and cancellation paths;
7. exact commands, version, outbound model and effort, and evidence.

Native toast is checked in the TUI. A headless test that cannot observe it must
report that gap.

### Phase 5 result

The mock end-to-end flow passed:

- first turn selected `mock/cheap#low` and set `max_completion_tokens` to 2048;
- a later "delete data from production" turn escalated to `mock/hard#high` with
  `max_completion_tokens` 8192;
- the tool continuation stayed on `mock/hard#high` with no judge call;
- the TUI showed the native variant and model notices;
- a second OpenCode process reconstructed the current route from the admitted
  message metadata;
- with the service stopped, a new session showed
  `modelmux unavailable (unreachable)` and did not generate.

Application-failure recovery and cross-provider history are not yet exercised.

## M2B.6: packaging and docs

- `integrations/opencode/README.md`: one-time install, service URL and token,
  config path, service startup.
- `COMPATIBILITY.md`: tested version, hooks, variant mapping, same-provider
  limitation of `experimental.model.resolve`, known gaps.
- Update root README and `docs/PROGRESS.md`.
- No gateway unless the spike fails.

### Phase 6 status

`integrations/opencode/README.md`, `COMPATIBILITY.md`, the root README section,
and the Bun CI job are in place. Automatic service startup and a published
package remain open.

## Decisions

| Decision | Recommendation |
| --- | --- |
| Task-state extraction | Service accepts `task_input` and calls the Python extractor. |
| Model/profile IDs | `provider` is the OpenCode provider ID; `model` is the model ID, with an optional leading `provider/` stripped. |
| Reasoning effort | Use the OpenCode variant ID; profile is unavailable if missing. |
| Unmanaged explicit model | Skip routing and log once; do not override silently. |
| Subagent sessions | Skip in V1. |
| Tool continuation | One `tool_continuation` call per turn, then reuse. |
| Service lifecycle | Plugin-managed child if stable; otherwise persistent service. |
| Notification | Use OpenCode's native model-switch notice; TUI toast only for failures or special cases. |

## Definition of done

- Stock OpenCode 2.4.3 with the plugin and a mock upstream applies the selected
  model and variant before generation.
- Tool loops keep the route without rejudging.
- One native notice per applied switch.
- Application results are acknowledged and failures recover at most once.
- No prompts, credentials, or raw errors in logs or decisions.
- CI covers Python, TypeScript, and schema drift.
- `COMPATIBILITY.md` records tested behavior, not assumptions.
