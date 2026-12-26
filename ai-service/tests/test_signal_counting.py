"""Traffic-signal counts: boxes in view, the unique-vehicle estimate, and unchanged risk inputs."""
import math
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

import detector
from motion_tracker import MIN_HITS, MotionTracker


def car(x, y, size=40):
    return (x, y, x + size, y + size)


def test_fast_vehicle_without_overlap_is_one_vehicle():
    t = MotionTracker()
    ids = [t.update([car(0, 45 * i)])[0] for i in range(6)]  # moves more than its own length each time
    assert len(set(ids)) == 1
    assert t.unique_estimate == 1


def test_two_vehicles_side_by_side_stay_two():
    t = MotionTracker()
    for i in range(6):
        a, b = t.update([car(0, 30 * i), car(150, 30 * i)])
        assert a != b
    assert t.unique_estimate == 2


def test_short_gap_keeps_the_same_vehicle():
    t = MotionTracker()
    first = [t.update([car(0, 20 * i)])[0] for i in range(4)][-1]
    t.update([])
    assert t.update([car(0, 100)]) == [first]
    assert t.unique_estimate == 1


def test_a_box_seen_fewer_than_min_hits_is_not_counted_but_keeps_an_id():
    t = MotionTracker()
    for i in range(MIN_HITS - 1):
        assert t.update([car(0, 5 * i)]) == [1]
    assert t.unique_estimate == 0


def test_very_different_sizes_are_not_the_same_vehicle():
    t = MotionTracker()
    assert t.update([car(0, 0, 40)]) != t.update([car(0, 0, 200)])


def _clip(tmp_path, frames=30):
    path = tmp_path / "clip.avi"
    w = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (640, 480))
    if not w.isOpened():
        pytest.skip("no MJPG writer on this machine")
    for _ in range(frames):
        w.write(np.zeros((480, 640, 3), dtype=np.uint8))
    w.release()
    return str(path)


def _model(per_call, seen=None):
    state = {"frame": -1}

    def fake(frame, conf=None, imgsz=640, verbose=None, **_):
        # Two runs per frame: density (640) first, then the signal (1280).
        if seen is not None:
            seen.append((conf, imgsz))
        # The first density run and the signal run of a frame show the same picture.
        i = state["frame"] = state["frame"] + 1 if imgsz == 640 else state["frame"]
        boxes = [SimpleNamespace(cls=[2], conf=[c], xyxy=[list(b)]) for b, c in per_call(i) if c >= conf]
        return [SimpleNamespace(boxes=boxes)]
    return fake


def test_weak_boxes_count_for_the_signal_but_never_for_density_or_risk(tmp_path, monkeypatch):
    seen = []
    fake = _model(lambda i: [(car(10, 10 + 10 * i), 0.9), (car(300, 10 + 10 * i), 0.3), (car(500, 10), 0.1)], seen)
    monkeypatch.setattr(detector, "get_model", lambda: fake)
    r = detector.run_detection(_clip(tmp_path, 90), frame_interval=5, max_frames=18)

    # Density on every sampled frame; the larger signal run on every 3rd one.
    assert seen == [(0.40, 640), (0.25, 1280), (0.40, 640), (0.40, 640)] * 6
    assert [f.vehicle_count for f in r.frames] == [1] * 18
    assert r.summary["total_vehicle_detections"] == 18
    tc = r.traffic_counting
    assert [len(f["boxes"]) for f in tc["frames"]] == [2] * 6
    assert [f["t"] for f in tc["frames"]] == [0, 1.5, 3, 4.5, 6, 7.5]
    assert tc["model"] == "test-model"
    assert tc["mean_vehicles_in_view"] == 2 and tc["peak_vehicles_in_view"] == 2
    assert tc["unique_vehicles_estimate"] == 2  # not 12
    assert tc["analysed_seconds"] == 9.0
    assert tc["validated"] is False


def test_unique_estimate_is_withheld_when_vehicles_cannot_be_followed(tmp_path, monkeypatch):
    fake = _model(lambda i: [(car((i * 271) % 560, (i * 199) % 420, 30), 0.9)])  # jumps about
    monkeypatch.setattr(detector, "get_model", lambda: fake)
    tc = detector.run_detection(_clip(tmp_path, 90), frame_interval=5, max_frames=18).traffic_counting
    assert tc["followed_share"] < detector.MIN_FOLLOWED_SHARE
    assert tc["unique_vehicles_estimate"] is None
    assert tc["mean_vehicles_in_view"] == 1  # the count in view is still given


def test_no_vehicles_is_a_measured_zero(tmp_path, monkeypatch):
    monkeypatch.setattr(detector, "get_model", lambda: _model(lambda i: []))
    tc = detector.run_detection(_clip(tmp_path), frame_interval=5, max_frames=2).traffic_counting
    assert (tc["mean_vehicles_in_view"], tc["unique_vehicles_estimate"], tc["followed_share"]) == (0, 0, None)
    assert math.isclose(tc["analysed_seconds"], 1.0)


REAL_GET_SIGNAL_MODEL = detector.get_signal_model  # taken at import, before the conftest stand-in


def test_missing_or_broken_signal_weights_fall_back_to_the_main_model(tmp_path, monkeypatch):
    main = object()
    monkeypatch.setattr(detector, "get_model", lambda: main)
    monkeypatch.setattr(detector, "_signal_model", None)
    weights = tmp_path / "yolov8m.pt"
    monkeypatch.setattr(detector, "SIGNAL_WEIGHTS", weights)
    assert REAL_GET_SIGNAL_MODEL() == (main, "yolov8n.pt")

    weights.write_bytes(b"not weights")

    def broken(_):
        raise RuntimeError("bad file")
    monkeypatch.setattr(detector, "YOLO", broken)
    assert REAL_GET_SIGNAL_MODEL() == (main, "yolov8n.pt")

    signal = object()
    monkeypatch.setattr(detector, "YOLO", lambda _: signal)
    assert REAL_GET_SIGNAL_MODEL() == (signal, "yolov8m.pt")
