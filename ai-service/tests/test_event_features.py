"""
M1 — tests for events/ (video segment feature extraction).

No dataset, no labels, no project videos. Tiny clips are generated with OpenCV in tmp_path.
The per-frame detector is a stub, so YOLO is never loaded here.
"""

import csv
import json
import math
from pathlib import Path

import cv2
import numpy as np
import pytest

import config as service_config
from events import config as ev_config
from events import extract as ex
from events.config import FEATURE_COLUMNS, MIN_FRAMES_PER_SEGMENT, SEGMENT_SECONDS
from events.features import compute_segment_features


# ── helpers ──────────────────────────────────────────────────────────────────
def det(class_id, bbox, conf=0.9, tid=None, centroid=None):
    return {"class_id": class_id, "bbox": bbox, "confidence": conf, "track_id": tid, "centroid": centroid}


def box_at(x, y, w=20, h=20):
    return (x, y, x + w, y + h)


def make_clip(path: Path, fps=10, n_frames=60, size=(64, 48), fourcc="mp4v") -> Path:
    width, height = size
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*fourcc), fps, size)
    assert writer.isOpened(), "OpenCV VideoWriter could not open (test environment)"
    for i in range(n_frames):
        frame = np.zeros((height, width, 3), np.uint8)
        x = (i * 2) % (width - 10)
        frame[10:20, x:x + 10] = 255
        writer.write(frame)
    writer.release()
    return path


class CountingStub:
    """Returns k detections for the k-th call (0-based), so the call index identifies the sample."""

    def __init__(self):
        self.calls = 0

    def __call__(self, frame):
        n = self.calls
        self.calls += 1
        return [{"class_id": 2, "bbox": (i * 10, 0, i * 10 + 20, 20), "confidence": 0.9} for i in range(n)]


def write_segments_csv(path: Path, rows, fieldnames=("source_video_id", "video_path", "start_s", "end_s", "label")):
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(fieldnames))
        writer.writeheader()
        for row in rows:
            writer.writerow(row)
    return path


# ── config and column contract ───────────────────────────────────────────────
def test_feature_columns_exact_order_and_length():
    assert FEATURE_COLUMNS == [
        "n_sampled_frames", "has_detections", "frames_with_detections_ratio",
        "count_mean", "count_std", "count_min", "count_max",
        "count_first_to_last_change", "count_max_frame_change",
        "share_car", "share_motorcycle", "share_bus", "share_truck",
        "mean_confidence",
        "box_overlap_iou_mean", "box_overlap_iou_max",
        "pixel_motion_mean", "pixel_motion_max", "pixel_motion_max_drop",
        "track_count", "track_continuity_mean",
    ]
    assert len(FEATURE_COLUMNS) == 21
    assert len(set(FEATURE_COLUMNS)) == len(FEATURE_COLUMNS)


def test_feature_names_avoid_forbidden_wording():
    forbidden = ("speed", "collision", "near_miss", "near-miss", "unique")
    for column in FEATURE_COLUMNS + ev_config.META_COLUMNS:
        lowered = column.lower()
        for word in forbidden:
            assert word not in lowered, f"{column!r} contains {word!r}"


def test_vehicle_classes_match_service_config():
    assert set(ev_config.VEHICLE_CLASS_IDS) == {2, 3, 5, 7}
    assert set(ev_config.VEHICLE_CLASS_IDS) == set(service_config.VEHICLE_CLASS_IDS)
    assert ev_config.VEHICLE_CLASS_NAMES == service_config.VEHICLE_CLASS_NAMES


def test_segment_settings_are_provisional_defaults():
    assert SEGMENT_SECONDS == 3.0
    assert ev_config.FEATURE_SCHEMA_VERSION == "rs-event-features-v1"
    assert ev_config.SAMPLE_FPS > 0
    assert MIN_FRAMES_PER_SEGMENT >= 1


