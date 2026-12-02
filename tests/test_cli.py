"""Tests for the command-line entry points."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelmux.cli import main

EXAMPLE_CONFIG = Path(__file__).resolve().parents[1] / "examples" / "router.toml"


def test_validate_prints_structured_success(capsys: pytest.CaptureFixture[str]) -> None:
    exit_code = main(["validate", "--config", str(EXAMPLE_CONFIG)])

    output = json.loads(capsys.readouterr().out)
    assert exit_code == 0
    assert output["valid"] is True
    assert output["profiles"] == ["cheap", "hard", "normal"]
    assert output["judge"] == "static"


def test_validate_reports_config_errors_safely(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    config = tmp_path / "router.toml"
    config.write_text("version = 1\nrouter = { default = 'secret-value' }\n")

    exit_code = main(["validate", "--config", str(config)])

    output = json.loads(capsys.readouterr().out)
    assert exit_code == 1
    assert output["valid"] is False
    assert "secret-value" not in json.dumps(output)


def test_serve_rejects_missing_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MODELMUX_SERVICE_TOKEN", raising=False)

    exit_code = main(["serve", "--config", str(EXAMPLE_CONFIG)])

    assert exit_code == 2


@pytest.mark.parametrize("host", ["0.0.0.0", "127.0.0.2"])
def test_serve_rejects_unsupported_host(
    monkeypatch: pytest.MonkeyPatch, host: str
) -> None:
    monkeypatch.setenv("MODELMUX_SERVICE_TOKEN", "test-token")

    exit_code = main(["serve", "--config", str(EXAMPLE_CONFIG), "--host", host])

    assert exit_code == 2
