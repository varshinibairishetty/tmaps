# ai-service/detector.py
#
# Core detection and tracking logic — reads a video with OpenCV, runs YOLOv8 on
# sampled frames, executes multi-object tracking (IoU + Centroid), and computes
# deterministic corridor density and tripwire line-crossing flow.

import json
import logging
import math
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Callable, Optional

import cv2
from ultralytics import YOLO

from config import (
    CONFIDENCE_THRESHOLD,
    FRAME_INTERVAL,
    MAX_FRAMES,
    MODEL_NAME,
    SIGNAL_COUNT_CONFIDENCE,
    SIGNAL_FRAME_STEP,
    SIGNAL_IMAGE_SIZE,
    SIGNAL_WEIGHTS,
    VEHICLE_CLASS_IDS,
    VEHICLE_CLASS_NAMES,
)
from motion_tracker import MIN_HITS, MotionTracker
from risk_calculator import calculate_frame_risk
from schemas import (
    BoundingBox,
    DensityBandIndicator,
    DensityIndicator,
    DetectResponse,
    FrameResult,
    IndicatorMethod,
    IndicatorValue,
    Indicators,
    Point,
    TrackerEstimateIndicator,
    VehicleDetection,
)
from tracker import VehicleTracker
from traffic_density import DEFAULT_SATURATION_CAPACITY, analyze_traffic_density

logger = logging.getLogger(__name__)

# Version of the indicator method (T3.2). Bump when an indicator's meaning or formula changes.
INDICATOR_METHOD_VERSION = "t3.2-indicators-1"


# Version of the traffic-signal counts. Bump when their meaning changes.
TRAFFIC_COUNTING_VERSION = "signal-count-3"
# Below this share of boxes in followed vehicles, the unique-vehicle estimate is not shown.
MIN_FOLLOWED_SHARE = 0.8


class ModelUnavailableError(RuntimeError):
    """Raised when the YOLO weights cannot be loaded (mapped to HTTP 503 by main.py)."""


# ── Module-level model cache ──────────────────────────────────────────────
_model: Optional[YOLO] = None
_signal_model: Optional[YOLO] = None


def get_model() -> YOLO:
    """
    Return the cached YOLO model, loading it from disk on the first call.
    Subsequent calls return the already-loaded model instantly.
    Raises ModelUnavailableError if the weights cannot be loaded; a failed load
    is never cached (the module-level cache stays None).
    """
    global _model
    if _model is None:
        logger.info("Loading YOLO model: %s (first-time download if not cached)", MODEL_NAME)
        try:
            _model = YOLO(MODEL_NAME)
        except Exception as exc:
            logger.error("YOLO model could not be loaded from '%s': %s", MODEL_NAME, exc)
            raise ModelUnavailableError(f"YOLO model could not be loaded: {exc}") from exc
        logger.info("YOLO model loaded successfully.")
    return _model


def get_signal_model() -> tuple[YOLO, str]:
    """
    The traffic-signal model (cached) and its file name. Falls back to the main model when the signal weights
    are missing or cannot be loaded, so an analysis never fails because of the signal.
    """
    global _signal_model
    if _signal_model is None and SIGNAL_WEIGHTS.exists():
        try:
            _signal_model = YOLO(str(SIGNAL_WEIGHTS))
        except Exception as exc:
            logger.warning("Signal model '%s' could not be loaded: %s", SIGNAL_WEIGHTS.name, exc)
    if _signal_model is None:
        logger.warning("Signal counts use '%s'; '%s' is not available.", Path(MODEL_NAME).name, SIGNAL_WEIGHTS.name)
        return get_model(), Path(MODEL_NAME).name
    return _signal_model, SIGNAL_WEIGHTS.name


def is_model_loaded() -> bool:
    """Return True if the YOLO model is already in memory."""
    return _model is not None


