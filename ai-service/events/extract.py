# ai-service/events/extract.py
#
# M1 — Video segment feature extraction (CLI and library).
#
# Run from ai-service/ with the module form (not the script form, so that the
# top-level `config`, `detector` and `tracker` modules resolve):
#   .\.venv\Scripts\python.exe -m events.extract --video <file> --out <features.csv>
#   .\.venv\Scripts\python.exe -m events.extract --segments <segments.csv> --out <features.csv>
#
# Inputs:
#   --video     one video file; segments are consecutive windows of --segment-seconds
#               that fit fully inside the video. No labels are written.
#   --segments  CSV with columns source_video_id, video_path, start_s, end_s and an
#               optional label. Labels are copied unchanged from the source file.
#               Relative video_path values are resolved against the CSV's folder.
# Outputs (only the paths given on the command line are written):
#   --out       features CSV, one row per segment (status ok or unable_to_assess)
#   --manifest  run manifest JSON (default: <out>.manifest.json next to --out)
#
# The per-frame detector is injectable (detect_frame(frame) -> list of
# {class_id, bbox, confidence}). The default uses detector.get_model() (YOLO, loaded once).

import argparse
import csv
import hashlib
import json
import logging
import math
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

import cv2

from config import (
    ALLOWED_EXTENSIONS,
    CONFIDENCE_THRESHOLD,
    MODEL_NAME,
    SAMPLE_VIDEO_DIR,
    UPLOAD_DIR,
    VIDEOS_DIR,
)
from detector import ModelUnavailableError, get_model
from events.config import (
    FEATURE_COLUMNS,
    FEATURE_SCHEMA_VERSION,
    META_COLUMNS,
    MIN_FRAMES_PER_SEGMENT,
    SAMPLE_FPS,
    SEGMENT_SECONDS,
    STATUS_OK,
    STATUS_UNABLE,
    TRACKER_IOU_THRESHOLD,
    TRACKER_MAX_MISSED_FRAMES,
    TRACKER_TRIPWIRE_Y_RATIO,
    UNTRACKED_ID,
    VEHICLE_CLASS_IDS,
    VEHICLE_CLASS_NAMES,
)
from events.features import compute_segment_features
from tracker import VehicleTracker

logger = logging.getLogger(__name__)

DetectFn = Callable[[Any], list]
REQUIRED_SEGMENT_COLUMNS = ("source_video_id", "video_path", "start_s", "end_s")
_EVENTS_DIR = Path(__file__).resolve().parent
_CODE_FILES = ("__init__.py", "config.py", "features.py", "extract.py")


class SegmentsFormatError(ValueError):
    """The segments CSV is missing a required column."""


class _VideoRejected(Exception):
    """The video file cannot be read (not opened, no fps, no frames, bad size)."""


@dataclass(frozen=True)
class SegmentSpec:
    row_index: int
    source_video_id: str
    start_s: Optional[float]
    end_s: Optional[float]
    label: str


@dataclass(frozen=True)
class RunSettings:
    sample_fps: float
    min_frames: int
    detect_frame: DetectFn
    allowed_roots: tuple[Path, ...]


@dataclass
class ExtractionResult:
    rows: list[dict[str, Any]]
    videos: list[dict[str, Any]]
    detector_name: str
    sample_fps: float
    min_frames: int
    segment_seconds: Optional[float]


# ── Magic bytes and file checks ──────────────────────────────────────────────
def has_valid_magic(header: bytes, ext: str) -> bool:
    """Container signature check. Same rule as ai-service/main.py _has_valid_magic
    (mp4/mov: 'ftyp' at offset 4; avi: 'RIFF' at 0 and 'AVI ' at 8). Mirrored, not imported,
    so that this module does not depend on the FastAPI app."""
    if ext in (".mp4", ".mov"):
        return len(header) >= 8 and header[4:8] == b"ftyp"
    if ext == ".avi":
        return len(header) >= 12 and header[0:4] == b"RIFF" and header[8:12] == b"AVI "
    return False


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def default_allowed_roots() -> tuple[Path, ...]:
    return tuple(p.resolve() for p in (VIDEOS_DIR, SAMPLE_VIDEO_DIR, UPLOAD_DIR))


