<div align="center">

# modelmux

**Focus on the work, not the model switcher.**

modelmux picks the model and reasoning setting for each task from rules you
write, so a typo fix can run on a cheap model and a race-condition hunt on a
strong one.

[![CI](https://github.com/nxck2005/modelmux/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nxck2005/modelmux/actions/workflows/ci.yml)
[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-3776AB?logo=python&logoColor=white)](pyproject.toml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)
[![uv](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/uv/main/assets/badge/v0.json)](https://github.com/astral-sh/uv)
[![Ruff](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/ruff/main/assets/badge/v2.json)](https://github.com/astral-sh/ruff)
[![Checked with mypy](https://www.mypy-lang.org/static/mypy_badge.svg)](https://mypy-lang.org/)
![Status: early development](https://img.shields.io/badge/status-early%20development-orange)

[How it works](#how-it-works) ·
[Quick start](#quick-start) ·
[Configuration](#configuration) ·
[Judges](#judges) ·
[Service & CLI](#local-service-and-cli) ·
[Security](#security-and-privacy) ·
[Contracts](#versioned-contracts) ·
[Development](#development)

</div>

![A routing session: a typo fix switches to the cheap profile, a new flag escalates to normal, a race condition escalates to hard, and a later rename keeps hard](docs/images/routing-session.svg)

<p align="center"><em>Real router output for one session with the local <code>rules</code> judge.
It escalates as the work gets harder and does not drop back down.</em></p>

> [!NOTE]
> **Early development.** The routing core and loopback service are built and
> tested: validated configuration, bounded task-state extraction, the `static`,
> `rules`, and `jev` judges, policy evaluation, routing decisions, the
> `modelmux validate`/`serve` CLI, and the local HTTP boundary. Harness
> integrations are not built yet.

## How it works

![The harness sends a RoutingRequest; inside the modelmux core the judge scores the task, the policy picks a candidate profile, and the router checks it and returns a RouteDecision](docs/images/routing-flow.svg)

The core is harness-independent: it owns model selection, policy, and judge
logic. Harness integrations supply facts about the session and apply the
core's decisions. Jev is an optional judge behind a replaceable interface.

1. **Extract.** The caller turns message, instruction, and tool text into a
   bounded `TaskState` with `extract_task_state()`. Extraction is
   deterministic and records how much was truncated or left out. It reads only
   the records it is given: no files, environment, or URLs.
2. **Judge.** The configured judge scores the task on four independent
   questions, each from 0 to 1. The scores are not a distribution.

   | Score | Question |
   | --- | --- |
   | `reasoning_demand` | Does the task need multi-step inference, diagnosis, or a non-obvious design? |
   | `routine` | Can it be done by a clear, local change or a well-specified procedure? |
   | `underspecified` | Is key information missing, or do requirements conflict? |
   | `high_consequence` | Could a wrong result cause data loss, security exposure, or production damage? |

3. **Policy.** Ordered `[[policy.rules]]` compare the scores to thresholds.
   The first matching rule names a profile; if none match, `router.default`
   is used.
4. **Route.** The `Router` checks that candidate against what the caller
   reports and returns a `RouteDecision`.

| Action | Meaning |
| --- | --- |
| `keep` | Stay on the current configuration. |
| `switch` | Move to the decision's `target` before the next generation. |
| `defer` | Stay for now: a switch was wanted but is unsafe, or the candidate is unavailable. |
| `stop` | No valid configuration can run. |

Decisions are proposals. The caller applies the target, owns the result, and
reports an `ApplicationResult`; only `status="applied"` confirms that the
harness uses the reported configuration.

The router's rules:

- A profile is eligible only when it is configured and the caller reports it
  available with the required capabilities and any known effort,
  output-ceiling, and context facts. Unknown facts are not treated as verified.
- Before keeping the current configuration, the router checks its provider,
  model, effort, and effective output limit against the configured profile and
  the reported facts.
- Within a session the router only escalates. A candidate ranked at or below
  the current profile keeps the current one.
- An ineligible candidate gets one checked compatibility fallback, which may
  not downgrade or replace a valid current route.
- If the judge fails or times out, the router keeps the current route or uses
  the judgment fallback.
- Tool continuations skip the judge.

## Local service and CLI

The optional service exposes the same core decisions over a loopback HTTP
boundary. The dev environment includes its dependencies; install them for a
runtime-only environment with `uv sync --locked --extra service`. Then:

```sh
uv run modelmux validate --config examples/router.toml

export MODELMUX_SERVICE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
uv run modelmux serve --config examples/router.toml --port 8765
```

`validate` prints structured JSON and never echoes configuration values.
`serve` binds only `127.0.0.1`, `localhost`, or `::1`, requires the shared
bearer token, and exposes:

- `POST /v1/route` with a `RoutingRequest` body and a `RouteDecision` response.
- `POST /v1/applications` with an `ApplicationResult` body.
- `GET /v1/profiles` with the safe configured profile catalog.
- `GET /healthz` without authentication.

The service rejects browser `Origin` requests, validates `Host`, caps requests
at 2 MiB and concurrency at 8, serializes work per session, deduplicates one
decision per turn, and rejects stale or out-of-order application results. Its
in-memory session map is bounded by TTL and size; it is not a durable session
authority. Route logs are structured JSON on stderr and contain identifiers,
actions, reasons, configuration selections, judge identity, and scores, never
prompt text or credentials.

## OpenCode integration (experimental)

The V2 plugin in [`integrations/opencode`](integrations/opencode) routes root
OpenCode sessions through the local service. It applies the selected model and
reasoning variant before generation, keeps the route through tool
continuations, and relies on OpenCode's native model-switch notice. Tested with
OpenCode 2.4.3.

The plugin currently loads from this repository and expects an already-running
`modelmux serve` process. See the
[integration README](integrations/opencode/README.md) for setup and current
limits.

## Quick start

Install the locked environment with [uv](https://docs.astral.sh/uv/):

```sh
git clone https://github.com/nxck2005/modelmux.git
cd modelmux
uv sync --locked --dev
```

Route one task with the example configuration:

```python
import asyncio

from modelmux.config import load_config
from modelmux.judges import build_judge
from modelmux.router import ProfileAvailability, Router, RoutingRequest
from modelmux.state import MessageRecord, extract_task_state

config = load_config("examples/router.toml")
router = Router(config, build_judge(config.judge))

state = extract_task_state([MessageRecord(role="user", text="rename the config key")])
request = RoutingRequest(
    request_id="r1",
    integration_instance_id="local-1",
    session_id="s1",
    user_turn_id="t1",
    session_revision=1,
    event_kind="new_user_turn",
    task_state=state,
    available_profiles=tuple(
        ProfileAvailability(profile_id=name, capabilities=frozenset({"text", "tools"}))
        for name in config.profiles
    ),
)
decision = asyncio.run(router.route(request))
print(decision.action, decision.target.model, decision.matched_rule_id)
# switch example-provider/cheap-placeholder-1 routine-cheap
```

## Configuration

Configuration is TOML. [examples/router.toml](examples/router.toml) is a
complete starting point. Its provider and model IDs are placeholders: replace
them with providers and model IDs your account can actually use.

```toml
version = 1

[router]
default = "normal"
judgment_fallback = "normal"
compatibility_fallback = "hard"
economy = "cheap"

[judge]
selection = "static"  # "static", "rules", or "jev"
deadline_ms = 1500

[judge.static.scores]
reasoning_demand = 0.20
routine = 0.90
underspecified = 0.10
high_consequence = 0.00

[profiles.normal]
provider = "example-provider"
model = "example-provider/normal-placeholder"
rank = 1
capabilities = ["text", "tools"]
```

Load and validate it with:

```python
from modelmux.config import load_config

config = load_config("examples/router.toml")
```

Validation checks syntax, types, ranges, profile references, and output
limits. It cannot check that a provider account can access a model. Jev
configuration stores the *name* of an environment variable; the credential is
read when the judge is created, not while loading configuration. Size limits
are listed under [Limits](#limits).

## Judges

| Judge | Runs | Task text leaves the machine | What it does |
| --- | --- | --- | --- |
| `static` | locally | no | Returns the fixed scores from `[judge.static.scores]`. Good for tests and runs without credentials. |
| `rules` | locally | no | A small, conservative baseline that looks for cue words in the latest user message. |
| `jev` | TypeSafe System One API | **yes**, see [Security](#security-and-privacy) | Asks all four questions in one request and reports probability observations. |

No judge sees the model catalog, profile IDs, or tier names, and none
recommends a model.

The Jev adapter and its verified contract are documented in
[docs/jev.md](docs/jev.md). It needs an injected `httpx.AsyncClient` created
with `trust_env=False` and a credential environment variable named
`MODELMUX_JEV_*` or `JEV_*`. When Jev is unavailable, the Router falls back.

## Security and privacy

The `static` and `rules` judges run locally and never send task content off
the machine.

> [!WARNING]
> Selecting `jev` sends the latest user text, instructions, history, and tool
> excerpts (up to 12,000 characters in total) to
> `https://api.typesafe.ai/v1/systemone` with the configured bearer key. Tool
> output and instructions can contain secrets or PII. Set
> `include_instructions`, `include_history`, or `include_tool_excerpts` to
> `false` in `[judge.jev]` if those must not leave the machine.

The credential variable must be named `MODELMUX_JEV_*` or `JEV_*`, so a copied
configuration cannot point the adapter at an unrelated cloud secret.

The injected Jev client controls TLS, proxy, and timeout behavior. Create it
with hardened settings and keep ownership explicit:

```python
import httpx

client = httpx.AsyncClient(
    trust_env=False,
    follow_redirects=False,
    timeout=httpx.Timeout(5.0),
)
judge = build_judge(config.judge, client=client)
# The caller owns the client and must close it when finished.
```

- The adapter rejects a client that inherits environment proxy or CA settings,
  and caps the judge response at 64 KiB. The Router's `deadline_ms` bounds the
  evaluation.
- **Prompt injection is a known limit.** An LLM judge can be influenced by task
  text, and the policy trusts its scores. Use a local judge for
  high-consequence or secret-bearing sessions.
- The core trusts the caller's reported availability, state, safety, and
  history facts. A service must authenticate the caller before treating them as
  operational input.
- Decisions carry scores, judge identity, and a configuration digest
  (provenance, not a signature), but never prompt text.
- To report request or task-state validation errors, use
  `modelmux.config.validation_problems(exc)`. Raw `ValidationError.errors()`
  and `.json()` include the input value, which may be prompt text.

See [SECURITY.md](SECURITY.md) for the reporting policy and
[docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) for the threat model and
remaining limits. Hardening details and compatibility notes (scoped Jev
credential names, `trust_env=False`, identifier and limit bounds, strict
booleans, judge identity checks, and the configuration snapshot) are in
[CHANGELOG.md](CHANGELOG.md).

## Versioned contracts

The boundary types are `RoutingRequest`, `RouteDecision`, `ApplicationResult`,
and `ProfileCatalog`. JSON schemas are generated from these Pydantic models
into [`contracts/v1/`](contracts/v1), and the test suite checks that they
match:

```sh
uv run python scripts/generate_contract_schemas.py
uv run pytest
```

Serialized examples live in [`contracts/v1/fixtures/`](contracts/v1/fixtures).

- **Requests** carry exactly one of `task_state` or `task_input` on a
  new-user-turn event. `task_input` lets a harness send raw bounded records
  and lets the core perform extraction; upstream omission counts mark the
  state incomplete when the caller sends only a window.
- **Profile catalogs** expose configured profile IDs, providers, models,
  effort, capabilities, rank, and known limits without credentials or judge
  settings.
- **Decisions** carry correlation IDs, the action and reason, a digest of the
  validated routing configuration (credential references excluded), the exact
  judge observation used (scores, observation kind, judge and model identity,
  question version, and reported usage, or null when no judge was called), and
  a `notify_on_applied` flag. They never contain prompt text or secrets.
- **Application results** carry the decision identity, a status of `applied`,
  `rejected`, `stale`, or `cancelled`, and the actual effective configuration
  when known.
- The generated schemas also express the cross-field rules (action and target,
  notification, elapsed time, application status) for non-Python consumers.

## Limits

| What | Limit |
| --- | --- |
| Configuration file | 1 MiB |
| Profiles in a configuration | 128 |
| Policy rules | 256 |
| `judge.deadline_ms` | 1–600,000 |
| Latest user message in a `TaskState` | 6,000 characters |
| Instructions | 2,000 characters |
| Recent history | 3,000 characters |
| Tool excerpts | 1,000 characters |
| Serialized `TaskState` | 128 KiB |
| One supplied message or tool record | 1,000,000 characters |
| `TaskInput` messages | 1,024 items |
| `TaskInput` instructions or tools | 256 items each |
| Identifiers | 256 characters, no control or bidi characters |
| Request and profile collections | 64 items |
| Output-token values | 1,000,000 |
| Jev response | 64 KiB |

Retained records and source labels also have fixed caps. The per-category
sums and the 128 KiB `TaskState` limit are runtime checks in the Python
contract; standard JSON Schema cannot express them.

## Development

After the [Quick start](#quick-start) install, run the configured checks:

```sh
uv run ruff format src tests
uv run ruff format --check src tests
uv run ruff check src tests
uv run mypy
uv run pytest
```

`uv run pytest` runs the focused offline tests; no API keys or network access
are required.

The optional service runtime dependencies can be installed with:

```sh
uv sync --locked --extra service
```

### Project docs

- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md): the roadmap
- [docs/PROGRESS.md](docs/PROGRESS.md): the current handoff
- [docs/OPENCODE_INTEGRATION_PLAN.md](docs/OPENCODE_INTEGRATION_PLAN.md): the
  OpenCode integration milestones
- [integrations/opencode/README.md](integrations/opencode/README.md): OpenCode
  plugin setup and limits
- [integrations/opencode/COMPATIBILITY.md](integrations/opencode/COMPATIBILITY.md):
  tested OpenCode behavior
- [docs/jev.md](docs/jev.md): the Jev adapter and its contract
- [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md): threat model and limits
- [CHANGELOG.md](CHANGELOG.md): changes and compatibility notes

## License

Apache 2.0. See [LICENSE](LICENSE).
