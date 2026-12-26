# ai-service/schemas.py
#
# Pydantic data models — define the exact shape of every JSON object
# this service sends and receives.

from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


# ─── Bounding box ────────────────────────────────────────────────────────
class BoundingBox(BaseModel):
    """
    The rectangle that surrounds a detected vehicle in the frame.
    All values are pixel coordinates (top-left origin).
    """
    x1: int = Field(description="Left edge, in pixels")
    y1: int = Field(description="Top edge, in pixels")
    x2: int = Field(description="Right edge, in pixels")
    y2: int = Field(description="Bottom edge, in pixels")


# ─── Centroid ─────────────────────────────────────────────────────────────
class Point(BaseModel):
    x: int = Field(description="X coordinate")
    y: int = Field(description="Y coordinate")


# ─── One detected vehicle ─────────────────────────────────────────────────
class VehicleDetection(BaseModel):
    """A single vehicle that YOLO found and multi-object tracker associated."""
    vehicle_class:    str           = Field(description="Type: car | truck | bus | motorcycle")
    confidence:       float         = Field(ge=0.0, le=1.0, description="YOLO confidence 0.0–1.0")
    bbox:             BoundingBox
    track_id:         Optional[int] = Field(default=None, description="Persistent tracking ID")
    direction:        Optional[str] = Field(default=None, description="inbound | outbound | stationary")
    centroid:         Optional[Point] = None
    crossed_tripwire: Optional[bool] = Field(default=False, description="Whether vehicle crossed the counting line")


# ─── All detections for one frame ─────────────────────────────────────────
class FrameResult(BaseModel):
    """Every vehicle detected in a single video frame with traffic density metrics."""
    frame_index:             int                    = Field(description="Frame number (0-based) in the video")
    timestamp_sec:           float                  = Field(description="Position in the video, in seconds")
    vehicle_count:           int                    = Field(description="Instantaneous vehicles found in frame (V_t)")
    vehicles:                List[VehicleDetection]
    active_tracks_count:     Optional[int]          = Field(default=0, description="Active persistent tracks")
    unique_vehicles_so_far:  Optional[int]          = Field(default=0, description="Deprecated (kept for compatibility): IoU tracker estimate up to this frame — not validated; not a count of unique vehicles. Use indicators.tracked_vehicle_estimate.")
    total_line_crossings:    Optional[int]          = Field(default=0, description="Cumulative tripwire crossings")
    density_pct:             Optional[float]        = Field(default=0.0, description="Corridor saturation % (K_sat=25)")
    congestion_status:       Optional[str]          = Field(default="Free Flow", description="Free Flow | Moderate | Congested | Severe Bottleneck")
    level_of_service:        Optional[str]          = Field(default="A/B", description="Legacy density-band label (unvalidated 40/70/85 % thresholds); not a municipal Level of Service.")


# ─── POST /detect  request body ───────────────────────────────────────────
class DetectRequest(BaseModel):
    """
    JSON body the caller sends to POST /detect.
    """
    video_path:     str   = Field(description="Absolute or relative path to the .mp4/.avi file")
    frame_interval: int   = Field(default=5,    ge=1,   description="Process every Nth frame")
    max_frames:     int   = Field(default=30,   ge=1, le=200, description="Max frames to process")
    confidence:     float = Field(default=0.40, ge=0.1, le=1.0, description="Min confidence threshold")


# ─── Indicators (T3.2) ────────────────────────────────────────────────────
# Every indicator carries its unit and method_version. A value is null when its
# input is missing; no default is substituted.
class IndicatorValue(BaseModel):
    """One indicator: value, unit, method version and meaning."""
    value:          Optional[Any] = Field(description="Computed value; null when the input is missing")
    unit:           str           = Field(description="Unit of the value")
    method_version: str           = Field(description="Indicator method version (INDICATOR_METHOD_VERSION)")
    description:    str           = Field(description="What the value means and what it does not mean")


class DensityIndicator(IndicatorValue):
    """Corridor saturation percentage (K_sat basis)."""
    basis:                     str = Field(description="Frame the density is computed from")
    saturation_capacity_k_sat: int = Field(description="K_sat used as the denominator")


class DensityBandIndicator(IndicatorValue):
    """Legacy congestion band label. Thresholds are unvalidated for Hyderabad."""
    thresholds_pct: List[float] = Field(description="Band boundaries in percent")
    validated:      bool        = Field(description="False: the bands are not validated")


class TrackerEstimateIndicator(IndicatorValue):
    """IoU tracker count. Not a count of unique vehicles."""
    label:     str  = Field(description="Mandatory label for the tracker estimate")
    validated: bool = Field(description="False: the tracker is not validated")
    method:    str  = Field(description="How the tracker estimate was produced")


class IndicatorMethod(BaseModel):
    """Method metadata for the indicators in this response."""
    method_version:            str             = Field(description="Indicator method version")
    frame_interval:            int             = Field(description="Every Nth frame was sampled")
    frames_processed:          int             = Field(description="Sampled frames the model ran on")
    vehicle_classes_coco:      Dict[str, str]  = Field(description="COCO class id to name (2, 3, 5, 7)")
    saturation_capacity_k_sat: int             = Field(description="K_sat used for density_pct")


class Indicators(BaseModel):
    """Indicator block added in T3.2. The legacy summary fields remain for compatibility."""
    mean_vehicles_per_sampled_frame: IndicatorValue
    peak_vehicles_in_frame:          IndicatorValue
    latest_vehicles_in_frame:        IndicatorValue
    detection_sum_over_sampled_frames: IndicatorValue
    detection_sum_by_class:          IndicatorValue
    class_mix:                       IndicatorValue
    density_pct:                     DensityIndicator
    density_band:                    DensityBandIndicator
    tracked_vehicle_estimate:        TrackerEstimateIndicator
    method:                          IndicatorMethod


# ─── POST /detect  response ────────────────────────────────────────────────
class DetectResponse(BaseModel):
    """
    Full JSON result returned by POST /detect and GET /detect/sample.
    Contains a top-level summary, tracking analytics, and a per-frame breakdown.
    """
    source:                str               # video filename
    total_frames_in_video: int               # total frames in the file (not all processed)
    frames_processed:      int               # how many frames YOLO actually ran on
    frame_interval:        int               # every Nth frame was selected
    processing_time_sec:   float             # wall-clock seconds the detection took
    summary:               Dict[str, Any]    # totals and tracking analytics across all frames (legacy fields deprecated, see indicators)
    indicators:            Optional[Indicators] = None  # T3.2 indicator block with units and method_version
    frames:                List[FrameResult] # per-frame breakdown
    traffic_counting:      Optional[Dict[str, Any]] = None  # boxes and counts for the traffic signal (see detector._traffic_counting)


# ─── GET /health  response ─────────────────────────────────────────────────
class HealthResponse(BaseModel):
    """Service health status returned by GET /health."""
    status:       str
    model_loaded: bool
    model_name:   str
    service:      str
    note:         Optional[str] = None
    timestamp:    Optional[str] = None
    checks:       Optional[Dict[str, Any]] = None
