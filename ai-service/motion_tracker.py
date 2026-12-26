# ai-service/motion_tracker.py
#
# Unique-vehicle ESTIMATE for the traffic-signal counts.
#
# Why a second tracker: tracker.py links boxes only when they overlap. Videos are sampled (every 5th frame),
# so a fast vehicle can move further than its own length between two samples. Its boxes then do not overlap,
# and one vehicle is counted again and again. This tracker also uses movement: it predicts where each vehicle
# should be next and accepts the closest box of a similar size.
#
# It never removes a box. The number of vehicles in a frame is the number of boxes, whatever happens here.
# The result is an estimate: hidden vehicles, very blurred ones and long gaps can still split or merge tracks.

import math
from typing import Dict, List, Sequence, Tuple

Box = Tuple[float, float, float, float]

MAX_MISSED = 3        # sampled frames a vehicle may be hidden before its track ends
MIN_HITS = 3          # a track is counted as a vehicle only after it was seen this many times
GATE_MOVING = 0.6     # allowed distance from the predicted place, in box sizes (movement known)
GATE_NEW = 1.2        # the same for a track seen only once (movement not known yet)
MAX_SIZE_RATIO = 1.8  # boxes whose sizes differ more than this are not the same vehicle


def _centre_size(box: Box) -> Tuple[float, float, float]:
    x1, y1, x2, y2 = box
    return (x1 + x2) / 2, (y1 + y2) / 2, max(1.0, math.sqrt(max(1.0, (x2 - x1) * (y2 - y1))))


class _Track:
    def __init__(self, track_id: int, box: Box):
        self.id = track_id
        self.x, self.y, self.size = _centre_size(box)
        self.vx = self.vy = 0.0  # movement per sampled frame, in pixels
        self.hits = 1
        self.missed = 0

    def update(self, box: Box) -> None:
        x, y, size = _centre_size(box)
        steps = self.missed + 1
        vx, vy = (x - self.x) / steps, (y - self.y) / steps
        keep = 0.0 if self.hits == 1 else 0.4
        self.vx, self.vy = keep * self.vx + (1 - keep) * vx, keep * self.vy + (1 - keep) * vy
        self.x, self.y, self.size = x, y, size
        self.hits += 1
        self.missed = 0


class MotionTracker:
    """Links boxes between sampled frames. update() returns one track id per box, in the same order."""

    def __init__(self) -> None:
        self._tracks: Dict[int, _Track] = {}
        self._next_id = 1
        self._counted = 0

    @property
    def unique_estimate(self) -> int:
        """Vehicles seen in at least MIN_HITS sampled frames."""
        return self._counted

    def _expected_move(self, track: _Track) -> Tuple[float, float, float]:
        """Predicted movement per sampled frame and the allowed error, both in pixels."""
        if track.hits > 1:
            return track.vx, track.vy, GATE_MOVING * track.size
        # Seen once: borrow the movement of the nearest vehicle that is already moving, scaled by size
        # (a vehicle that looks twice as large moves about twice as many pixels).
        known = [t for t in self._tracks.values() if t.hits > 2]
        if known:
            near = min(known, key=lambda t: math.hypot(t.x - track.x, t.y - track.y))
            if math.hypot(near.x - track.x, near.y - track.y) < 4 * track.size:
                scale = track.size / near.size
                return near.vx * scale, near.vy * scale, GATE_MOVING * 1.3 * track.size
        return 0.0, 0.0, GATE_NEW * track.size

    def update(self, boxes: Sequence[Box]) -> List[int]:
        places = [_centre_size(b) for b in boxes]
        pairs = []
        for track in self._tracks.values():
            vx, vy, gate = self._expected_move(track)
            steps = track.missed + 1
            px, py = track.x + vx * steps, track.y + vy * steps
            for i, (x, y, size) in enumerate(places):
                if max(size, track.size) / min(size, track.size) > MAX_SIZE_RATIO:
                    continue
                error = math.hypot(x - px, y - py)
                if error <= gate:
                    # Older tracks win a tie: they are better known.
                    pairs.append((error / gate, -track.hits, track.id, i))
        pairs.sort()

        ids = [0] * len(boxes)
        used = set()
        for _, _, track_id, i in pairs:
            if track_id in used or ids[i]:
                continue
            used.add(track_id)
            ids[i] = track_id
            track = self._tracks[track_id]
            track.update(boxes[i])
            if track.hits == MIN_HITS:
                self._counted += 1

        for track in list(self._tracks.values()):
            if track.id not in used:
                track.missed += 1
                if track.missed > MAX_MISSED:
                    del self._tracks[track.id]
        for i, box in enumerate(boxes):
            if not ids[i]:
                ids[i] = self._next_id
                self._tracks[self._next_id] = _Track(self._next_id, box)
                self._next_id += 1
        return ids
