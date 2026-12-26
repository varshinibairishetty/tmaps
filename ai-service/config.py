# ai-service/config.py
#
# Central configuration for the RoadSense AI Vision & ML service.

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent

# ── Model ────────────────────────────────────────────────────────────────
_LOCAL_YOLO_WEIGHTS = BASE_DIR / "yolov8n.pt"
MODEL_NAME = str(_LOCAL_YOLO_WEIGHTS) if _LOCAL_YOLO_WEIGHTS.exists() else "yolov8n.pt"

# Minimum confidence score (0.0–1.0) to accept a detection.
CONFIDENCE_THRESHOLD = 0.40

# The traffic signal uses its own YOLO run: a lower limit and a larger image. YOLO shrinks every frame to the
# image size first; at the usual 640, vehicles in tall or wide-angle videos become too small to find.
# It also uses a stronger model. On 12 hand-marked frames (233 vehicles) at 0.25 and 1280, YOLOv8n found 61 %
# and YOLOv8m 77 %. This is a small check, not a validated accuracy (docs/TESTING_REPORT.md, SG3).
# YOLOv8m is about 6 times slower, so it runs on every SIGNAL_FRAME_STEP-th sampled frame. On every sampled
# frame, a long video took over 300 s, the limit for one analysis (AI_TIMEOUT_MS in the backend).
# Density and risk keep their own run (CONFIDENCE_THRESHOLD, size 640), so their results do not change.
SIGNAL_COUNT_CONFIDENCE = 0.25
SIGNAL_IMAGE_SIZE = 1280
SIGNAL_FRAME_STEP = 3
SIGNAL_WEIGHTS = BASE_DIR / "yolov8m.pt"  # if missing, the signal uses MODEL_NAME; the result names the model used

# ── COCO vehicle class IDs ───────────────────────────────────────────────
# COCO IDs:  2=car  3=motorcycle  5=bus  7=truck
VEHICLE_CLASS_IDS = {2, 3, 5, 7}

VEHICLE_CLASS_NAMES = {
    2: "car",
    3: "motorcycle",
    5: "bus",
    7: "truck",
}

# ── Video processing ──────────────────────────────────────────────────────
FRAME_INTERVAL = 5
MAX_FRAMES = 30
MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB cap

# ── Workspace paths and upload rules (T3.3) ───────────────────────────────
# The only directories the API may read video from. The project root is NOT
# an allowed root.
VIDEOS_DIR = PROJECT_ROOT / "videos"
SAMPLE_VIDEO_DIR = BASE_DIR / "sample_video"
UPLOAD_DIR = BASE_DIR / "uploads"
# Allowed video extensions (lower-case). Content is also checked by magic bytes.
ALLOWED_EXTENSIONS = {".mp4", ".avi", ".mov"}

# ── Default video path ────────────────────────────────────────────────────
def resolve_default_video_path() -> Path:
    candidates = [
        BASE_DIR / "sample_video" / "traffic-sample v2.mp4",
        BASE_DIR / "sample_video" / "traffic-sample.mp4",
    ]
    for candidate in candidates:
        if candidate.exists():
            return candidate
    videos_dir = PROJECT_ROOT / "videos"
    if videos_dir.exists():
        mp4s = sorted(videos_dir.glob("*.mp4"))
        if mp4s:
            return mp4s[0]
    return candidates[0]  # same fallback path as before the C1 removal (traffic-sample v2.mp4)


DEFAULT_VIDEO_PATH = resolve_default_video_path()
