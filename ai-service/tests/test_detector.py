"""
ai-service/tests/test_detector.py

Detector robustness tests (T3.1). No network. The YOLO model is replaced by a
fake callable everywhere except the @pytest.mark.slow test, which runs the real
weights on the first clip in ../videos/ (run with -m slow; skipped when videos/ has
no .mp4). The 503/422 tests use a synthetic clip in tmp_path (C1, 2026-12-17). Nothing here passes
save_output=True, and detection_output.json is only read (checksum), never written.
"""

import hashlib
import os
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

# Add parent directory to sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import detector  # noqa: E402
import main  # noqa: E402
from detector import ModelUnavailableError, run_detection  # noqa: E402
from schemas import Indicators  # noqa: E402

AI_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = AI_DIR.parent
DETECTION_OUTPUT = AI_DIR / "detection_output.json"
REAL_UPLOAD_DIR = AI_DIR / "uploads"
ALLOWED_CLASSES = {"car", "motorcycle", "bus", "truck"}
_REAL_VIDEO_CAPTURE = cv2.VideoCapture


# ── helpers ───────────────────────────────────────────────────────────────
def _sha(path: Path):
    if not path.exists():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _write_clip(tmp_path: Path, n_frames: int = 30, fps: int = 10, size=(64, 48)) -> Path:
    """Write a small synthetic clip with cv2.VideoWriter (mp4v/.mp4, else MJPG/.avi)."""
    width, height = size
    for fourcc_name, ext in (("mp4v", ".mp4"), ("MJPG", ".avi")):
        path = tmp_path / f"synthetic_{fourcc_name}{ext}"
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*fourcc_name), fps, (width, height))
        if not writer.isOpened():
            writer.release()
            continue
        for i in range(n_frames):
            writer.write(np.full((height, width, 3), (i * 5) % 255, dtype=np.uint8))
        writer.release()
        probe = _REAL_VIDEO_CAPTURE(str(path))
        readable = probe.isOpened() and probe.read()[0]
        probe.release()
        if readable:
            return path
    pytest.skip("OpenCV VideoWriter could not produce a readable mp4v or MJPG clip on this machine")


class FakeBox:
    def __init__(self, cls_id, conf, xyxy):
        self.cls = [cls_id]
        self.conf = [conf]
        self.xyxy = [xyxy]


class FakeResult:
    def __init__(self, boxes):
        self.boxes = boxes


# COCO ids 0 (person), 9 (traffic light) must be filtered out; 2/3/5/7 kept.
ALL_CLASS_IDS = [0, 2, 3, 5, 7, 9]


def _all_class_boxes():
    return [
        FakeBox(cid, 0.9, [4 + 10 * i, 4, 4 + 10 * i + 6, 14])
        for i, cid in enumerate(ALL_CLASS_IDS)
    ]


def make_fake_model(boxes_factory=_all_class_boxes, raise_on_call=None):
    calls = []

    def fake(frame, conf=None, imgsz=640, verbose=None, **_):
        if imgsz != 640:  # the separate traffic-signal run; see test_signal_counting.py
            return [FakeResult([])]
        calls.append(frame)
        if raise_on_call is not None:
            raise raise_on_call
        return [FakeResult(boxes_factory())]

    fake.calls = calls
    return fake


class FakeCapture:
    """Minimal VideoCapture stand-in; records release() calls."""

    def __init__(self, fps=10.0, frame_count=30, first_read_ok=True):
        self._props = {
            cv2.CAP_PROP_FPS: fps,
            cv2.CAP_PROP_FRAME_COUNT: frame_count,
            cv2.CAP_PROP_FRAME_WIDTH: 64,
            cv2.CAP_PROP_FRAME_HEIGHT: 48,
        }
        self._first_read_ok = first_read_ok
        self.reads = 0
        self.released = 0

    def isOpened(self):
        return True

    def get(self, prop):
        return self._props.get(prop, 0.0)

    def grab(self):
        self.reads += 1
        return self.reads > 1 or self._first_read_ok

    def retrieve(self):
        return True, np.zeros((48, 64, 3), dtype=np.uint8)

    def release(self):
        self.released += 1


