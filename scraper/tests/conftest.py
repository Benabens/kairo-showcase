"""Réglages communs des tests."""

import pytest


@pytest.fixture(autouse=True)
def _no_scan_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    """La mémoire du scan (scan_memory.py) écrirait dans ~/.cache : éteinte, sauf dans les
    tests qui la rallument (`monkeypatch.delenv("KAIRO_SCAN_MEMORY")`)."""
    monkeypatch.setenv("KAIRO_SCAN_MEMORY", "0")
