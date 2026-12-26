"""
ai-service/tests/conftest.py

Registers the `slow` marker. Tests marked slow run the real YOLO model on a
local video and are skipped unless the -m expression mentions "slow",
e.g. `pytest tests/test_detector.py -q -m slow`.
"""

import pytest

import detector


@pytest.fixture(autouse=True)
def signal_uses_the_test_model(monkeypatch):
    """Tests replace detector.get_model; the signal must use the same stand-in, never the real YOLOv8m."""
    monkeypatch.setattr(detector, "get_signal_model", lambda: (detector.get_model(), "test-model"))


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "slow: runs the real YOLO model on a local video; run with -m slow",
    )


def pytest_collection_modifyitems(config, items):
    markexpr = config.option.markexpr or ""
    if "slow" in markexpr:
        return
    skip_slow = pytest.mark.skip(reason="slow test: run with -m slow")
    for item in items:
        if "slow" in item.keywords:
            item.add_marker(skip_slow)