def _traffic_counting(frames: list[dict], tracker: MotionTracker, hits: dict[int, int],
                      width: int, height: int, duration: float, model_name: str) -> dict:
    """
    Counts for the traffic signal. Two different numbers, never mixed:
      - vehicles in view: boxes in ONE sampled frame (a vehicle is counted again in the next frame);
      - unique_vehicles_estimate: different vehicles over the whole analysed part, from MotionTracker.
        None when too few boxes belong to a followed vehicle (for example in a sped-up video).
    """
    counts = [len(f["boxes"]) for f in frames]
    total = sum(counts)
    followed = sum(n for n in hits.values() if n >= MIN_HITS)
    share = round(followed / total, 3) if total else None
    reliable = share is not None and share >= MIN_FOLLOWED_SHARE
    return {
        "method_version": TRAFFIC_COUNTING_VERSION,
        "model": model_name,
        "confidence": SIGNAL_COUNT_CONFIDENCE,
        "image_size": SIGNAL_IMAGE_SIZE,
        "frame_step": SIGNAL_FRAME_STEP,
        "frame_width": width,
        "frame_height": height,
        "analysed_seconds": round(duration, 3),
        "mean_vehicles_in_view": round(total / len(frames), 2) if frames else None,
        "peak_vehicles_in_view": max(counts) if counts else None,
        "unique_vehicles_estimate": tracker.unique_estimate if reliable else (0 if frames and not total else None),
        "followed_share": share,
        "validated": False,
        "box_format": ["x1", "y1", "x2", "y2", "class_id", "confidence", "track_id"],
        "frames": frames,
    }


def _signal_boxes(model: YOLO, frame) -> list[list]:
    """Vehicles for the traffic signal: [x1, y1, x2, y2, class_id, confidence] for each one found."""
    results = model(
        frame, conf=SIGNAL_COUNT_CONFIDENCE, imgsz=SIGNAL_IMAGE_SIZE, classes=sorted(VEHICLE_CLASS_IDS),
        agnostic_nms=True,  # one vehicle seen as both "car" and "truck" is one box
        verbose=False,
    )
    return [
        [*(int(v) for v in box.xyxy[0]), int(box.cls[0]), round(float(box.conf[0]), 2)]
        for result in results for box in result.boxes
    ]


