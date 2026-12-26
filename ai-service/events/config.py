# ai-service/events/config.py
#
# Settings for the M1 event-feature extraction (D68, D70).
# FEATURE_COLUMNS is the one ordered list used by extraction, and later by training
# and inference. Changing it requires a new FEATURE_SCHEMA_VERSION.

FEATURE_SCHEMA_VERSION = "rs-event-features-v1"

# Segment length in seconds. PROVISIONAL (D68): to be fixed only after a dataset's
# annotations have been inspected. It is a setting, not a result.
SEGMENT_SECONDS = 3.0

# Frames sampled per second of video (the effective rate is fps / round(fps / SAMPLE_FPS)).
SAMPLE_FPS = 2.0

# A segment with fewer sampled frames than this is unable_to_assess (not scored).
MIN_FRAMES_PER_SEGMENT = 4

# COCO vehicle class ids, the same set as ai-service/config.py VEHICLE_CLASS_IDS
# (2 car, 3 motorcycle, 5 bus, 7 truck). Tests assert that the two sets are equal.
VEHICLE_CLASS_IDS = (2, 3, 5, 7)
VEHICLE_CLASS_NAMES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}

# Tracker settings, identical to detector.run_detection (reused by import, not edited).
TRACKER_IOU_THRESHOLD = 0.25
TRACKER_MAX_MISSED_FRAMES = 4
TRACKER_TRIPWIRE_Y_RATIO = 0.55

# Tracker convention: track_id 0 means the detection had no track.
UNTRACKED_ID = 0

STATUS_OK = "ok"
STATUS_UNABLE = "unable_to_assess"

# Columns written before the feature columns in the features CSV.
META_COLUMNS = ["source_video_id", "start_s", "end_s", "label", "status", "reason"]

# Ordered feature columns. Names avoid "speed", "collision" and "near_miss" on purpose.
FEATURE_COLUMNS = [
    "n_sampled_frames",
    "has_detections",
    "frames_with_detections_ratio",
    "count_mean",
    "count_std",
    "count_min",
    "count_max",
    "count_first_to_last_change",
    "count_max_frame_change",
    "share_car",
    "share_motorcycle",
    "share_bus",
    "share_truck",
    "mean_confidence",
    "box_overlap_iou_mean",
    "box_overlap_iou_max",
    "pixel_motion_mean",
    "pixel_motion_max",
    "pixel_motion_max_drop",
    "track_count",
    "track_continuity_mean",
]