def validate_video_file(path: Path, allowed_roots: Sequence[Path]) -> tuple[Optional[str], Optional[Path], Optional[str]]:
    """Return (reason, resolved_path, sha256). reason is None when the file may be read."""
    try:
        resolved = Path(path).resolve(strict=True)
    except (OSError, RuntimeError):
        return "video file not found", None, None
    if not resolved.is_file():
        return "path is not a file", None, None
    if not any(resolved == root or root in resolved.parents for root in allowed_roots):
        return "video path is outside the allowed roots", None, None
    ext = resolved.suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        return f"unsupported extension '{ext}' (allowed: .mp4, .avi, .mov)", None, None
    with open(resolved, "rb") as fh:
        header = fh.read(12)
    if not has_valid_magic(header, ext):
        return "file content does not match its extension (magic bytes)", None, None
    return None, resolved, sha256_file(resolved)


# ── Detection and tracking ───────────────────────────────────────────────────
def yolo_detect_frame(frame: Any) -> list[dict[str, Any]]:
    """Default detector: YOLO via detector.get_model() (cached, loaded once per process).
    Vehicle classes only, same thresholds as detector.run_detection."""
    model = get_model()
    results = model(frame, conf=CONFIDENCE_THRESHOLD, verbose=False)
    dets: list[dict[str, Any]] = []
    for result in results:
        for box in result.boxes:
            class_id = int(box.cls[0])
            if class_id not in VEHICLE_CLASS_IDS:
                continue
            x1, y1, x2, y2 = (int(float(v)) for v in box.xyxy[0])
            dets.append({"class_id": class_id, "bbox": (x1, y1, x2, y2), "confidence": float(box.conf[0])})
    return dets


def _track_frame(detections: list, tracker: VehicleTracker, frame_height: int) -> list[dict[str, Any]]:
    """Run the existing IoU tracker on one sampled frame and keep the per-detection track info."""
    kept: list[dict[str, Any]] = []
    for det in detections or []:
        class_id = int(det["class_id"])
        if class_id not in VEHICLE_CLASS_IDS:
            continue
        x1, y1, x2, y2 = (int(float(v)) for v in det["bbox"])
        kept.append({"class_id": class_id, "bbox": (x1, y1, x2, y2), "confidence": float(det["confidence"])})
    tracker_input = [
        {
            "bbox": {"x1": k["bbox"][0], "y1": k["bbox"][1], "x2": k["bbox"][2], "y2": k["bbox"][3]},
            "vehicle_class": VEHICLE_CLASS_NAMES[k["class_id"]],
            "confidence": k["confidence"],
        }
        for k in kept
    ]
    tracked = tracker.update(tracker_input, frame_height=frame_height)
    out: list[dict[str, Any]] = []
    for src, trk in zip(kept, tracked):  # tracker returns one output per input, in order
        tid = trk.get("track_id")
        centroid = trk.get("centroid")
        out.append({
            "class_id": src["class_id"],
            "bbox": src["bbox"],
            "confidence": src["confidence"],
            "track_id": None if not tid or tid == UNTRACKED_ID else int(tid),
            "centroid": (centroid["x"], centroid["y"]) if centroid else None,
        })
    return out


# ── Segments ─────────────────────────────────────────────────────────────────
def _windows(stem: str, duration_s: float, segment_seconds: float) -> list[SegmentSpec]:
    count = int(math.floor(duration_s / segment_seconds + 1e-9))
    return [
        SegmentSpec(row_index=k, source_video_id=stem,
                    start_s=k * segment_seconds, end_s=(k + 1) * segment_seconds, label="")
        for k in range(count)
    ]


def _unable_row(spec: SegmentSpec, reason: str) -> dict[str, Any]:
    row: dict[str, Any] = {
        "source_video_id": spec.source_video_id,
        "start_s": spec.start_s,
        "end_s": spec.end_s,
        "label": spec.label,
        "status": STATUS_UNABLE,
        "reason": reason,
    }
    for col in FEATURE_COLUMNS:
        row[col] = None  # a failed segment never carries features
    return row


def _fail_rows(specs: Optional[list[SegmentSpec]], stem: str, reason: str) -> list[dict[str, Any]]:
    if specs is None:  # video mode: no segment windows exist yet, so one row for the file
        return [_unable_row(SegmentSpec(0, stem, None, None, ""), reason)]
    return [_unable_row(spec, reason) for spec in specs]