class RecordingCapture:
    """Delegates to the real cv2.VideoCapture and counts release() calls."""

    def __init__(self, *args, **kwargs):
        self._cap = _REAL_VIDEO_CAPTURE(*args, **kwargs)
        self.released = 0

    def __getattr__(self, name):
        return getattr(self._cap, name)

    def release(self):
        self.released += 1
        self._cap.release()


@pytest.fixture(scope="module")
def client():
    # Same pattern as test_api_endpoints.py: lifespan runs (model loads via cache).
    with TestClient(main.app) as test_client:
        yield test_client


# ── a) class filtering ────────────────────────────────────────────────────
def test_only_vehicle_classes_are_kept(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fake_model()
    monkeypatch.setattr(detector, "get_model", lambda: fake)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    assert resp.frames_processed == 3
    assert len(fake.calls) == 3
    for frame in resp.frames:
        assert frame.vehicle_count == 4
        assert {v.vehicle_class for v in frame.vehicles} == ALLOWED_CLASSES
    assert set(resp.summary["by_class"]) <= ALLOWED_CLASSES
    assert set(resp.summary["by_class"]) == ALLOWED_CLASSES


# ── b) sampling ───────────────────────────────────────────────────────────
def test_frame_interval_and_max_frames_are_honoured(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fake_model()
    monkeypatch.setattr(detector, "get_model", lambda: fake)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    assert resp.frames_processed == 3
    assert [f.frame_index for f in resp.frames] == [0, 5, 10]


def test_only_sampled_frames_are_converted(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    converted = []

    class CountingCapture(RecordingCapture):
        def retrieve(self):
            converted.append(1)
            return self._cap.retrieve()

    monkeypatch.setattr(detector.cv2, "VideoCapture", CountingCapture)
    monkeypatch.setattr(detector, "get_model", lambda: make_fake_model())

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    assert [f.frame_index for f in resp.frames] == [0, 5, 10]
    assert len(converted) == 3


# ── c) release on exception ───────────────────────────────────────────────
def test_capture_released_when_model_raises(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    created = []

    def factory(*args, **kwargs):
        cap = RecordingCapture(*args, **kwargs)
        created.append(cap)
        return cap

    monkeypatch.setattr(detector.cv2, "VideoCapture", factory)
    fake = make_fake_model(raise_on_call=RuntimeError("inference exploded"))
    monkeypatch.setattr(detector, "get_model", lambda: fake)

    with pytest.raises(RuntimeError, match="inference exploded"):
        run_detection(str(clip), frame_interval=5, max_frames=3)

    assert len(created) == 1
    assert created[0].released == 1


# ── d) ValueError cases with a fake capture ───────────────────────────────
def _run_with_fake_capture(monkeypatch, tmp_path, cap):
    dummy = tmp_path / "dummy.mp4"
    dummy.write_bytes(b"placeholder bytes, never opened by a real decoder")
    monkeypatch.setattr(detector.cv2, "VideoCapture", lambda *a, **k: cap)
    monkeypatch.setattr(detector, "get_model", lambda: make_fake_model())
    with pytest.raises(ValueError) as excinfo:
        run_detection(str(dummy), frame_interval=5, max_frames=3)
    message = str(excinfo.value)
    assert "dummy.mp4" in message
    assert str(tmp_path) not in message
    return cap


@pytest.mark.parametrize("bad_fps", [0.0, float("nan")])
def test_invalid_fps_raises_value_error_and_releases(tmp_path, monkeypatch, bad_fps):
    cap = FakeCapture(fps=bad_fps, frame_count=30)
    _run_with_fake_capture(monkeypatch, tmp_path, cap)
    assert cap.released == 1


def test_zero_frame_count_raises_value_error_and_releases(tmp_path, monkeypatch):
    cap = FakeCapture(fps=10.0, frame_count=0)
    _run_with_fake_capture(monkeypatch, tmp_path, cap)
    assert cap.released == 1


def test_unreadable_first_frame_raises_value_error_and_releases(tmp_path, monkeypatch):
    cap = FakeCapture(fps=10.0, frame_count=30, first_read_ok=False)
    _run_with_fake_capture(monkeypatch, tmp_path, cap)
    assert cap.released == 1


# ── e) ModelUnavailableError ──────────────────────────────────────────────
def test_get_model_raises_model_unavailable_and_does_not_cache(monkeypatch):
    monkeypatch.setattr(detector, "_model", None)

    def broken_yolo(*args, **kwargs):
        raise OSError("weights file is missing")

    monkeypatch.setattr(detector, "YOLO", broken_yolo)

    with pytest.raises(ModelUnavailableError):
        detector.get_model()
    assert detector._model is None


# ── f) HTTP 503 / 422 mapping ─────────────────────────────────────────────
def _synthetic_videos_root(monkeypatch, tmp_path):
    """Point the videos root at tmp_path and write a synthetic clip there (C1, 2026-12-17).
    No real footage is needed; run_detection is faked by each test."""
    monkeypatch.setattr(main, "LOCAL_VIDEOS_DIR", tmp_path)
    return _write_clip(tmp_path)


def test_detect_returns_503_when_model_unavailable(client, monkeypatch, tmp_path):
    clip = _synthetic_videos_root(monkeypatch, tmp_path)

    def unavailable(*args, **kwargs):
        raise ModelUnavailableError("YOLO model could not be loaded: test")

    monkeypatch.setattr(main, "run_detection", unavailable)
    res = client.post("/detect", json={"video_path": clip.name})
    assert res.status_code == 503


def test_default_run_does_not_write_detection_output(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fake_model()
    monkeypatch.setattr(detector, "get_model", lambda: fake)
    before = _sha(DETECTION_OUTPUT)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)  # default save_output

    assert resp.frames_processed == 3
    assert _sha(DETECTION_OUTPUT) == before


# ── i) real model (slow) ──────────────────────────────────────────────────
@pytest.mark.slow
def test_real_model_on_local_clip():
    # C1 (2026-12-17): uses the first .mp4 in videos/ if one exists; no specific clip is required.
    videos_dir = PROJECT_ROOT / "videos"
    clips = sorted(videos_dir.glob("*.mp4")) if videos_dir.exists() else []
    if not clips:
        pytest.skip("no real clip in videos/")
    video = clips[0]
    before = _sha(DETECTION_OUTPUT)

    resp = run_detection(str(video), frame_interval=5, max_frames=10)  # default save_output

    assert resp.frames_processed > 0
    for frame in resp.frames:
        for vehicle in frame.vehicles:
            assert vehicle.vehicle_class in ALLOWED_CLASSES
    assert set(resp.summary["by_class"]) <= ALLOWED_CLASSES
    assert _sha(DETECTION_OUTPUT) == before


# ── j) T3.2 indicator semantics (fixture B) ───────────────────────────────
# Positions p(k) = [4+10k, 4, 10+10k, 14]. COCO car=2, moto=3, bus=5, truck=7.
# Call 0: car p0, car p1. Call 1: car p0, car p1, bus p2, truck p3, moto p4.
# Call 2: moto p4. Per-frame counts [2, 5, 1]; 8 detections in total.
def _p(k):
    return [4 + 10 * k, 4, 10 + 10 * k, 14]


FIXTURE_B_CALLS = [
    [(2, _p(0)), (2, _p(1))],
    [(2, _p(0)), (2, _p(1)), (5, _p(2)), (7, _p(3)), (3, _p(4))],
    [(3, _p(4))],
]


def make_fixture_b_model():
    """Fake model that returns a different box list on each call (index clamped to the last)."""
    calls = []

    def fake(frame, conf=None, imgsz=640, verbose=None, **_):
        if imgsz != 640:  # the separate traffic-signal run; see test_signal_counting.py
            return [FakeResult([])]
        idx = min(len(calls), len(FIXTURE_B_CALLS) - 1)
        calls.append(frame)
        boxes = [FakeBox(cid, 0.9, list(box)) for cid, box in FIXTURE_B_CALLS[idx]]
        return [FakeResult(boxes)]

    fake.calls = calls
    return fake


def _all_keys(obj, out):
    if isinstance(obj, dict):
        for key, value in obj.items():
            out.append(str(key))
            _all_keys(value, out)
    elif isinstance(obj, list):
        for value in obj:
            _all_keys(value, out)
    return out


def test_fixture_b_indicators_and_legacy_summary(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fixture_b_model()
    monkeypatch.setattr(detector, "get_model", lambda: fake)
    before = _sha(DETECTION_OUTPUT)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    assert _sha(DETECTION_OUTPUT) == before  # save_output defaults to False
    assert resp.frames_processed == 3
    assert [f.vehicle_count for f in resp.frames] == [2, 5, 1]
    assert [f.density_pct for f in resp.frames] == [8.0, 20.0, 4.0]

    ind = resp.indicators
    assert ind is not None
    assert ind.mean_vehicles_per_sampled_frame.value == 2.67
    assert ind.peak_vehicles_in_frame.value == 5
    assert ind.latest_vehicles_in_frame.value == 1
    assert ind.detection_sum_over_sampled_frames.value == 8
    assert ind.detection_sum_by_class.value == {"car": 4, "motorcycle": 2, "bus": 1, "truck": 1}
    assert ind.class_mix.value == {"car": 0.5, "motorcycle": 0.25, "bus": 0.125, "truck": 0.125}

    assert ind.density_pct.value == 4.0
    assert ind.density_pct.basis == "latest_sampled_frame"
    assert ind.density_pct.saturation_capacity_k_sat == 25

    assert ind.density_band.value == resp.frames[-1].congestion_status
    assert ind.density_band.value == "Free Flow"
    assert ind.density_band.thresholds_pct == [40.0, 70.0, 85.0]
    assert ind.density_band.validated is False

    assert ind.tracked_vehicle_estimate.value == 5
    assert ind.tracked_vehicle_estimate.validated is False
    assert "not validated" in ind.tracked_vehicle_estimate.label

    assert ind.method.frame_interval == 5
    assert ind.method.frames_processed == 3
    assert ind.method.method_version == detector.INDICATOR_METHOD_VERSION
    assert ind.method.vehicle_classes_coco == {"2": "car", "3": "motorcycle", "5": "bus", "7": "truck"}

    for name in Indicators.model_fields:
        if name == "method":
            continue
        item = getattr(ind, name)
        assert item.method_version == detector.INDICATOR_METHOD_VERSION, name
        assert item.unit, name

    # Legacy fields are unchanged.
    summary = resp.summary
    assert summary["total_vehicle_detections"] == 8
    assert summary["avg_vehicles_per_frame"] == 2.67
    assert summary["peak_vehicles_in_frame"] == 5
    assert summary["corridor_density_pct"] == 4.0
    assert summary["by_class"] == {"car": 4, "motorcycle": 2, "bus": 1, "truck": 1}
    assert summary["total_unique_vehicles_tracked"] == 5


def test_indicators_contain_no_forbidden_keys(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fixture_b_model()
    monkeypatch.setattr(detector, "get_model", lambda: fake)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    keys = _all_keys(resp.indicators.model_dump(), [])
    assert keys  # the walk found keys
    forbidden = ("unique", "speed", "queue", "throughput", "crossing", "level_of_service", "traffic_subindex")
    for key in keys:
        for word in forbidden:
            assert word not in key.lower(), f"forbidden word {word!r} in indicator key {key!r}"


def test_class_mix_is_none_when_there_are_no_detections(tmp_path, monkeypatch):
    clip = _write_clip(tmp_path)
    fake = make_fake_model(boxes_factory=lambda: [])
    monkeypatch.setattr(detector, "get_model", lambda: fake)

    resp = run_detection(str(clip), frame_interval=5, max_frames=3)

    ind = resp.indicators
    assert ind.class_mix.value is None
    assert ind.detection_sum_over_sampled_frames.value == 0
    assert ind.detection_sum_by_class.value == {"car": 0, "motorcycle": 0, "bus": 0, "truck": 0}
    assert ind.density_pct.value == 0.0