# ── pure feature functions (synthetic detection lists) ───────────────────────
def test_counts_over_time_mean_std_min_max_changes():
    frames = [
        (0.0, [det(2, box_at(0, 0))]),
        (0.5, [det(2, box_at(0, 0)), det(3, box_at(50, 0)), det(5, box_at(80, 0))]),
        (1.0, [det(7, box_at(0, 0)), det(2, box_at(50, 0))]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert list(f.keys()) == FEATURE_COLUMNS
    assert f["n_sampled_frames"] == 3
    assert f["count_mean"] == pytest.approx(2.0)
    assert f["count_std"] == pytest.approx(math.sqrt(2 / 3))
    assert f["count_min"] == 1
    assert f["count_max"] == 3
    assert f["count_first_to_last_change"] == 1
    assert f["count_max_frame_change"] == 2
    assert f["has_detections"] == 1
    assert f["frames_with_detections_ratio"] == pytest.approx(1.0)


def test_class_shares_and_mean_confidence():
    frames = [
        (0.0, [det(2, box_at(0, 0), conf=0.5), det(2, box_at(40, 0), conf=0.7), det(7, box_at(80, 0), conf=0.9)]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["share_car"] == pytest.approx(2 / 3)
    assert f["share_truck"] == pytest.approx(1 / 3)
    assert f["share_motorcycle"] == 0
    assert f["share_bus"] == 0
    assert f["mean_confidence"] == pytest.approx(0.7)


def test_non_vehicle_classes_are_ignored():
    frames = [(0.0, [det(0, box_at(0, 0)), det(2, box_at(40, 0))])]  # class 0 = person in COCO
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["count_mean"] == pytest.approx(1.0)
    assert f["share_car"] == pytest.approx(1.0)


def test_box_overlap_iou_values():
    identical = [(0.0, [det(2, (0, 0, 10, 10)), det(2, (0, 0, 10, 10))])]
    f = compute_segment_features(identical, frame_diag=100.0)
    assert f["box_overlap_iou_mean"] == pytest.approx(1.0)
    assert f["box_overlap_iou_max"] == pytest.approx(1.0)

    # (0,0,10,10) and (5,0,15,10): intersection 50, union 150 -> IoU 1/3
    partial = [(0.0, [det(2, (0, 0, 10, 10)), det(3, (5, 0, 15, 10)), det(5, (100, 100, 110, 110))])]
    f = compute_segment_features(partial, frame_diag=100.0)
    assert f["box_overlap_iou_max"] == pytest.approx(1 / 3)
    assert f["box_overlap_iou_mean"] == pytest.approx((1 / 3 + 0.0 + 0.0) / 3)


def test_box_overlap_undefined_with_one_detection_per_frame():
    frames = [(0.0, [det(2, box_at(0, 0))]), (0.5, [det(2, box_at(5, 0))])]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["box_overlap_iou_mean"] is None
    assert f["box_overlap_iou_max"] is None


def test_pixel_motion_is_normalised_by_diagonal_and_time():
    # track 1: (0,0) -> (30,40) in 1 s = 50 px; diag 100 -> 0.5 per second
    # then (30,40) -> (30,40) in 1 s = 0 px -> 0.0 per second
    frames = [
        (0.0, [det(2, box_at(0, 0), tid=1, centroid=(0, 0))]),
        (1.0, [det(2, box_at(0, 0), tid=1, centroid=(30, 40))]),
        (2.0, [det(2, box_at(0, 0), tid=1, centroid=(30, 40))]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["pixel_motion_mean"] == pytest.approx(0.25)
    assert f["pixel_motion_max"] == pytest.approx(0.5)
    assert f["pixel_motion_max_drop"] == pytest.approx(0.5)  # 0.5 -> 0.0


def test_pixel_motion_uses_time_gap():
    # same 50 px displacement over 0.5 s -> 1.0 per second
    frames = [
        (0.0, [det(2, box_at(0, 0), tid=1, centroid=(0, 0))]),
        (0.5, [det(2, box_at(0, 0), tid=1, centroid=(30, 40))]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["pixel_motion_max"] == pytest.approx(1.0)


def test_pixel_motion_skips_untracked_and_never_crosses_tracks():
    frames = [
        (0.0, [det(2, box_at(0, 0), tid=None, centroid=(0, 0)), det(2, box_at(0, 0), tid=0, centroid=(0, 0))]),
        (1.0, [det(2, box_at(0, 0), tid=None, centroid=(90, 90)), det(2, box_at(0, 0), tid=0, centroid=(90, 90))]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["pixel_motion_mean"] is None
    assert f["pixel_motion_max"] is None
    assert f["track_count"] == 0


def test_pixel_motion_undefined_with_single_observation_per_track():
    frames = [(0.0, [det(2, box_at(0, 0), tid=1, centroid=(10, 10))])]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["pixel_motion_mean"] is None
    assert f["pixel_motion_max"] is None
    assert f["pixel_motion_max_drop"] is None
    assert f["track_count"] == 1
    assert f["track_continuity_mean"] == pytest.approx(1.0)


def test_track_continuity_counts_gaps():
    # track 1 seen at sampled positions 0, 1, 3 -> 3 of span 4 -> 0.75
    frames = [
        (0.0, [det(2, box_at(0, 0), tid=1, centroid=(0, 0))]),
        (0.5, [det(2, box_at(0, 0), tid=1, centroid=(1, 0))]),
        (1.0, []),
        (1.5, [det(2, box_at(0, 0), tid=1, centroid=(3, 0))]),
    ]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["track_count"] == 1
    assert f["track_continuity_mean"] == pytest.approx(0.75)


def test_zero_detection_segment_has_defined_counts_and_null_ratios():
    frames = [(0.0, []), (0.5, []), (1.0, [])]
    f = compute_segment_features(frames, frame_diag=100.0)
    assert f["has_detections"] == 0
    assert f["n_sampled_frames"] == 3
    assert f["frames_with_detections_ratio"] == 0.0
    assert f["count_mean"] == 0.0
    assert f["count_min"] == 0 and f["count_max"] == 0
    assert f["count_max_frame_change"] == 0
    assert f["track_count"] == 0
    # undefined ratios are None, never 0
    for key in ("share_car", "share_motorcycle", "share_bus", "share_truck", "mean_confidence",
                "box_overlap_iou_mean", "box_overlap_iou_max", "pixel_motion_mean",
                "pixel_motion_max", "pixel_motion_max_drop", "track_continuity_mean"):
        assert f[key] is None, key


def test_feature_computation_is_deterministic():
    frames = [
        (0.0, [det(2, box_at(0, 0), tid=1, centroid=(0, 0)), det(3, box_at(30, 0), tid=2, centroid=(30, 0))]),
        (0.5, [det(2, box_at(5, 0), tid=1, centroid=(4, 3))]),
    ]
    first = compute_segment_features(frames, frame_diag=120.0)
    second = compute_segment_features(list(frames), frame_diag=120.0)
    assert first == second


def test_frame_diag_must_be_positive():
    with pytest.raises(ValueError):
        compute_segment_features([(0.0, [])], frame_diag=0.0)
    with pytest.raises(ValueError):
        compute_segment_features([(0.0, [])], frame_diag=float("nan"))


def test_feature_row_matches_columns_length_and_rounding():
    f = compute_segment_features([(0.0, [det(2, box_at(0, 0))])], frame_diag=100.0)
    rendered = ex._cell(f["count_mean"])
    assert rendered == "1.0"
    row = [ex._cell(f[c]) for c in FEATURE_COLUMNS]
    assert len(row) == len(FEATURE_COLUMNS)
    assert row[FEATURE_COLUMNS.index("pixel_motion_mean")] == ""  # None -> empty cell


# ── magic bytes and file validation ──────────────────────────────────────────
def test_magic_helper_matches_service_rules():
    assert ex.has_valid_magic(b"\x00\x00\x00\x18ftypisom", ".mp4") is True
    assert ex.has_valid_magic(b"\x00\x00\x00\x18ftypisom", ".mov") is True
    assert ex.has_valid_magic(b"\x00\x00\x00\x18ftypisom", ".avi") is False
    assert ex.has_valid_magic(b"RIFF\x00\x00\x00\x00AVI ", ".avi") is True
    assert ex.has_valid_magic(b"short", ".mp4") is False


def test_valid_mp4_clip_passes_validation(tmp_path):
    clip = make_clip(tmp_path / "clip.mp4")
    reason, resolved, sha = ex.validate_video_file(clip, [tmp_path.resolve()])
    assert reason is None
    assert resolved == clip.resolve()
    assert len(sha) == 64


def test_wrong_extension_is_unable_to_assess(tmp_path):
    clip = make_clip(tmp_path / "clip.mp4")
    wrong = tmp_path / "clip.mkv"
    wrong.write_bytes(clip.read_bytes())
    stub = CountingStub()
    result = ex.extract_video_segments(wrong, detect_frame=stub, allowed_roots=[tmp_path])
    assert len(result.rows) == 1
    row = result.rows[0]
    assert row["status"] == "unable_to_assess"
    assert "unsupported extension" in row["reason"]
    assert all(row[c] is None for c in FEATURE_COLUMNS)
    assert stub.calls == 0


def test_corrupted_file_with_wrong_content_is_unable_to_assess(tmp_path):
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"this is not a video file at all, just text")
    stub = CountingStub()
    result = ex.extract_video_segments(bad, detect_frame=stub, allowed_roots=[tmp_path])
    row = result.rows[0]
    assert row["status"] == "unable_to_assess"
    assert "magic" in row["reason"]
    assert all(row[c] is None for c in FEATURE_COLUMNS)
    assert stub.calls == 0


def test_corrupted_file_with_valid_header_is_unable_to_assess(tmp_path):
    bad = tmp_path / "header_only.mp4"
    bad.write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 16 + b"junk junk junk" * 20)
    stub = CountingStub()
    result = ex.extract_video_segments(bad, detect_frame=stub, allowed_roots=[tmp_path])
    row = result.rows[0]
    assert row["status"] == "unable_to_assess"
    assert row["reason"] == "OpenCV could not open the file (corrupt or unsupported)"
    assert all(row[c] is None for c in FEATURE_COLUMNS)
    assert stub.calls == 0


def test_video_outside_allowed_roots_is_unable_to_assess(tmp_path):
    clip = make_clip(tmp_path / "clip.mp4")
    other_root = tmp_path / "elsewhere"
    other_root.mkdir()
    result = ex.extract_video_segments(clip, detect_frame=CountingStub(), allowed_roots=[other_root])
    assert result.rows[0]["status"] == "unable_to_assess"
    assert "allowed roots" in result.rows[0]["reason"]


# ── clips: segments, boundaries, zero detections, determinism ────────────────
def test_video_mode_windows_and_zero_detection_segments(tmp_path):
    clip = make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)  # 6.0 s
    result = ex.extract_video_segments(
        clip, segment_seconds=3.0, sample_fps=2.0, detect_frame=lambda frame: [], allowed_roots=[tmp_path]
    )
    assert len(result.rows) == 2
    for row in result.rows:
        assert row["status"] == "ok"
        assert row["has_detections"] == 0
        assert row["n_sampled_frames"] == 6
        assert row["count_mean"] == 0.0
        assert row["share_car"] is None
        assert row["label"] == ""  # video mode never generates labels
    assert (result.rows[0]["start_s"], result.rows[0]["end_s"]) == (0.0, 3.0)
    assert (result.rows[1]["start_s"], result.rows[1]["end_s"]) == (3.0, 6.0)


def test_segment_boundaries_are_half_open(tmp_path):
    clip = make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)  # samples at t = 0, 0.5, ..., 5.5
    csv_path = write_segments_csv(tmp_path / "segs.csv", [
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "0.0", "end_s": "3.0", "label": "x"},
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "1.5", "end_s": "4.0", "label": "y"},
    ])
    stub = CountingStub()  # call k <-> sample at t = k * 0.5 s
    result = ex.extract_from_segments_csv(csv_path, sample_fps=2.0, detect_frame=stub, allowed_roots=[tmp_path])
    first, second = result.rows
    # [0, 3.0): t = 0 ... 2.5 -> calls 0..5 -> counts 0..5 (t = 3.0 is excluded)
    assert first["status"] == "ok"
    assert first["n_sampled_frames"] == 6
    assert first["count_min"] == 0 and first["count_max"] == 5
    # [1.5, 4.0): t = 1.5 ... 3.5 -> calls 3..7 -> counts 3..7
    assert second["status"] == "ok"
    assert second["n_sampled_frames"] == 5
    assert second["count_min"] == 3 and second["count_max"] == 7


def test_segment_with_too_few_sampled_frames_is_unable_to_assess(tmp_path):
    make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)
    csv_path = write_segments_csv(tmp_path / "segs.csv", [
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "2.5", "end_s": "3.5", "label": ""},
    ])
    result = ex.extract_from_segments_csv(csv_path, detect_frame=lambda f: [], allowed_roots=[tmp_path])
    row = result.rows[0]
    assert row["status"] == "unable_to_assess"
    assert "sampled frames" in row["reason"]
    assert all(row[c] is None for c in FEATURE_COLUMNS)


def test_segment_labels_are_copied_unchanged(tmp_path):
    make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)
    csv_path = write_segments_csv(tmp_path / "segs.csv", [
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "0", "end_s": "3", "label": "Accident "},
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "3", "end_s": "6", "label": "normal"},
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "5", "end_s": "2", "label": "unknown"},
    ])
    result = ex.extract_from_segments_csv(csv_path, detect_frame=lambda f: [], allowed_roots=[tmp_path])
    assert [r["label"] for r in result.rows] == ["Accident ", "normal", "unknown"]
    assert result.rows[2]["status"] == "unable_to_assess"
    assert result.rows[2]["reason"] == "require 0 <= start_s < end_s"


