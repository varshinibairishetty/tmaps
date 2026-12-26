"""
ai-service/tests/test_api_endpoints.py

FastAPI endpoint integration tests using TestClient.
Verifies service metadata, production container healthcheck, and schema structure.
"""

import pytest
import sys
import os
from fastapi.testclient import TestClient

# Add parent directory to sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from main import app


@pytest.fixture(scope="module")
def client():
    # Use TestClient with lifespan disabled/mocked for fast unit testing
    with TestClient(app) as test_client:
        yield test_client


def test_root_endpoint(client):
    response = client.get("/")
    assert response.status_code == 200
    data = response.json()
    assert "service" in data
    assert "version" in data
    assert "routes" in data


def test_health_endpoint(client):
    response = client.get("/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] in ["ok", "healthy", "degraded"]
    assert "model_loaded" in data
    assert "checks" in data
    assert "filesystem" in data["checks"]
    assert "model" in data["checks"]


def test_health_checks_structure(client):
    response = client.get("/health")
    assert response.status_code == 200
    data = response.json()
    checks = data.get("checks", {})
    assert "model" in checks
    assert "name" in checks["model"]
    assert "sample_video_accessible" in checks["filesystem"]


def test_detect_rejects_path_outside_workspace(client):
    res = client.post("/detect", json={"video_path": "C:/Windows/System32/drivers/etc/hosts"})
    assert res.status_code == 403


# ── T3.3: path, extension and magic-byte hardening ───────────────────────
# Nothing below opens backend/.env. The 403 must happen before any read.
import re  # noqa: E402
from pathlib import Path  # noqa: E402

import main  # noqa: E402
from schemas import DetectResponse  # noqa: E402

AI_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = AI_DIR.parent
REAL_UPLOAD_DIR = AI_DIR / "uploads"
MP4_HEADER = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 16


def _fake_response(source: str) -> DetectResponse:
    return DetectResponse(
        source=source,
        total_frames_in_video=1,
        frames_processed=0,
        frame_interval=5,
        processing_time_sec=0.0,
        summary={},
        frames=[],
    )


@pytest.fixture
def detection_calls(monkeypatch):
    """Replace run_detection with a recorder; returns the list of video paths it was given."""
    calls = []

    def fake(video_path, *args, **kwargs):
        calls.append(video_path)
        return _fake_response(Path(video_path).name)

    monkeypatch.setattr(main, "run_detection", fake)
    return calls


def test_detect_rejects_backend_env_absolute_path(client, detection_calls):
    env_path = str(PROJECT_ROOT / "backend" / ".env")
    res = client.post("/detect", json={"video_path": env_path})
    assert res.status_code == 403
    assert env_path not in res.text
    assert detection_calls == []


def test_detect_rejects_backend_env_relative_traversal(client, detection_calls):
    res = client.post("/detect", json={"video_path": "../backend/.env"})
    assert res.status_code == 403
    assert detection_calls == []


def test_detect_rejects_traversal_outside_project(client, detection_calls):
    res = client.post("/detect", json={"video_path": "../../outside.mp4"})
    assert res.status_code == 403
    assert detection_calls == []


def _write_synthetic_clip(directory: Path, name: str = "synthetic_clip.mp4") -> Path:
    """Write a small synthetic clip with cv2.VideoWriter (mp4v). No real footage is used (C1, 2026-12-17)."""
    import cv2
    import numpy as np

    path = directory / name
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 10, (64, 48))
    if not writer.isOpened():
        writer.release()
        pytest.skip("OpenCV VideoWriter could not create an mp4v clip on this machine")
    for i in range(30):
        writer.write(np.full((48, 64, 3), (i * 5) % 255, dtype=np.uint8))
    writer.release()
    return path


def test_detect_synthetic_clip_passes_path_and_magic_checks(client, monkeypatch, tmp_path, detection_calls):
    # C1: the videos root is pointed at tmp_path, so the synthetic clip is the only file the request can resolve.
    monkeypatch.setattr(main, "LOCAL_VIDEOS_DIR", tmp_path)
    video = _write_synthetic_clip(tmp_path)
    res = client.post("/detect", json={"video_path": video.name})
    assert res.status_code == 200
    assert len(detection_calls) == 1
    assert Path(detection_calls[0]) == video.resolve()


def test_has_valid_magic_helper():
    assert main._has_valid_magic(b"RIFF\x00\x00\x00\x00AVI ", ".avi") is True
    assert main._has_valid_magic(b"RIFF....WAVE", ".avi") is False
    assert main._has_valid_magic(MP4_HEADER[:12], ".mp4") is True
    assert main._has_valid_magic(MP4_HEADER[:12], ".mov") is True
    assert main._has_valid_magic(MP4_HEADER[:12], ".avi") is False
    assert main._has_valid_magic(b"short", ".mp4") is False
    assert main._has_valid_magic(MP4_HEADER[:12], ".mkv") is False


