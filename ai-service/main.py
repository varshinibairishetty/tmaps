# ai-service/main.py
#
# FastAPI application — RoadSense AI Vision Service.
# Provides YOLOv8 + OpenCV video analysis and multi-object tracking.
# (The UK STATS19 XGBoost severity model was removed in T1.8.)

import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from config import (
    ALLOWED_EXTENSIONS,
    DEFAULT_VIDEO_PATH,
    MAX_UPLOAD_BYTES,
    MODEL_NAME,
    SAMPLE_VIDEO_DIR,
    UPLOAD_DIR,
    VIDEOS_DIR,
)
from detector import ModelUnavailableError, get_model, get_signal_model, is_model_loaded, run_detection
from schemas import (
    DetectRequest,
    DetectResponse,
    HealthResponse,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-8s  %(name)s — %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger(__name__)

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Module-level names kept for existing code and tests (they may monkeypatch
# main.UPLOAD_DIR). Values come from config.py (T3.3).
LOCAL_VIDEOS_DIR = VIDEOS_DIR
FALLBACK_VIDEOS_DIR = SAMPLE_VIDEO_DIR


def get_active_videos_dir() -> Path:
    if LOCAL_VIDEOS_DIR.exists():
        return LOCAL_VIDEOS_DIR
    return FALLBACK_VIDEOS_DIR


def scan_local_videos():
    vdir = get_active_videos_dir()
    if not vdir.exists():
        vdir.mkdir(parents=True, exist_ok=True)
    return sorted([
        f.name for f in vdir.iterdir()
        if f.is_file() and f.suffix.lower() in ALLOWED_EXTENSIONS
    ])


def _resolve_safe_video_path(raw_path: str) -> Path:
    """Resolve and validate a video path inside the allowed roots only.

    Allowed roots: videos/, ai-service/uploads/, ai-service/sample_video/.
    The project root is not allowed. Anything outside them gets a generic 403.
    """
    candidate = Path(raw_path)
    if not candidate.is_absolute():
        for base in [get_active_videos_dir(), FALLBACK_VIDEOS_DIR, UPLOAD_DIR]:
            joined = (base / candidate).resolve()
            if joined.exists():
                candidate = joined
                break
        else:
            # Not found in any allowed directory: resolve the full relative path
            # against the active videos dir, so traversal (../) is still checked.
            candidate = (get_active_videos_dir() / candidate).resolve()
    else:
        candidate = candidate.resolve()

    allowed_roots = [
        LOCAL_VIDEOS_DIR.resolve(),
        FALLBACK_VIDEOS_DIR.resolve(),
        UPLOAD_DIR.resolve(),
    ]
    if not any(root == candidate or root in candidate.parents for root in allowed_roots):
        raise HTTPException(status_code=403, detail="Access to video paths outside the workspace is denied.")
    return candidate


def _has_valid_magic(header: bytes, ext: str) -> bool:
    """Check the container signature. mp4/mov: 'ftyp' at offset 4. avi: 'RIFF' at 0 and 'AVI ' at 8."""
    if ext in (".mp4", ".mov"):
        return len(header) >= 8 and header[4:8] == b"ftyp"
    if ext == ".avi":
        return len(header) >= 12 and header[0:4] == b"RIFF" and header[8:12] == b"AVI "
    return False


def _check_video_file(path: Path) -> None:
    """Raise 415 unless the extension is allowed and the first bytes match its container."""
    ext = path.suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported format '{ext}'. Allowed extensions: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )
    with open(path, "rb") as fh:
        header = fh.read(12)
    if not _has_valid_magic(header, ext):
        raise HTTPException(
            status_code=415,
            detail="File content does not match a supported video format (.mp4, .avi, .mov).",
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("=" * 60)
    logger.info("RoadSense AI Service — starting up")
    vfiles = scan_local_videos()
    logger.info("Scanned videos directory: %d files detected: %s", len(vfiles), vfiles)
    logger.info("Loading YOLO model into memory …")
    try:
        get_model()
        logger.info("YOLO model ready.")
        logger.info("Traffic-signal model: %s", get_signal_model()[1])
    except ModelUnavailableError as exc:
        logger.error("%s — starting in degraded mode; /detect will return 503.", exc)
    logger.info("API docs available at: http://localhost:8000/docs")
    logger.info("=" * 60)

    yield

    logger.info("Server shutting down. Goodbye.")


app = FastAPI(
    title="RoadSense AI — Vision Service",
    description=(
        "**RoadSense AI Vision Service.**  \n"
        "Runs YOLOv8 + OpenCV traffic video analysis with IoU/centroid tracking."
    ),
    version="1.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5000"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


@app.get("/", summary="Welcome / service info")
def root():
    return {
        "service": "RoadSense AI — Vision Service",
        "version": "1.1.0",
        "docs": "http://localhost:8000/docs",
        "routes": {
            "GET  /health": "Service status and YOLO model state",
            "POST /detect": "Run detection on a video path inside the allowed folders (called by the backend)",
        },
    }


@app.get(
    "/health",
    response_model=HealthResponse,
    summary="Health check for service and ML model readiness",
)
def health():
    output_path = os.path.join(os.path.dirname(__file__), "detection_output.json")
    sample_video_exists = os.path.exists(str(DEFAULT_VIDEO_PATH))
    detection_output_exists = os.path.exists(output_path)
    model_loaded = is_model_loaded()

    status = "ok" if model_loaded else "degraded"

    return HealthResponse(
        status=status,
        model_loaded=model_loaded,
        model_name=Path(MODEL_NAME).name,
        service="RoadSense AI — Vision Service v1.1.0",
        note="Computer vision and multi-object tracking engine.",
        timestamp=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        checks={
            "model": {
                "name": Path(MODEL_NAME).name,
                "loaded": model_loaded,
                "target_classes": ["car", "truck", "bus", "motorcycle"],
            },
            "filesystem": {
                "sample_video_filename": Path(DEFAULT_VIDEO_PATH).name,
                "sample_video_accessible": sample_video_exists,
                "detection_output_accessible": detection_output_exists,
            },
        },
    )


@app.post(
    "/detect",
    response_model=DetectResponse,
    summary="Run detection on a video file you specify",
)
def detect(request: DetectRequest):
    resolved = _resolve_safe_video_path(request.video_path)
    if not resolved.exists():
        raise HTTPException(status_code=404, detail="Video file not found.")
    _check_video_file(resolved)
    logger.info(
        "POST /detect  →  path='%s'  interval=%d  max=%d  conf=%.2f",
        resolved,
        request.frame_interval,
        request.max_frames,
        request.confidence,
    )

    try:
        return run_detection(
            video_path=str(resolved),
            frame_interval=request.frame_interval,
            max_frames=request.max_frames,
            confidence=request.confidence,
        )
    except ModelUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except Exception as exc:
        logger.exception("Unexpected error in POST /detect")
        raise HTTPException(status_code=500, detail=f"Detection failed: {exc}")