def test_missing_required_csv_column_is_rejected(tmp_path):
    csv_path = write_segments_csv(tmp_path / "segs.csv", [], fieldnames=("source_video_id", "start_s", "end_s"))
    with pytest.raises(ex.SegmentsFormatError):
        ex.extract_from_segments_csv(csv_path, detect_frame=lambda f: [], allowed_roots=[tmp_path])


def test_identical_input_gives_identical_features_csv(tmp_path):
    make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)
    csv_path = write_segments_csv(tmp_path / "segs.csv", [
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "0", "end_s": "3", "label": "normal"},
        {"source_video_id": "a", "video_path": "clip.mp4", "start_s": "3", "end_s": "6", "label": "accident"},
    ])
    outputs = []
    for name in ("first.csv", "second.csv"):
        result = ex.extract_from_segments_csv(csv_path, detect_frame=CountingStub(), allowed_roots=[tmp_path])
        out = tmp_path / name
        ex.write_features_csv(result.rows, out)
        outputs.append(out.read_bytes())
    assert outputs[0] == outputs[1]


def test_features_csv_header_and_one_row_per_segment(tmp_path):
    make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)
    result = ex.extract_video_segments(tmp_path / "clip.mp4", detect_frame=CountingStub(), allowed_roots=[tmp_path])
    out = tmp_path / "features.csv"
    ex.write_features_csv(result.rows, out)
    with open(out, newline="", encoding="utf-8") as fh:
        rows = list(csv.reader(fh))
    assert rows[0] == ev_config.META_COLUMNS + FEATURE_COLUMNS
    assert len(rows) == 1 + len(result.rows) == 3
    assert all(len(r) == len(rows[0]) for r in rows)