# ── T3.2: indicators in the /detect response ─────────────────────────────
import hashlib  # noqa: E402
from types import SimpleNamespace  # noqa: E402

import cv2  # noqa: E402
import numpy as np  # noqa: E402

import detector  # noqa: E402

INDICATOR_KEYS = {
    "mean_vehicles_per_sampled_frame",
    "peak_vehicles_in_frame",
    "latest_vehicles_in_frame",
    "detection_sum_over_sampled_frames",
    "detection_sum_by_class",
    "class_mix",
    "density_pct",
    "density_band",
    "tracked_vehicle_estimate",
    "method",
}


def _sha_file(path: Path):
    if not path.exists():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _write_small_clip(folder: Path):
    """Synthetic 30-frame, 10 fps clip under an allowed root. Skips if OpenCV cannot write it."""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "indicator_clip.mp4"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 10, (64, 48))
    if not writer.isOpened():
        writer.release()
        pytest.skip("OpenCV VideoWriter could not open an mp4v writer on this machine")
    for i in range(30):
        writer.write(np.full((48, 64, 3), (i * 5) % 255, dtype=np.uint8))
    writer.release()
    return path


def test_detect_response_contains_indicators(client, monkeypatch, tmp_path):
    allowed_root = tmp_path / "allowed"
    clip = _write_small_clip(allowed_root)
    # Only the tmp folder is an allowed root for this test; the real uploads folder is untouched.
    monkeypatch.setattr(main, "UPLOAD_DIR", allowed_root)
    uploads_before = sorted(os.listdir(REAL_UPLOAD_DIR))
    detection_before = _sha_file(AI_DIR / "detection_output.json")

    def fake_model(frame, conf=None, verbose=None, **_):
        box = SimpleNamespace(cls=[2], conf=[0.9], xyxy=[[4, 4, 10, 14]])
        return [SimpleNamespace(boxes=[box])]

    monkeypatch.setattr(detector, "get_model", lambda: fake_model)

    res = client.post(
        "/detect",
        json={"video_path": str(clip), "frame_interval": 5, "max_frames": 3},
    )

    assert res.status_code == 200
    body = res.json()
    indicators = body["indicators"]
    assert indicators is not None
    assert INDICATOR_KEYS <= set(indicators)
    assert indicators["tracked_vehicle_estimate"]["validated"] is False
    assert indicators["detection_sum_over_sampled_frames"]["value"] == 3

    # Legacy fields are still present.
    assert body["summary"]["total_vehicle_detections"] == 3
    assert body["summary"]["by_class"] == {"car": 3}

    assert _sha_file(AI_DIR / "detection_output.json") == detection_before
    assert sorted(os.listdir(REAL_UPLOAD_DIR)) == uploads_before


# ── T3.7: /health timestamp is UTC ISO 8601 (Z); no absolute path in the body ──

def _all_strings(value):
    if isinstance(value, dict):
        for v in value.values():
            yield from _all_strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from _all_strings(v)
    elif isinstance(value, str):
        yield value


def test_health_timestamp_is_utc_iso8601_ending_in_z(client):
    from datetime import datetime  # noqa: E402

    ts = client.get("/health").json()["timestamp"]
    assert isinstance(ts, str)
    assert ts.endswith("Z")
    parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    assert parsed.tzinfo is not None
    assert parsed.utcoffset().total_seconds() == 0


def test_health_body_has_no_absolute_path(client):
    import json  # noqa: E402

    body = client.get("/health").json()
    text = json.dumps(body)
    assert ":\\" not in text
    assert ":/" not in text
    assert str(PROJECT_ROOT) not in text
    assert str(main.DEFAULT_VIDEO_PATH) not in text
    for value in _all_strings(body):
        assert str(PROJECT_ROOT) not in value
        assert not re.match(r"^[A-Za-z]:[\/]", value)


def test_health_filesystem_exposes_filename_only(client):
    fs_checks = client.get("/health").json()["checks"]["filesystem"]
    assert "sample_video_path" not in fs_checks
    name = fs_checks["sample_video_filename"]
    assert isinstance(name, str) and name
    assert "/" not in name and "\\" not in name
    assert name == Path(main.DEFAULT_VIDEO_PATH).name
    assert isinstance(fs_checks["sample_video_accessible"], bool)
    assert isinstance(fs_checks["detection_output_accessible"], bool)