def _sample_video(resolved: Path, specs_for: Callable[[float], list[SegmentSpec]],
                  settings: RunSettings) -> tuple[dict[str, Any], list[SegmentSpec], list[tuple[float, list]]]:
    """Open the video, read the sampled frames needed by the segments, and release the capture."""
    cap = cv2.VideoCapture(str(resolved))
    try:
        if not cap.isOpened():
            raise _VideoRejected("OpenCV could not open the file (corrupt or unsupported)")
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        n_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        if not (math.isfinite(fps) and fps > 0):
            raise _VideoRejected(f"no usable frame rate (fps={fps})")
        if n_frames <= 0:
            raise _VideoRejected(f"frame count is not positive ({n_frames})")
        if width <= 0 or height <= 0:
            raise _VideoRejected(f"invalid frame size {width}x{height}")

        specs = specs_for(n_frames / fps)
        frame_diag = math.hypot(width, height)
        stride = max(1, round(fps / settings.sample_fps))
        meta: dict[str, Any] = {
            "frame_diag": frame_diag,
            "fps": round(fps, 4),
            "frame_count": n_frames,
            "stride": stride,
            "effective_sample_fps": round(fps / stride, 4),
            "sampled_frames": 0,
        }
        if not specs:
            return meta, specs, []

        max_end = max(spec.end_s for spec in specs)
        tracker = VehicleTracker(
            iou_threshold=TRACKER_IOU_THRESHOLD,
            max_missed_frames=TRACKER_MAX_MISSED_FRAMES,
            tripwire_y_ratio=TRACKER_TRIPWIRE_Y_RATIO,
        )
        records: list[tuple[float, list]] = []
        idx = 0
        while True:
            t = idx / fps
            if t >= max_end:
                break
            if not cap.grab():
                break  # end of stream (or unreadable frame): segments past this point lack frames
            if idx % stride == 0:
                ok, frame = cap.retrieve()
                if not ok:
                    break
                dets = settings.detect_frame(frame)
                records.append((t, _track_frame(dets, tracker, height)))
            idx += 1
        meta["sampled_frames"] = len(records)
        return meta, specs, records
    finally:
        cap.release()