def test_cli_rejects_output_that_would_overwrite_input(tmp_path, capsys):
    csv_path = write_segments_csv(tmp_path / "segs.csv", [])
    with pytest.raises(SystemExit) as exc:
        ex.main(["--segments", str(csv_path), "--out", str(csv_path)])
    assert exc.value.code == 2
    assert "must not overwrite the input" in capsys.readouterr().err


def test_cli_requires_exactly_one_input_source(tmp_path):
    with pytest.raises(SystemExit) as exc:
        ex.main(["--out", str(tmp_path / "out.csv")])
    assert exc.value.code == 2
    assert not (tmp_path / "out.csv").exists()


def test_manifest_records_schema_counts_and_no_timestamps_in_features(tmp_path):
    make_clip(tmp_path / "clip.mp4", fps=10, n_frames=60)
    result = ex.extract_video_segments(tmp_path / "clip.mp4", detect_frame=CountingStub(), allowed_roots=[tmp_path])
    manifest = ex.build_manifest(result, mode="video", started_at="2026-12-16T00:00:00+00:00",
                                 finished_at="2026-12-16T00:00:01+00:00")
    assert manifest["schema_version"] == "rs-event-features-v1"
    assert manifest["counts"]["segments_total"] == len(result.rows)
    assert manifest["counts"]["ok"] + manifest["counts"]["unable_to_assess"] == manifest["counts"]["segments_total"]
    assert manifest["detector"] == "injected"
    assert manifest["yolo_weights_sha256"] is None
    assert manifest["config"]["feature_columns"] == FEATURE_COLUMNS
    assert set(manifest["code_files_sha256"]) == {"__init__.py", "config.py", "features.py", "extract.py"}
    json.dumps(manifest)  # must be serialisable
