# scripts/make_synthetic_clip.py
#
# T7.6 helper for scripts/e2e-smoke.mjs. Writes a few seconds of simple moving shapes with cv2.VideoWriter
# (mp4v), the same way ai-service/tests/test_api_endpoints.py does. It is NOT real footage: no sample video is
# read or copied. A detector may find 0 vehicles in it, and the smoke test does not assume it will.
#
# After writing, every frame is read back. The run fails (non-zero exit, message on stderr) if the readable frame
# count differs from FRAMES or any frame is not WIDTH x HEIGHT x 3.
#
# Usage (run with the ai-service interpreter):
#   ai-service/.venv/Scripts/python.exe scripts/make_synthetic_clip.py <output.mp4>
# Exit code 0 when the clip was written and every frame reads back as expected; non-zero otherwise.

import sys
from pathlib import Path

import cv2
import numpy as np

WIDTH, HEIGHT, FPS, FRAMES = 320, 240, 10, 50


def main(argv):
    if len(argv) != 2:
        print("usage: make_synthetic_clip.py <output.mp4>", file=sys.stderr)
        return 2
    out = Path(argv[1])
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*"mp4v"), FPS, (WIDTH, HEIGHT))
    if not writer.isOpened():
        writer.release()
        print("OpenCV could not open an mp4v writer on this machine", file=sys.stderr)
        return 1
    for i in range(FRAMES):
        frame = np.full((HEIGHT, WIDTH, 3), 90, dtype=np.uint8)  # plain grey background
        x = 10 + i * 5
        cv2.rectangle(frame, (x, 150), (x + 60, 180), (30, 160, 230), -1)  # moving block
        cv2.circle(frame, (300 - i * 4, 60), 12, (200, 200, 50), -1)  # moving disc
        writer.write(frame)
    writer.release()

    probe = cv2.VideoCapture(str(out))
    if not probe.isOpened():
        probe.release()
        print(f"written clip is not readable: {out}", file=sys.stderr)
        return 1

    count = 0
    bad_frame = None
    try:
        # Read one frame past FRAMES at most, so a clip that is too long is caught without reading all of it.
        while count <= FRAMES:
            ok, frame = probe.read()
            if not ok:
                break
            count += 1
            if bad_frame is None and frame.shape != (HEIGHT, WIDTH, 3):
                bad_frame = (count, frame.shape)
    finally:
        probe.release()

    if count != FRAMES:
        print(
            f"written clip has {count} readable frames, expected {FRAMES}: {out}",
            file=sys.stderr,
        )
        return 1
    if bad_frame is not None:
        print(
            f"frame {bad_frame[0]} has size {bad_frame[1]}, expected ({HEIGHT}, {WIDTH}, 3): {out}",
            file=sys.stderr,
        )
        return 1
    print(f"wrote synthetic clip: {FRAMES} frames, {WIDTH}x{HEIGHT}, {FPS} fps")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
