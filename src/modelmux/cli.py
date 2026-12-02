"""Command-line entry points for validation and the local control service."""

from __future__ import annotations

import argparse
import ipaddress
import json
import logging
import os
import sys
from collections.abc import Sequence
from typing import Any

from modelmux.config import ConfigError, JudgeKind, RouterConfig, load_config

DEFAULT_TOKEN_ENV = "MODELMUX_SERVICE_TOKEN"


def main(argv: Sequence[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    if args.command == "validate":
        return _validate(args.config)
    return _serve(
        args.config,
        host=args.host,
        port=args.port,
        token_env=args.token_env,
    )


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="modelmux")
    subparsers = parser.add_subparsers(dest="command", required=True)

    validate = subparsers.add_parser("validate", help="validate a TOML configuration")
    validate.add_argument("--config", required=True)

    serve = subparsers.add_parser("serve", help="run the loopback control service")
    serve.add_argument("--config", required=True)
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--token-env", default=DEFAULT_TOKEN_ENV)
    return parser


def _validate(path: str) -> int:
    try:
        config = load_config(path)
    except ConfigError as exc:
        _print_json({"valid": False, "problems": list(exc.problems)}, stream=sys.stdout)
        return 1
    _print_json(
        {
            "valid": True,
            "version": config.version,
            "judge": config.judge.selection.value,
            "profiles": sorted(config.profiles),
            "policy_rules": [rule.id for rule in config.policy.rules],
        },
        stream=sys.stdout,
    )
    return 0


def _serve(path: str, *, host: str, port: int, token_env: str) -> int:
    if not _is_loopback(host):
        _print_json(
            {"error": "non_loopback_host", "message": "V1 binds loopback only"},
            stream=sys.stderr,
        )
        return 2
    if not 1 <= port <= 65535:
        _print_json(
            {"error": "invalid_port", "message": "port must be 1-65535"},
            stream=sys.stderr,
        )
        return 2
    token = os.environ.get(token_env, "")
    if not token:
        _print_json(
            {
                "error": "missing_token",
                "message": f"set {token_env} to a shared service token",
            },
            stream=sys.stderr,
        )
        return 2
    try:
        config = load_config(path)
    except ConfigError as exc:
        _print_json(
            {"error": "invalid_config", "problems": list(exc.problems)},
            stream=sys.stderr,
        )
        return 1
    try:
        return _run_server(config, host=host, port=port, token=token)
    except ImportError:
        _print_json(
            {
                "error": "missing_service_extra",
                "message": "install modelmux[service] to run the service",
            },
            stream=sys.stderr,
        )
        return 2


def _run_server(config: RouterConfig, *, host: str, port: int, token: str) -> int:
    import httpx
    import uvicorn
    from modelmux.judges import build_judge
    from modelmux.router import Router
    from modelmux.service import create_app

    client: httpx.AsyncClient | None = None
    if config.judge.selection is JudgeKind.JEV:
        client = httpx.AsyncClient(
            trust_env=False,
            follow_redirects=False,
            timeout=httpx.Timeout(5.0),
        )
    try:
        judge = build_judge(config.judge, client=client)
    except ValueError as exc:
        if client is not None:
            import asyncio

            asyncio.run(client.aclose())
        _print_json(
            {"error": "judge_unavailable", "message": str(exc)}, stream=sys.stderr
        )
        return 1

    app = create_app(
        Router(config, judge),
        token=token,
        on_shutdown=client.aclose if client is not None else None,
    )
    logging.basicConfig(
        stream=sys.stderr,
        level=logging.INFO,
        format="%(message)s",
    )
    uvicorn.run(
        app,
        host=host,
        port=port,
        log_level="warning",
        access_log=False,
    )
    return 0


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _print_json(payload: dict[str, Any], *, stream: Any) -> None:
    print(json.dumps(payload, separators=(",", ":")), file=stream)


if __name__ == "__main__":
    raise SystemExit(main())
