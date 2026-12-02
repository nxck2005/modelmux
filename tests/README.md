# Tests

Focused offline tests for the modelmux core. No API keys or network access are
required.

- `tests/test_config.py`: configuration loading and validation, including
  `examples/router.toml`.
- `tests/test_types.py`: task-profile and judge-result validation.
- `tests/test_state.py`: bounded, deterministic state extraction.
- `tests/test_judges.py`: static and rule-based judge behavior.
- `tests/test_policy.py`: ordered rule evaluation and thresholds.
- `tests/test_router.py`: eligibility, switching, judge failure, and the
  end-to-end offline scenario.
- `tests/test_contracts.py`: schema drift and fixture round-trips.
- `tests/test_jev.py`: offline Jev adapter behavior and safe failures.
- `tests/test_service.py`: loopback auth, limits, session deduplication, and
  application acknowledgments.
- `tests/test_cli.py`: structured validation output and safe serve refusals.