# ── Main detection and tracking function ───────────────────────────────────
def run_detection(
    video_path:     str,
    frame_interval: int   = FRAME_INTERVAL,
    max_frames:     int   = MAX_FRAMES,
    confidence:     float = CONFIDENCE_THRESHOLD,
    on_frame:       Optional[Callable[[dict, dict], None]] = None,
    socket_client:  Optional[Any] = None,
    stream_delay:   float = 0.0,
    save_output:    bool  = False,
) -> DetectResponse:
    """
    Open a video file, run YOLO on sampled frames, track vehicles with persistent IDs,
    evaluate tripwire line crossing, compute traffic density, and return structured results.

    Args:
        video_path:     Path to the .mp4 / .avi video file.
        frame_interval: Process 1 frame every N frames (default 5).
        max_frames:     Stop after processing this many frames (default 30).
        confidence:     Only keep detections above this threshold (default 0.40).
        on_frame:       Optional callback function(frame_dict, risk_dict) for each frame.
        socket_client:  Optional connected socketio.Client instance to push live frames.
        stream_delay:   Optional sleep delay in seconds between frames for live demo pace.
        save_output:    Whether to write results to detection_output.json (default False;
                        only the `python detector.py` CLI passes True).

    Returns:
        DetectResponse — Pydantic model with per-frame results + tracking summary.
    """
    path = Path(video_path)
    if not path.exists():
        raise FileNotFoundError(
            f"Video file not found: {video_path}\n"
            f"Tip: use an absolute path (e.g. C:/Users/you/Videos/traffic.mp4)"
        )

    model = get_model()
    signal_model, signal_model_name = get_signal_model()

    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened():
            raise ValueError(
                f"OpenCV could not open the video: {video_path}\n"
                f"Check that the file is a valid .mp4 / .avi and not corrupted."
            )

        fps = cap.get(cv2.CAP_PROP_FPS)
        if not (math.isfinite(fps) and fps > 0):
            raise ValueError(
                f"Video '{path.name}' has no usable frame rate (fps={fps}); "
                f"timestamps cannot be computed."
            )
        total_frames_in_video = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if total_frames_in_video <= 0:
            raise ValueError(
                f"Video '{path.name}' reports no frames (frame count={total_frames_in_video}); "
                f"the file may be corrupt or not a video."
            )
        frame_width           = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 1280
        frame_height          = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 720

        logger.info(
            "Detection started | file='%s' fps=%.1f total_frames=%d res=%dx%d interval=%d max=%d",
            path.name, fps, total_frames_in_video, frame_width, frame_height, frame_interval, max_frames,
        )

        # Initialize Multi-Object Vehicle Tracker
        tracker = VehicleTracker(
            iou_threshold=0.25,
            max_missed_frames=4,
            tripwire_y_ratio=0.55
        )

        start_time       = time.perf_counter()
        frame_results: list[FrameResult]   = []
        frames_read      = 0
        frames_processed = 0

        class_totals: dict[str, int] = defaultdict(int)

        # Traffic-signal counts: all boxes at SIGNAL_COUNT_CONFIDENCE, kept apart from the values above.
        signal_tracker = MotionTracker()
        signal_frames: list[dict] = []
        signal_hits: dict[int, int] = defaultdict(int)

        # ── Main frame loop ────────────────────────────────────────────────────
        while frames_processed < max_frames:
            # grab() moves to the next frame; retrieve() converts it to an image. Only sampled frames are
            # converted: on a 4K video, converting every frame took about a third of the analysis time.
            ret = cap.grab()
            sampled = frames_read % frame_interval == 0
            if ret and sampled:
                ret, bgr_frame = cap.retrieve()
            if not ret:
                if frames_read == 0:
                    raise ValueError(
                        f"Video '{path.name}': the first frame could not be read; "
                        f"the file may be corrupt or not a valid video."
                    )
                break

            frames_read += 1
            frame_index = frames_read - 1

            if not sampled:
                continue

            timestamp_sec = round(frame_index / fps, 3)

            # Density and risk: YOLO at `confidence` and its default image size.
            yolo_results = model(bgr_frame, conf=confidence, verbose=False)

            raw_detections: list[dict] = []
            for result in yolo_results:
                for box in result.boxes:
                    class_id = int(box.cls[0])
                    if class_id not in VEHICLE_CLASS_IDS:
                        continue

                    conf_score = float(box.conf[0])
                    class_name = VEHICLE_CLASS_NAMES[class_id]
                    x1, y1, x2, y2 = (int(v) for v in box.xyxy[0])

                    raw_detections.append({
                        "vehicle_class": class_name,
                        "confidence": round(conf_score, 4),
                        "bbox": {"x1": x1, "y1": y1, "x2": x2, "y2": y2}
                    })
                    class_totals[class_name] += 1

            if frames_processed % SIGNAL_FRAME_STEP == 0:
                signal_boxes = _signal_boxes(signal_model, bgr_frame)
                track_ids = signal_tracker.update([b[:4] for b in signal_boxes])
                for signal_box, track_id in zip(signal_boxes, track_ids):
                    signal_box.append(track_id)
                    signal_hits[track_id] += 1
                signal_frames.append({"t": timestamp_sec, "boxes": signal_boxes})

            # Stage 3: Multi-Object Tracking & Line Counting
            tracked_detections = tracker.update(raw_detections, frame_height=frame_height)

            # Stage 4: Traffic Density & Congestion Analysis
            density_info = analyze_traffic_density(
                current_vehicle_count=len(tracked_detections),
                unique_vehicles_tracked=tracker.total_unique_vehicles,
                line_crossings=tracker.total_line_crossings,
                duration_sec=max(timestamp_sec, 0.1),
            )

            # Convert to Pydantic objects
            pydantic_vehicles: list[VehicleDetection] = []
            for td in tracked_detections:
                pydantic_vehicles.append(
                    VehicleDetection(
                        vehicle_class=td["vehicle_class"],
                        confidence=td["confidence"],
                        bbox=BoundingBox(**td["bbox"]),
                        track_id=td.get("track_id"),
                        direction=td.get("direction"),
                        centroid=Point(**td["centroid"]) if "centroid" in td else None,
                        crossed_tripwire=td.get("crossed_tripwire", False),
                    )
                )

            frame_obj = FrameResult(
                frame_index=frame_index,
                timestamp_sec=timestamp_sec,
                vehicle_count=len(pydantic_vehicles),
                vehicles=pydantic_vehicles,
                active_tracks_count=len(tracker.tracks),
                unique_vehicles_so_far=tracker.total_unique_vehicles,
                total_line_crossings=tracker.total_line_crossings,
                density_pct=density_info["density_pct"],
                congestion_status=density_info["congestion_status"],
                level_of_service=density_info["level_of_service"],
            )
            frame_results.append(frame_obj)
            frames_processed += 1

            running_avg = sum(r.vehicle_count for r in frame_results) / len(frame_results)
            frame_dict = frame_obj.model_dump()
            frame_risk = calculate_frame_risk(frame_dict, avg_vehicles=running_avg)

            if on_frame is not None:
                try:
                    on_frame(frame_dict, frame_risk)
                except Exception as exc:
                    logger.warning("on_frame callback error: %s", exc)

            # Push frame over Socket.io
            if socket_client is not None:
                is_connected = getattr(socket_client, "connected", False)
                if is_connected:
                    payload = {
                        "source": path.name,
                        "frame_index": frame_index,
                        "timestamp_sec": timestamp_sec,
                        "vehicle_count": len(pydantic_vehicles),
                        "active_tracks_count": len(tracker.tracks),
                        "unique_vehicles_tracked": tracker.total_unique_vehicles,
                        "total_line_crossings": tracker.total_line_crossings,
                        "density_pct": density_info["density_pct"],
                        "congestion_status": density_info["congestion_status"],
                        "level_of_service": density_info["level_of_service"],
                        "vehicles": [v.model_dump() for v in pydantic_vehicles],
                        "risk": frame_risk,
                    }
                    try:
                        socket_client.emit("push_detection_frame", payload)
                    except Exception as exc:
                        logger.warning("Failed to emit push_detection_frame: %s", exc)

            logger.debug(
                "  frame=%d ts=%.2fs vehicles=%d unique=%d flow=%d density=%.1f%%",
                frame_index, timestamp_sec, len(pydantic_vehicles),
                tracker.total_unique_vehicles, tracker.total_line_crossings, density_info["density_pct"]
            )

            if stream_delay > 0:
                time.sleep(stream_delay)

    finally:
        cap.release()
    elapsed_sec = round(time.perf_counter() - start_time, 3)

    # Overall summary metrics
    total_detections = sum(r.vehicle_count for r in frame_results)
    n_frames         = max(len(frame_results), 1)
    peak_count       = max((r.vehicle_count for r in frame_results), default=0)
    avg_count        = round(total_detections / n_frames, 2)
    latest_density   = frame_results[-1].density_pct if frame_results else 0.0
    latest_status    = frame_results[-1].congestion_status if frame_results else "Free Flow"
    latest_los       = frame_results[-1].level_of_service if frame_results else "A/B"

    summary = {
        "total_vehicle_detections": total_detections,
        "total_unique_vehicles_tracked": tracker.total_unique_vehicles,
        "total_line_crossings": tracker.total_line_crossings,
        "line_crossing_inbound": tracker.line_crossing_inbound,
        "line_crossing_outbound": tracker.line_crossing_outbound,
        "avg_vehicles_per_frame": avg_count,
        "peak_vehicles_in_frame": peak_count,
        "corridor_density_pct": latest_density,
        "congestion_status": latest_status,
        "level_of_service": latest_los,
        "by_class": dict(class_totals),
    }

    # ── T3.2 indicators (the legacy summary above is unchanged) ──────────────
    # Built only from values already computed above. Nothing is estimated here.
    latest_frame = frame_results[-1] if frame_results else None
    class_sums = {
        name: int(class_totals.get(name, 0))
        for name in ("car", "motorcycle", "bus", "truck")
    }
    class_mix_values = (
        {name: round(count / total_detections, 4) for name, count in class_sums.items()}
        if total_detections > 0 else None
    )
    indicators = Indicators(
        mean_vehicles_per_sampled_frame=IndicatorValue(
            value=avg_count if frame_results else None,
            unit="vehicle detections per sampled frame",
            method_version=INDICATOR_METHOD_VERSION,
            description="Mean of the per-frame YOLO detection counts over the sampled frames. These are detections, not a count of vehicles.",
        ),
        peak_vehicles_in_frame=IndicatorValue(
            value=peak_count if frame_results else None,
            unit="vehicle detections in one sampled frame",
            method_version=INDICATOR_METHOD_VERSION,
            description="Largest per-frame detection count among the sampled frames.",
        ),
        latest_vehicles_in_frame=IndicatorValue(
            value=latest_frame.vehicle_count if latest_frame else None,
            unit="vehicle detections in the latest sampled frame",
            method_version=INDICATOR_METHOD_VERSION,
            description="Per-frame detection count of the last sampled frame.",
        ),
        detection_sum_over_sampled_frames=IndicatorValue(
            value=total_detections,
            unit="detections summed over sampled frames",
            method_version=INDICATOR_METHOD_VERSION,
            description="Sum of per-frame detections over the sampled frames. A vehicle visible in several sampled frames is counted once per frame, so this is not a vehicle count.",
        ),
        detection_sum_by_class=IndicatorValue(
            value=class_sums,
            unit="detections summed over sampled frames, per class",
            method_version=INDICATOR_METHOD_VERSION,
            description="Per-class sums of per-frame detections over the sampled frames (0 if a class is absent). Repeat-counted across frames, as detection_sum_over_sampled_frames.",
        ),
        class_mix=IndicatorValue(
            value=class_mix_values,
            unit="share of detections (0–1)",
            method_version=INDICATOR_METHOD_VERSION,
            description="Each class detection sum divided by the total detection sum, rounded to 4 dp. Null when there are no detections. Shares of repeat-counted detections.",
        ),
        density_pct=DensityIndicator(
            value=latest_frame.density_pct if latest_frame else None,
            unit="percent of saturation capacity K_sat",
            method_version=INDICATOR_METHOD_VERSION,
            description="vehicle_count / K_sat × 100, capped at 100, for the latest sampled frame (same value as summary.corridor_density_pct and the D term of Rt)",
            basis="latest_sampled_frame",
            saturation_capacity_k_sat=DEFAULT_SATURATION_CAPACITY,
        ),
        density_band=DensityBandIndicator(
            value=latest_frame.congestion_status if latest_frame else None,
            unit="category",
            method_version=INDICATOR_METHOD_VERSION,
            description="Band of the latest sampled frame from classify_congestion. The 40/70/85 % thresholds are unvalidated for Hyderabad and differ from the Rt tiers (35/67/85).",
            thresholds_pct=[40.0, 70.0, 85.0],
            validated=False,
        ),
        tracked_vehicle_estimate=TrackerEstimateIndicator(
            value=tracker.total_unique_vehicles,
            unit="IoU tracks created",
            method_version=INDICATOR_METHOD_VERSION,
            description="Number of tracks created by the IoU tracker. This is NOT a count of unique vehicles: one vehicle can be split into several tracks, and occluded vehicles can merge.",
            label="IoU tracker estimate — not validated",
            validated=False,
            method="Greedy IoU matching (iou_threshold 0.25). A track is dropped once it has been unmatched for more than 4 consecutive sampled frames (max_missed_frames=4). Run on sampled frames only (every frame_interval-th frame), so one vehicle can be split into several tracks.",
        ),
        method=IndicatorMethod(
            method_version=INDICATOR_METHOD_VERSION,
            frame_interval=frame_interval,
            frames_processed=frames_processed,
            vehicle_classes_coco={str(cid): name for cid, name in VEHICLE_CLASS_NAMES.items()},
            saturation_capacity_k_sat=DEFAULT_SATURATION_CAPACITY,
        ),
    )

    logger.info(
        "Detection done | frames_processed=%d total_detections=%d unique=%d line_crossings=%d elapsed=%.2fs",
        frames_processed, total_detections, tracker.total_unique_vehicles, tracker.total_line_crossings, elapsed_sec,
    )

    response = DetectResponse(
        source=path.name,
        total_frames_in_video=total_frames_in_video,
        frames_processed=frames_processed,
        frame_interval=frame_interval,
        processing_time_sec=elapsed_sec,
        summary=summary,
        indicators=indicators,
        frames=frame_results,
        traffic_counting=_traffic_counting(
            signal_frames, signal_tracker, signal_hits, frame_width, frame_height,
            min(total_frames_in_video, frames_processed * frame_interval) / fps, signal_model_name,
        ),
    )

    # Save to detection_output.json
    if save_output:
        output_file = Path(__file__).parent / "detection_output.json"
        try:
            with open(output_file, "w", encoding="utf-8") as f:
                json.dump(response.model_dump(), f, indent=2)
            logger.info("Saved detection and tracking output to '%s'", output_file)
        except Exception as exc:
            logger.warning("Could not save detection_output.json: %s", exc)

    return response


if __name__ == "__main__":
    import argparse
    import sys

    parser = argparse.ArgumentParser(description="Live OpenCV + YOLOv8 Vehicle Detector")
    parser.add_argument("video_path", nargs="?", default=None, help="Path to video file (.mp4, .avi)")
    parser.add_argument("--interval", type=int, default=5, help="Frame sample interval (default: 5)")
    parser.add_argument("--max-frames", type=int, default=30, help="Max frames to process (default: 30)")
    parser.add_argument("--conf", type=float, default=0.25, help="Confidence threshold (default: 0.25)")
    args = parser.parse_args()

    if not args.video_path:
        print(json.dumps({"error": "Video path argument required. Usage: python detector.py <video_path>"}))
        sys.exit(1)

    result = run_detection(
        video_path=args.video_path,
        frame_interval=args.interval,
        max_frames=args.max_frames,
        confidence=args.conf,
        save_output=True
    )
    print(json.dumps(result.model_dump(), indent=2))
