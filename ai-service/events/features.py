# ai-service/events/features.py
#
# Pure feature functions for one video segment. No file or video I/O.
# Plain-language definitions and limits: docs/AI_AND_RISK_METHODOLOGY.md §9.
#
#  - "box overlap" = IoU between two detection boxes in the same sampled frame.
#    It is NOT a collision measure.
#  - "pixel motion" = tracked centroid displacement in pixels, divided by the frame
#    diagonal and by the time step (per second). It is NOT speed in km/h or m/s.
#  - track counts come from the IoU tracker. They are an unvalidated estimate, not a
#    count of vehicles.
#  - Undefined values are None (empty in the CSV), never 0.

import math
from collections import defaultdict
from statistics import mean, pstdev
from typing import Any

from events.config import (
    FEATURE_COLUMNS,
    UNTRACKED_ID,
    VEHICLE_CLASS_IDS,
    VEHICLE_CLASS_NAMES,
)
from tracker import compute_iou

# A sampled frame: (time in seconds, list of detection dicts).
# A detection dict: class_id (int), bbox (x1, y1, x2, y2), confidence (float),
# track_id (int or None), centroid ((x, y) or None).
FrameRecord = tuple[float, list[dict[str, Any]]]

_CLASS_SHARE_NAMES = tuple(VEHICLE_CLASS_NAMES[cid] for cid in sorted(VEHICLE_CLASS_NAMES))


def _vehicle_only(dets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [d for d in dets if d.get("class_id") in VEHICLE_CLASS_IDS]


def compute_segment_features(frames: list[FrameRecord], frame_diag: float) -> dict[str, Any]:
    """
    Compute the feature dict for one segment.

    Args:
        frames: sampled frames of the segment (any order; sorted by time here).
        frame_diag: frame diagonal in pixels (sqrt(width² + height²)), used to normalise motion.

    Returns:
        dict with exactly the keys of FEATURE_COLUMNS, in that order.
    """
    if not (isinstance(frame_diag, (int, float)) and math.isfinite(frame_diag) and frame_diag > 0):
        raise ValueError("frame_diag must be a positive, finite number of pixels")

    ordered = sorted(
        ((float(t), _vehicle_only(dets)) for t, dets in frames),
        key=lambda item: item[0],
    )
    f: dict[str, Any] = {}

    # Counts over time (detections per sampled frame; a detection is not a vehicle).
    counts = [len(dets) for _, dets in ordered]
    n = len(counts)
    total = sum(counts)
    f["n_sampled_frames"] = n
    f["has_detections"] = 1 if total > 0 else 0
    f["frames_with_detections_ratio"] = (sum(1 for c in counts if c > 0) / n) if n else None
    if n:
        steps = [abs(b - a) for a, b in zip(counts, counts[1:])]
        f["count_mean"] = float(mean(counts))
        f["count_std"] = float(pstdev(counts))
        f["count_min"] = min(counts)
        f["count_max"] = max(counts)
        f["count_first_to_last_change"] = counts[-1] - counts[0]
        f["count_max_frame_change"] = max(steps) if steps else None
    else:
        for key in ("count_mean", "count_std", "count_min", "count_max",
                    "count_first_to_last_change", "count_max_frame_change"):
            f[key] = None

    # Class shares and mean confidence (undefined when there are no detections).
    class_counts = {name: 0 for name in _CLASS_SHARE_NAMES}
    confidences: list[float] = []
    for _, dets in ordered:
        for d in dets:
            class_counts[VEHICLE_CLASS_NAMES[d["class_id"]]] += 1
            confidences.append(float(d["confidence"]))
    for name in _CLASS_SHARE_NAMES:
        f[f"share_{name}"] = (class_counts[name] / total) if total > 0 else None
    f["mean_confidence"] = float(mean(confidences)) if confidences else None

    # Box overlap: IoU of every pair of detection boxes within the same sampled frame.
    ious: list[float] = []
    for _, dets in ordered:
        boxes = [tuple(d["bbox"]) for d in dets]
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                ious.append(float(compute_iou(boxes[i], boxes[j])))
    f["box_overlap_iou_mean"] = float(mean(ious)) if ious else None
    f["box_overlap_iou_max"] = max(ious) if ious else None

    # Pixel motion: per track, consecutive centroid steps, normalised by the diagonal
    # and by the time gap. Observations are kept in sampled-frame order.
    observations: dict[int, list[tuple[int, float, tuple[float, float]]]] = defaultdict(list)
    for pos, (t, dets) in enumerate(ordered):
        for d in dets:
            tid = d.get("track_id")
            centroid = d.get("centroid")
            if tid is None or tid == UNTRACKED_ID or centroid is None:
                continue
            observations[tid].append((pos, t, (float(centroid[0]), float(centroid[1]))))

    steps_by_track: dict[int, list[float]] = {}
    for tid, obs in observations.items():
        steps: list[float] = []
        for (_, t0, c0), (_, t1, c1) in zip(obs, obs[1:]):
            dt = t1 - t0
            if dt <= 0:
                continue
            distance_px = math.hypot(c1[0] - c0[0], c1[1] - c0[1])
            steps.append(distance_px / frame_diag / dt)
        steps_by_track[tid] = steps

    all_steps = [s for steps in steps_by_track.values() for s in steps]
    f["pixel_motion_mean"] = float(mean(all_steps)) if all_steps else None
    f["pixel_motion_max"] = max(all_steps) if all_steps else None
    drops = [
        max(0.0, a - b)
        for steps in steps_by_track.values()
        for a, b in zip(steps, steps[1:])
    ]
    f["pixel_motion_max_drop"] = max(drops) if drops else None

    # Tracks: count of distinct tracker ids, and how continuously each track was seen
    # between its first and last sampled frame in the segment.
    f["track_count"] = len(observations)
    continuity: list[float] = []
    for obs in observations.values():
        positions = [pos for pos, _, _ in obs]
        span = max(positions) - min(positions) + 1
        continuity.append(len(set(positions)) / span)
    f["track_continuity_mean"] = float(mean(continuity)) if continuity else None

    if set(f) != set(FEATURE_COLUMNS):
        raise RuntimeError("feature keys do not match FEATURE_COLUMNS")
    return {key: f[key] for key in FEATURE_COLUMNS}