def _extract_one_video(path: Path, csv_specs: Optional[list[SegmentSpec]], segment_seconds: float,
                       settings: RunSettings) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Return (rows aligned with csv_specs or the generated windows, per-video info)."""
    stem = path.stem
    reason, resolved, sha = validate_video_file(path, settings.allowed_roots)
    info: dict[str, Any] = {"file_name": path.name, "sha256": sha, "note": None}
    if reason is not None:
        return _fail_rows(csv_specs, stem, reason), info

    def specs_for(duration_s: float) -> list[SegmentSpec]:
        if csv_specs is not None:
            return csv_specs
        return _windows(stem, duration_s, segment_seconds)

    try:
        meta, specs, records = _sample_video(resolved, specs_for, settings)
    except _VideoRejected as exc:
        return _fail_rows(csv_specs, stem, str(exc)), info
    except ModelUnavailableError:
        raise  # environment problem: the run stops, nothing is written
    except Exception as exc:  # any other per-video failure: unable, never partial features
        logger.warning("Processing failed for %s: %s", path.name, exc)
        return _fail_rows(csv_specs, stem, f"processing failed: {exc}"), info

    info.update({k: v for k, v in meta.items() if k != "frame_diag"})
    if not specs:
        info["note"] = "video is shorter than one segment; no segments produced"
        return [], info

    rows: list[dict[str, Any]] = []
    for spec in specs:
        frames = [(t, dets) for t, dets in records if spec.start_s <= t < spec.end_s]
        if len(frames) < settings.min_frames:
            rows.append(_unable_row(
                spec,
                f"only {len(frames)} sampled frames in [{spec.start_s}, {spec.end_s}) s; "
                f"{settings.min_frames} needed",
            ))
            continue
        features = compute_segment_features(frames, meta["frame_diag"])
        row: dict[str, Any] = {
            "source_video_id": spec.source_video_id,
            "start_s": spec.start_s,
            "end_s": spec.end_s,
            "label": spec.label,
            "status": STATUS_OK,
            "reason": "",
        }
        row.update(features)
        rows.append(row)
    return rows, info


def _settings(sample_fps: float, min_frames: int, detect_frame: Optional[DetectFn],
              allowed_roots: Optional[Sequence[Path]]) -> RunSettings:
    if not (math.isfinite(sample_fps) and sample_fps > 0):
        raise ValueError("sample_fps must be a positive number")
    if min_frames < 1:
        raise ValueError("min_frames must be at least 1")
    roots = tuple(Path(r).resolve() for r in allowed_roots) if allowed_roots is not None else default_allowed_roots()
    return RunSettings(
        sample_fps=float(sample_fps),
        min_frames=int(min_frames),
        detect_frame=detect_frame if detect_frame is not None else yolo_detect_frame,
        allowed_roots=roots,
    )


# ── Public entry points ──────────────────────────────────────────────────────
def extract_video_segments(
    video_path: Any,
    *,
    segment_seconds: float = SEGMENT_SECONDS,
    sample_fps: float = SAMPLE_FPS,
    min_frames: int = MIN_FRAMES_PER_SEGMENT,
    detect_frame: Optional[DetectFn] = None,
    allowed_roots: Optional[Sequence[Any]] = None,
) -> ExtractionResult:
    """Extract features for consecutive full windows of one video."""
    if not (math.isfinite(segment_seconds) and segment_seconds > 0):
        raise ValueError("segment_seconds must be a positive number")
    settings = _settings(sample_fps, min_frames, detect_frame, allowed_roots)
    path = Path(video_path)
    rows, info = _extract_one_video(path, None, float(segment_seconds), settings)
    return ExtractionResult(
        rows=rows, videos=[info], detector_name=_detector_name(detect_frame),
        sample_fps=settings.sample_fps, min_frames=settings.min_frames,
        segment_seconds=float(segment_seconds),
    )


def extract_from_segments_csv(
    segments_csv: Any,
    *,
    sample_fps: float = SAMPLE_FPS,
    min_frames: int = MIN_FRAMES_PER_SEGMENT,
    detect_frame: Optional[DetectFn] = None,
    allowed_roots: Optional[Sequence[Any]] = None,
) -> ExtractionResult:
    """Extract features for the segments listed in a segments CSV. Output rows keep the CSV order."""
    settings = _settings(sample_fps, min_frames, detect_frame, allowed_roots)
    csv_path = Path(segments_csv)
    with open(csv_path, newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        header = reader.fieldnames or []
        missing = [c for c in REQUIRED_SEGMENT_COLUMNS if c not in header]
        if missing:
            raise SegmentsFormatError(f"segments CSV is missing required column(s): {', '.join(missing)}")
        raw_rows = list(reader)

    results: dict[int, dict[str, Any]] = {}
    groups: dict[str, tuple[Path, list[SegmentSpec]]] = {}
    for i, raw in enumerate(raw_rows):
        video_id = (raw.get("source_video_id") or "").strip()
        label = raw.get("label") or ""  # copied unchanged from the source annotations
        try:
            start = float(raw.get("start_s") or "")
            end = float(raw.get("end_s") or "")
        except ValueError:
            start = end = None
        spec = SegmentSpec(i, video_id, start, end, label)
        video_raw = (raw.get("video_path") or "").strip()

        if not video_id:
            results[i] = _unable_row(spec, "missing source_video_id")
            continue
        if start is None or end is None:
            results[i] = _unable_row(spec, "start_s and end_s must be numbers")
            continue
        if not (math.isfinite(start) and math.isfinite(end) and start >= 0 and end > start):
            results[i] = _unable_row(spec, "require 0 <= start_s < end_s")
            continue
        if not video_raw:
            results[i] = _unable_row(spec, "missing video_path")
            continue
        video_path = Path(video_raw)
        if not video_path.is_absolute():
            video_path = csv_path.parent / video_path
        key = str(video_path)
        if key not in groups:
            groups[key] = (video_path, [])
        groups[key][1].append(spec)

    videos: list[dict[str, Any]] = []
    for video_path, specs in groups.values():
        rows, info = _extract_one_video(video_path, specs, SEGMENT_SECONDS, settings)
        videos.append(info)
        for spec, row in zip(specs, rows):
            results[spec.row_index] = row

    ordered = [results[i] for i in range(len(raw_rows))]
    return ExtractionResult(
        rows=ordered, videos=videos, detector_name=_detector_name(detect_frame),
        sample_fps=settings.sample_fps, min_frames=settings.min_frames, segment_seconds=None,
    )


def _detector_name(detect_frame: Optional[DetectFn]) -> str:
    return "injected" if detect_frame is not None else "yolo (detector.get_model)"


# ── Output ───────────────────────────────────────────────────────────────────
def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(int(value))
    if isinstance(value, float):
        return repr(round(value, 6))
    return str(value)


def write_features_csv(rows: list[dict[str, Any]], out_path: Path) -> None:
    header = META_COLUMNS + FEATURE_COLUMNS
    with open(out_path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow(header)
        for row in rows:
            writer.writerow([_cell(row.get(col)) for col in header])


def build_manifest(result: ExtractionResult, *, mode: str, started_at: str, finished_at: str,
                   segments_csv: Optional[Path] = None) -> dict[str, Any]:
    default_detector = result.detector_name != "injected"
    weights_path = Path(MODEL_NAME)
    weights_sha = sha256_file(weights_path) if default_detector and weights_path.is_file() else None
    ok_count = sum(1 for r in result.rows if r["status"] == STATUS_OK)
    errors = [
        {"source_video_id": r["source_video_id"], "start_s": r["start_s"], "end_s": r["end_s"], "reason": r["reason"]}
        for r in result.rows if r["status"] != STATUS_OK
    ]
    # Hashes come from the validated per-video reads (None when a file was rejected).
    input_files = [{"file_name": v["file_name"], "sha256": v["sha256"]} for v in result.videos]
    if segments_csv is not None and segments_csv.is_file():
        input_files.insert(0, {"file_name": segments_csv.name, "sha256": sha256_file(segments_csv)})
    return {
        "schema_version": FEATURE_SCHEMA_VERSION,
        "mode": mode,
        "segment_seconds": result.segment_seconds,
        "segment_seconds_status": "provisional (D68)",
        "config": {
            "sample_fps": result.sample_fps,
            "min_frames_per_segment": result.min_frames,
            "vehicle_class_ids": list(VEHICLE_CLASS_IDS),
            "tracker": {
                "iou_threshold": TRACKER_IOU_THRESHOLD,
                "max_missed_frames": TRACKER_MAX_MISSED_FRAMES,
                "tripwire_y_ratio": TRACKER_TRIPWIRE_Y_RATIO,
            },
            "feature_columns": FEATURE_COLUMNS,
        },
        "detector": result.detector_name,
        "yolo_weights_file_name": weights_path.name if default_detector else None,
        "yolo_weights_sha256": weights_sha,
        "input_files": input_files,
        "videos": result.videos,
        "code_files_sha256": {
            name: sha256_file(_EVENTS_DIR / name) for name in _CODE_FILES
        },
        "started_at_utc": started_at,
        "finished_at_utc": finished_at,
        "counts": {
            "segments_total": len(result.rows),
            "ok": ok_count,
            "unable_to_assess": len(result.rows) - ok_count,
            "videos_total": len(result.videos),
        },
        "errors": errors,
        "label_policy": "labels copied unchanged from the segments CSV; none generated",
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── CLI ──────────────────────────────────────────────────────────────────────
def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m events.extract",
        description="Extract per-segment video features (M1). Research output; labels are copied, never generated.",
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--video", type=Path, help="one video file (.mp4, .avi, .mov)")
    source.add_argument("--segments", type=Path, help="segments CSV: source_video_id, video_path, start_s, end_s[, label]")
    parser.add_argument("--out", type=Path, required=True, help="features CSV to write")
    parser.add_argument("--manifest", type=Path, default=None, help="run manifest JSON (default: <out>.manifest.json)")
    parser.add_argument("--segment-seconds", type=float, default=SEGMENT_SECONDS,
                        help=f"window length for --video (default {SEGMENT_SECONDS}, provisional)")
    parser.add_argument("--sample-fps", type=float, default=SAMPLE_FPS, help=f"sampled frames per second (default {SAMPLE_FPS})")
    args = parser.parse_args(argv)

    if not (math.isfinite(args.segment_seconds) and args.segment_seconds > 0):
        parser.error("--segment-seconds must be a positive number")
    if not (math.isfinite(args.sample_fps) and args.sample_fps > 0):
        parser.error("--sample-fps must be a positive number")

    out_path = args.out.resolve()
    manifest_path = (args.manifest or out_path.with_name(out_path.stem + ".manifest.json")).resolve()
    input_path = (args.video or args.segments).resolve()
    if out_path == manifest_path:
        parser.error("--out and --manifest must be different files")
    if out_path == input_path or manifest_path == input_path:
        parser.error("outputs must not overwrite the input file")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.parent.mkdir(parents=True, exist_ok=True)

    started = _now()
    try:
        if args.video is not None:
            result = extract_video_segments(args.video, segment_seconds=args.segment_seconds,
                                            sample_fps=args.sample_fps)
            mode = "video"
            segments_csv = None
        else:
            result = extract_from_segments_csv(args.segments, sample_fps=args.sample_fps)
            mode = "segments_csv"
            segments_csv = args.segments
    except SegmentsFormatError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except ModelUnavailableError as exc:
        print(f"error: detector unavailable, nothing written: {exc}", file=sys.stderr)
        return 1

    manifest = build_manifest(result, mode=mode, started_at=started, finished_at=_now(),
                              segments_csv=segments_csv)
    write_features_csv(result.rows, out_path)
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2, sort_keys=True)
        fh.write("\n")
    counts = manifest["counts"]
    print(f"segments={counts['segments_total']} ok={counts['ok']} "
          f"unable_to_assess={counts['unable_to_assess']} -> {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
