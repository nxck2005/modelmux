"""Loopback HTTP control service for routing and application acknowledgments.

The service is a thin, local boundary around the stateless ``Router``. It
authenticates the caller, bounds request size and concurrency, serializes work
per session, deduplicates a decision per turn, and rejects stale or
out-of-order application results. It does not store prompts or become a
durable session authority.

The service is optional: importing ``modelmux`` does not import Starlette or
uvicorn.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from modelmux.config import validation_problems
from modelmux.router import (
    ApplicationResult,
    ApplicationStatus,
    EventKind,
    RouteDecision,
    Router,
    RoutingRequest,
)

MAX_REQUEST_BYTES = 2 * 1024 * 1024
MAX_CONCURRENCY = 8
SESSION_TTL_SECONDS = 3600
MAX_SESSIONS = 256

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_logger = logging.getLogger("modelmux.service")


class _RequestTooLarge(Exception):
    pass


class _SessionsFull(Exception):
    pass


def _log(event: str, **fields: object) -> None:
    _logger.info(json.dumps({"event": event, **fields}, separators=(",", ":")))


def _error(status: int, code: str, **extra: object) -> JSONResponse:
    return JSONResponse({"error": {"code": code, **extra}}, status_code=status)


def _validation_error(exc: ValidationError) -> JSONResponse:
    return _error(422, "invalid_request", problems=validation_problems(exc))


@dataclass
class _Session:
    revision: int = 0
    last_decision: RouteDecision | None = None
    last_key: tuple[str, int, EventKind] | None = None
    last_application: ApplicationResult | None = None
    updated_at: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class _SessionStore:
    def __init__(
        self,
        *,
        ttl_seconds: int = SESSION_TTL_SECONDS,
        max_sessions: int = MAX_SESSIONS,
    ) -> None:
        if ttl_seconds < 1 or max_sessions < 1:
            raise ValueError("session limits must be positive")
        self._ttl = ttl_seconds
        self._max = max_sessions
        self._sessions: dict[str, _Session] = {}
        self._lock = asyncio.Lock()

    async def acquire(self, session_id: str) -> _Session:
        now = time.monotonic()
        async with self._lock:
            self._prune(now)
            session = self._sessions.get(session_id)
            if session is None:
                if len(self._sessions) >= self._max and not self._evict():
                    raise _SessionsFull
                session = _Session(updated_at=now)
                self._sessions[session_id] = session
            session.updated_at = now
            return session

    def _prune(self, now: float) -> None:
        expired = [
            session_id
            for session_id, session in self._sessions.items()
            if now - session.updated_at >= self._ttl and not session.lock.locked()
        ]
        for session_id in expired:
            del self._sessions[session_id]

    def _evict(self) -> bool:
        candidates = [
            (session.updated_at, session_id)
            for session_id, session in self._sessions.items()
            if not session.lock.locked()
        ]
        if not candidates:
            return False
        _, session_id = min(candidates)
        del self._sessions[session_id]
        return True


class _GuardMiddleware:
    """Host/Origin/auth checks plus request-size and concurrency limits."""

    def __init__(
        self,
        app: Callable[..., Awaitable[None]],
        *,
        token: str,
        allowed_hosts: frozenset[str],
        max_request_bytes: int,
        max_concurrency: int,
    ) -> None:
        self.app = app
        self._expected_authorization = f"Bearer {token}".encode()
        self._allowed_hosts = allowed_hosts
        self._max_request_bytes = max_request_bytes
        self._max_concurrency = max_concurrency
        self._active = 0
        self._lock = asyncio.Lock()

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        raw_headers = {
            key.decode("latin-1").lower(): value for key, value in scope["headers"]
        }
        headers = {key: value.decode("latin-1") for key, value in raw_headers.items()}
        if "origin" in headers:
            await _send_json(send, 403, {"error": {"code": "origin_not_allowed"}})
            return
        host = _hostname(headers.get("host"))
        if host not in self._allowed_hosts:
            await _send_json(send, 400, {"error": {"code": "invalid_host"}})
            return
        if scope["path"] != "/healthz":
            authorization = raw_headers.get("authorization", b"")
            if not secrets.compare_digest(authorization, self._expected_authorization):
                await _send_json(
                    send,
                    401,
                    {"error": {"code": "unauthorized"}},
                    extra_headers=[(b"www-authenticate", b"Bearer")],
                )
                return
        content_length = headers.get("content-length")
        if content_length is not None:
            try:
                declared = int(content_length)
            except ValueError:
                await _send_json(
                    send, 400, {"error": {"code": "invalid_content_length"}}
                )
                return
            if declared > self._max_request_bytes:
                await _send_json(send, 413, {"error": {"code": "request_too_large"}})
                return

        async with self._lock:
            if self._active >= self._max_concurrency:
                await _send_json(
                    send,
                    503,
                    {"error": {"code": "service_saturated"}},
                    extra_headers=[(b"retry-after", b"1")],
                )
                return
            self._active += 1

        response_started = False
        received = 0

        async def limited_send(message: Any) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        async def limited_receive() -> Any:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self._max_request_bytes:
                    raise _RequestTooLarge
            return message

        try:
            await self.app(scope, limited_receive, limited_send)
        except _RequestTooLarge:
            if not response_started:
                await _send_json(send, 413, {"error": {"code": "request_too_large"}})
            else:
                raise
        finally:
            async with self._lock:
                self._active -= 1


async def _send_json(
    send: Any,
    status: int,
    payload: object,
    *,
    extra_headers: list[tuple[bytes, bytes]] | None = None,
) -> None:
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"cache-control", b"no-store"),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


def _hostname(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return urlsplit(f"//{value}").hostname
    except ValueError:
        return None


def create_app(
    router: Router,
    *,
    token: str,
    allowed_hosts: frozenset[str] | None = None,
    max_request_bytes: int = MAX_REQUEST_BYTES,
    max_concurrency: int = MAX_CONCURRENCY,
    session_ttl_seconds: int = SESSION_TTL_SECONDS,
    max_sessions: int = MAX_SESSIONS,
    on_shutdown: Callable[[], Awaitable[None]] | None = None,
) -> Starlette:
    """Build the local control service around an already-constructed router."""
    if not token:
        raise ValueError("a service token is required")
    if max_request_bytes < 1 or max_concurrency < 1:
        raise ValueError("service limits must be positive")
    sessions = _SessionStore(ttl_seconds=session_ttl_seconds, max_sessions=max_sessions)

    async def route(request: Request) -> Response:
        try:
            payload = await request.body()
            routing_request = RoutingRequest.model_validate_json(payload)
        except ValidationError as exc:
            return _validation_error(exc)
        try:
            session = await sessions.acquire(routing_request.session_id)
        except _SessionsFull:
            return _error(503, "session_store_full")
        async with session.lock:
            if routing_request.session_revision < session.revision:
                return _error(409, "stale_revision")
            key = (
                routing_request.user_turn_id,
                routing_request.session_revision,
                routing_request.event_kind,
            )
            if session.last_decision is not None and session.last_key == key:
                return JSONResponse(session.last_decision.model_dump(mode="json"))
            decision = await router.route(routing_request)
            session.last_decision = decision
            session.last_key = key
            session.revision = max(session.revision, routing_request.session_revision)
            session.updated_at = time.monotonic()
            _log_decision(decision)
            return JSONResponse(decision.model_dump(mode="json"))

    async def application(request: Request) -> Response:
        try:
            payload = await request.body()
            result = ApplicationResult.model_validate_json(payload)
        except ValidationError as exc:
            return _validation_error(exc)
        try:
            session = await sessions.acquire(result.session_id)
        except _SessionsFull:
            return _error(503, "session_store_full")
        async with session.lock:
            decision = session.last_decision
            if decision is None or result.decision_id != decision.decision_id:
                return _error(409, "stale_decision")
            if result.session_revision != decision.session_revision:
                return _error(409, "out_of_order")
            if result.user_turn_id != decision.user_turn_id:
                return _error(409, "out_of_order")
            if result.status is ApplicationStatus.APPLIED and decision.target is None:
                return _error(409, "decision_has_no_target")
            if session.last_application == result:
                return JSONResponse(
                    {
                        "decision_id": result.decision_id,
                        "status": result.status.value,
                        "duplicate": True,
                    }
                )
            session.last_application = result
            session.updated_at = time.monotonic()
            _log_application(result)
            return JSONResponse(
                {"decision_id": result.decision_id, "status": result.status.value}
            )

    async def profiles(request: Request) -> Response:
        return JSONResponse(router.profile_catalog().model_dump(mode="json"))

    async def healthz(request: Request) -> Response:
        return JSONResponse({"status": "ok"})

    @asynccontextmanager
    async def lifespan(app: Starlette) -> Any:
        yield
        if on_shutdown is not None:
            await on_shutdown()

    app = Starlette(
        routes=[
            Route("/v1/route", route, methods=["POST"]),
            Route("/v1/applications", application, methods=["POST"]),
            Route("/v1/profiles", profiles, methods=["GET"]),
            Route("/healthz", healthz, methods=["GET"]),
        ],
        lifespan=lifespan,
    )
    app.add_middleware(
        _GuardMiddleware,
        token=token,
        allowed_hosts=allowed_hosts or _LOOPBACK_HOSTS,
        max_request_bytes=max_request_bytes,
        max_concurrency=max_concurrency,
    )

    async def unhandled(request: Request, exc: Exception) -> Response:
        _logger.error("service_error type=%s", type(exc).__name__)
        return _error(500, "internal_error")

    app.add_exception_handler(Exception, unhandled)
    return app


def _log_decision(decision: RouteDecision) -> None:
    target = decision.target
    observation = decision.observation
    _log(
        "route_decided",
        decision_id=decision.decision_id,
        request_id=decision.request_id,
        session_id=decision.session_id,
        user_turn_id=decision.user_turn_id,
        session_revision=decision.session_revision,
        action=decision.action.value,
        reason_code=decision.reason_code.value,
        matched_rule_id=decision.matched_rule_id,
        profile_id=target.profile_id if target is not None else None,
        model=target.model if target is not None else None,
        observation_kind=(
            observation.observation_kind.value if observation is not None else None
        ),
        judge_id=observation.judge_id if observation is not None else None,
        scores=(observation.profile.model_dump() if observation is not None else None),
        elapsed_ms=decision.elapsed_ms,
    )


def _log_application(result: ApplicationResult) -> None:
    _log(
        "decision_result",
        decision_id=result.decision_id,
        session_id=result.session_id,
        user_turn_id=result.user_turn_id,
        session_revision=result.session_revision,
        status=result.status.value,
        failure_code=result.failure_code,
        applied_profile_id=(
            result.applied.profile_id if result.applied is not None else None
        ),
        applied_model=result.applied.model if result.applied is not None else None,
    )
