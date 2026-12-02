"""Tests for the loopback control service."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

from modelmux.config import load_config
from modelmux.judges import build_judge
from modelmux.router import (
    ApplicationResult,
    EffectiveConfiguration,
    EventKind,
    ProfileAvailability,
    Router,
    RoutingRequest,
)
from modelmux.service import create_app
from modelmux.state import MessageRecord, extract_task_state
from modelmux.types import QUESTION_VERSION, JudgeResult, ObservationKind, TaskProfile

EXAMPLE_CONFIG = Path(__file__).resolve().parents[1] / "examples" / "router.toml"
TOKEN = "test-token"


class _CountingJudge:
    judge_id = "static"

    def __init__(self, profile: TaskProfile | None = None) -> None:
        self.profile = profile or TaskProfile(
            reasoning_demand=0.2,
            routine=0.9,
            underspecified=0.1,
            high_consequence=0.0,
        )
        self.calls = 0

    async def evaluate(self, state: object) -> JudgeResult:
        self.calls += 1
        return JudgeResult(
            profile=self.profile,
            observation_kind=ObservationKind.HEURISTIC,
            judge_id=self.judge_id,
            question_version=QUESTION_VERSION,
        )


def _router(judge: object | None = None) -> Router:
    config = load_config(EXAMPLE_CONFIG)
    return Router(config, judge or build_judge(config.judge))


def _request(
    *,
    session_id: str = "sess-1",
    turn_id: str = "turn-1",
    revision: int = 1,
    available: tuple[str, ...] = ("cheap", "normal", "hard"),
    text: str = "rename the config key",
) -> RoutingRequest:
    return RoutingRequest(
        request_id="req-1",
        integration_instance_id="integration-1",
        session_id=session_id,
        user_turn_id=turn_id,
        session_revision=revision,
        event_kind=EventKind.NEW_USER_TURN,
        task_state=extract_task_state([MessageRecord(role="user", text=text)]),
        available_profiles=tuple(
            ProfileAvailability(
                profile_id=name, capabilities=frozenset({"text", "tools"})
            )
            for name in available
        ),
    )


def _app(judge: object | None = None, **kwargs: object):
    return create_app(
        _router(judge),
        token=TOKEN,
        allowed_hosts=frozenset({"testserver"}),
        **kwargs,
    )


def _headers() -> dict[str, str]:
    return {"authorization": f"Bearer {TOKEN}"}


def _post(client: TestClient, path: str, body: str, **kwargs: object):
    return client.post(
        path,
        content=body,
        headers={"content-type": "application/json", **_headers()},
        **kwargs,
    )


def test_health_is_unauthenticated() -> None:
    with TestClient(_app()) as client:
        response = client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_route_requires_bearer_token() -> None:
    with TestClient(_app()) as client:
        missing = client.post("/v1/route", content="{}")
        wrong = client.post(
            "/v1/route",
            content="{}",
            headers={"authorization": "Bearer wrong"},
        )

    assert missing.status_code == 401
    assert wrong.status_code == 401


def test_non_ascii_authorization_header_is_unauthorized() -> None:
    with TestClient(_app(), raise_server_exceptions=False) as client:
        response = client.post(
            "/v1/route",
            content="{}",
            headers={b"authorization": b"Bearer \xff"},
        )

    assert response.status_code == 401


def test_non_ascii_token_is_compared_as_bytes() -> None:
    app = create_app(
        _router(),
        token="tökén",
        allowed_hosts=frozenset({"testserver"}),
    )
    with TestClient(app) as client:
        response = client.post(
            "/v1/route",
            content=_request().model_dump_json(),
            headers={
                b"authorization": b"Bearer t\xc3\xb6k\xc3\xa9n",
                b"content-type": b"application/json",
            },
        )

    assert response.status_code == 200


def test_browser_origin_is_rejected() -> None:
    with TestClient(_app()) as client:
        response = client.post(
            "/v1/route",
            content="{}",
            headers={**_headers(), "origin": "https://example.test"},
        )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "origin_not_allowed"


def test_invalid_host_is_rejected() -> None:
    with TestClient(_app()) as client:
        response = client.post(
            "/v1/route",
            content="{}",
            headers={**_headers(), "host": "example.test"},
        )

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_host"


def test_route_returns_decision() -> None:
    with TestClient(_app()) as client:
        response = _post(client, "/v1/route", _request().model_dump_json())

    assert response.status_code == 200
    decision = response.json()
    assert decision["action"] == "switch"
    assert decision["target"]["profile_id"] == "cheap"
    assert decision["observation"]["judge_id"] == "static"


def test_route_accepts_task_input() -> None:
    payload = _request().model_dump(mode="json")
    payload.pop("task_state")
    payload["task_input"] = {
        "messages": [{"role": "user", "text": "rename the config key"}],
    }
    with TestClient(_app()) as client:
        response = _post(client, "/v1/route", json.dumps(payload))

    assert response.status_code == 200
    assert response.json()["target"]["profile_id"] == "cheap"


def test_profiles_require_bearer_token() -> None:
    with TestClient(_app()) as client:
        response = client.get("/v1/profiles")

    assert response.status_code == 401


def test_profiles_returns_safe_catalog() -> None:
    with TestClient(_app()) as client:
        response = client.get("/v1/profiles", headers=_headers())

    assert response.status_code == 200
    payload = response.json()
    assert [profile["profile_id"] for profile in payload["profiles"]] == [
        "cheap",
        "normal",
        "hard",
    ]
    assert payload["profiles"][0]["provider"] == "example-provider"
    assert "api_key" not in response.text
    assert "judge" not in response.text


def test_invalid_request_is_safe() -> None:
    body = '{"request_id":"req-1","session_id":"super-secret-value"}'
    with TestClient(_app()) as client:
        response = _post(client, "/v1/route", body)

    assert response.status_code == 422
    assert "super-secret-value" not in response.text
    assert response.json()["error"]["code"] == "invalid_request"


def test_oversized_request_is_rejected() -> None:
    with TestClient(_app(max_request_bytes=16)) as client:
        response = _post(client, "/v1/route", _request().model_dump_json())

    assert response.status_code == 413
    assert response.json()["error"]["code"] == "request_too_large"


def test_same_turn_is_deduplicated() -> None:
    judge = _CountingJudge()
    with TestClient(_app(judge)) as client:
        first = _post(client, "/v1/route", _request().model_dump_json())
        second = _post(client, "/v1/route", _request().model_dump_json())

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["decision_id"] == second.json()["decision_id"]
    assert judge.calls == 1


def test_stale_revision_is_rejected() -> None:
    with TestClient(_app()) as client:
        first = _post(client, "/v1/route", _request(revision=2).model_dump_json())
        stale = _post(client, "/v1/route", _request(revision=1).model_dump_json())

    assert first.status_code == 200
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "stale_revision"


def test_application_acknowledges_decision_and_is_idempotent() -> None:
    with TestClient(_app()) as client:
        decision = _post(client, "/v1/route", _request().model_dump_json()).json()
        result = ApplicationResult(
            decision_id=decision["decision_id"],
            session_id="sess-1",
            user_turn_id="turn-1",
            session_revision=1,
            status="applied",
            applied=EffectiveConfiguration.model_validate(decision["target"]),
        )
        first = _post(client, "/v1/applications", result.model_dump_json())
        second = _post(client, "/v1/applications", result.model_dump_json())

    assert first.status_code == 200
    assert first.json()["status"] == "applied"
    assert second.status_code == 200
    assert second.json()["duplicate"] is True


def test_application_for_unknown_decision_is_stale() -> None:
    with TestClient(_app()) as client:
        _post(client, "/v1/route", _request().model_dump_json())
        result = ApplicationResult(
            decision_id="not-the-decision",
            session_id="sess-1",
            user_turn_id="turn-1",
            session_revision=1,
            status="applied",
            applied=EffectiveConfiguration(
                profile_id="cheap",
                provider="example-provider",
                model="example-provider/cheap-placeholder-1",
            ),
        )
        response = _post(client, "/v1/applications", result.model_dump_json())

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "stale_decision"


def test_application_for_older_revision_is_out_of_order() -> None:
    with TestClient(_app()) as client:
        first = _post(
            client, "/v1/route", _request(revision=2).model_dump_json()
        ).json()
        result = ApplicationResult(
            decision_id=first["decision_id"],
            session_id="sess-1",
            user_turn_id="turn-1",
            session_revision=1,
            status="applied",
            applied=EffectiveConfiguration.model_validate(first["target"]),
        )
        response = _post(client, "/v1/applications", result.model_dump_json())

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "out_of_order"


def test_applied_result_for_stop_decision_is_rejected() -> None:
    with TestClient(_app()) as client:
        decision = _post(
            client,
            "/v1/route",
            _request(available=()).model_dump_json(),
        ).json()
        result = ApplicationResult(
            decision_id=decision["decision_id"],
            session_id="sess-1",
            user_turn_id="turn-1",
            session_revision=1,
            status="applied",
            applied=EffectiveConfiguration(
                profile_id="cheap",
                provider="example-provider",
                model="example-provider/cheap-placeholder-1",
            ),
        )
        response = _post(client, "/v1/applications", result.model_dump_json())

    assert decision["action"] == "stop"
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "decision_has_no_target"


@pytest.mark.asyncio
async def test_concurrency_limit_fails_fast() -> None:
    class _BlockingJudge(_CountingJudge):
        def __init__(self) -> None:
            super().__init__()
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def evaluate(self, state: object) -> JudgeResult:
            self.started.set()
            await self.release.wait()
            return await super().evaluate(state)

    judge = _BlockingJudge()
    app = _app(judge, max_concurrency=1)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = asyncio.create_task(
            client.post(
                "/v1/route",
                content=_request().model_dump_json(),
                headers={"content-type": "application/json", **_headers()},
            )
        )
        await judge.started.wait()
        second = await client.post(
            "/v1/route",
            content=_request(turn_id="turn-2").model_dump_json(),
            headers={"content-type": "application/json", **_headers()},
        )
        judge.release.set()
        first_response = await first

    assert first_response.status_code == 200
    assert second.status_code == 503
    assert second.json()["error"]["code"] == "service_saturated"
