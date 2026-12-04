# Session engine provenance

The files in `core/` and `file_ops.py` were adapted from the local
`codex-session-patcher` project (declared MIT in its pyproject.toml), snapshot
2026-12-03. `bridge.py` integrates that core into agent-purge without FastAPI,
a sibling checkout, installers, or prompt templates. agent-purge's LICENSE
applies to the integration code. Local adaptations are covered by regression
tests in `test/sessions.test.mjs` and `test/session_engine_test.py`.
