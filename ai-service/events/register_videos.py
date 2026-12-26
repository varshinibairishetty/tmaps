# ai-service/events/register_videos.py
#
# M2b — Video intake register (System A data preparation).
#
# Run from ai-service/ (module form, so that the top-level `config` and the `events`
# package resolve):
#   .\.venv\Scripts\python.exe -m events.register_videos --manifest <dataset_manifest.json> --videos <folder> --out <register basename> [--overwrite]
#
# Writes two files, <out>.json and <out>.csv:
#   <out>.json  the dataset block (copied from the manifest), run info and counts
#   <out>.csv   one row per file found under --videos (recursive, sorted by relative path)
#
# Read-only on --videos: nothing there is moved, renamed, modified or deleted, and no
# output may be written inside that folder. Each video is opened with OpenCV only to
# check that it opens and that one frame decodes; no full decode is done.
#
# Labels are copied only from the dataset's own annotation file, and only when the
# manifest names annotation_file, annotation_key_column and annotation_label_column.
# They are never inferred from folder or file names.
#
# Exit codes: 0 = register written; 2 = refused (bad arguments, invalid or incomplete
# manifest, missing annotation file, output that would overwrite or sit in --videos).

import argparse
import csv
import json
import math
import os
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional, Sequence

import cv2

from config import ALLOWED_EXTENSIONS
from events.extract import has_valid_magic, sha256_file

REGISTER_SCHEMA_VERSION = "rs-video-register-v1"
REQUIRED_MANIFEST_FIELDS = ("dataset_id", "licence_or_permission", "permitted_uses", "source_url", "access_route")
ANNOTATION_FIELDS = ("annotation_file", "annotation_key_column", "annotation_label_column")
NOT_VIDEO_REASON = "not an allowed video type"
MAGIC_REASON = "file content does not match its extension (magic bytes)"
LABEL_NONE = "none"
LABEL_AMBIGUOUS = "ambiguous"
CSV_COLUMNS = [
    "relative_path", "size_bytes", "sha256", "extension", "magic_ok", "opens", "reason",
    "fps", "frame_count", "duration_s", "width", "height",
    "label", "label_source", "label_match",
]
_CODE_FILE = Path(__file__).resolve()


class RegisterRefused(Exception):
    """The request is refused before anything is written (CLI exit code 2)."""


@dataclass
class LabelIndex:
    path: Path
    sha256: str
    key_column: str
    label_column: str
    by_key: dict[str, list[str]]
    annotation_rows: int
    blank_key_rows: int


# ── Manifest and annotations ─────────────────────────────────────────────────
def _is_blank(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return value.strip() == ""
    if isinstance(value, (list, dict)):
        return len(value) == 0
    return False


def load_manifest(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise RegisterRefused(f"manifest not found: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise RegisterRefused(f"manifest is not readable JSON: {exc}")
    if not isinstance(data, dict):
        raise RegisterRefused("manifest must be a JSON object")
    missing = [f for f in REQUIRED_MANIFEST_FIELDS if _is_blank(data.get(f))]
    if missing:
        raise RegisterRefused("manifest is missing required field(s): " + ", ".join(missing))
    return data


def load_annotations(manifest: dict[str, Any], manifest_dir: Path) -> Optional[LabelIndex]:
    """Labels are used only when all three annotation fields are present (otherwise none)."""
    present = [f for f in ANNOTATION_FIELDS if not _is_blank(manifest.get(f))]
    if not present:
        return None
    absent = [f for f in ANNOTATION_FIELDS if f not in present]
    if absent:
        raise RegisterRefused(
            "labels need annotation_file, annotation_key_column and annotation_label_column together; "
            "missing: " + ", ".join(absent)
        )
    ann_path = Path(str(manifest["annotation_file"]))
    if not ann_path.is_absolute():
        ann_path = manifest_dir / ann_path  # relative to the manifest's folder
    if not ann_path.is_file():
        raise RegisterRefused(f"annotation file not found: {ann_path}")
    key_col = str(manifest["annotation_key_column"])
    label_col = str(manifest["annotation_label_column"])
    try:
        with open(ann_path, newline="", encoding="utf-8-sig") as fh:
            reader = csv.DictReader(fh)
            header = reader.fieldnames or []
            rows = list(reader)
    except (OSError, UnicodeDecodeError, csv.Error) as exc:
        raise RegisterRefused(f"annotation file is not readable CSV: {exc}")
    missing_cols = [c for c in (key_col, label_col) if c not in header]
    if missing_cols:
        raise RegisterRefused("annotation file has no column(s): " + ", ".join(missing_cols))

    by_key: dict[str, list[str]] = {}
    blank = 0
    for row in rows:
        # Keys are matched after trimming spaces and using "/" separators. Labels are never changed.
        key = str(row.get(key_col) or "").strip().replace("\\", "/")
        if key == "":
            blank += 1
            continue
        label = row.get(label_col)
        by_key.setdefault(key, []).append("" if label is None else label)
    return LabelIndex(
        path=ann_path, sha256=sha256_file(ann_path), key_column=key_col, label_column=label_col,
        by_key=by_key, annotation_rows=len(rows), blank_key_rows=blank,
    )


def _label_for(relpath: str, name: str, index: Optional[LabelIndex]) -> tuple[str, str, str]:
    """Return (label, label_source, label_match). Relative path is tried first, then file name."""
    if index is None:
        return "", LABEL_NONE, ""
    if relpath in index.by_key:
        match, labels = "relative_path", index.by_key[relpath]
    elif name in index.by_key:
        match, labels = "file_name", index.by_key[name]
    else:
        return "", LABEL_NONE, ""
    distinct = list(dict.fromkeys(labels))
    if len(distinct) != 1:  # conflicting labels for one file: never pick one
        return "", LABEL_AMBIGUOUS, match
    return distinct[0], index.label_column, match


# ── Folder scan and per-file probe ───────────────────────────────────────────
def scan_folder(root: Path) -> tuple[list[tuple[str, Path]], list[dict[str, str]]]:
    """Recursive file list sorted by relative path. Entries that cannot be read are returned
    in `skipped`, never dropped silently. Symlinked directories are not followed."""
    files: list[tuple[str, Path]] = []
    skipped: list[dict[str, str]] = []

    def on_error(exc: OSError) -> None:
        bad = Path(getattr(exc, "filename", None) or root)
        try:
            rel = bad.relative_to(root).as_posix()
        except ValueError:
            rel = str(bad.name)
        skipped.append({"relative_path": rel, "reason": f"directory could not be read: {exc.strerror or exc}"})

    for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=on_error):
        here = Path(dirpath)
        for d in dirnames:
            if (here / d).is_symlink():
                skipped.append({"relative_path": (here / d).relative_to(root).as_posix(),
                                "reason": "symlinked directory not followed"})
        for f in filenames:
            p = here / f
            files.append((p.relative_to(root).as_posix(), p))
    files.sort(key=lambda t: t[0])
    skipped.sort(key=lambda s: s["relative_path"])
    return files, skipped


def _probe_opencv(path: Path, row: dict[str, Any]) -> None:
    """Open with OpenCV, check fps, frame count and size, and read one frame. Releases in finally."""
    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened():
            row["reason"] = "OpenCV could not open the file (corrupt or unsupported)"
            return
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        n_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        row["fps"] = round(fps, 4) if math.isfinite(fps) else None
        row["frame_count"] = n_frames
        row["width"] = width
        row["height"] = height
        if not (math.isfinite(fps) and fps > 0):
            row["reason"] = f"no usable frame rate (fps={fps})"
            return
        if n_frames <= 0:
            row["reason"] = f"frame count is not positive ({n_frames})"
            return
        if width <= 0 or height <= 0:
            row["reason"] = f"invalid frame size {width}x{height}"
            return
        ok, _frame = cap.read()  # one frame only, to confirm decodability
        if not ok:
            row["reason"] = "OpenCV could not decode the first frame"
            return
        row["duration_s"] = round(n_frames / fps, 4)
        row["opens"] = True
    except Exception as exc:  # a bad file is recorded with its error, never dropped
        row["reason"] = f"OpenCV error: {exc}"
    finally:
        cap.release()


def probe_file(path: Path, relpath: str) -> dict[str, Any]:
    ext = path.suffix.lower()
    row: dict[str, Any] = {
        "relative_path": relpath, "size_bytes": None, "sha256": None, "extension": ext,
        "magic_ok": None, "opens": False, "reason": "",
        "fps": None, "frame_count": None, "duration_s": None, "width": None, "height": None,
    }
    try:
        row["size_bytes"] = path.stat().st_size
        row["sha256"] = sha256_file(path)
        with open(path, "rb") as fh:
            header = fh.read(12)
    except OSError as exc:
        row["reason"] = f"could not read file: {exc.strerror or exc}"
        return row
    if ext not in ALLOWED_EXTENSIONS:
        row["reason"] = NOT_VIDEO_REASON  # magic_ok stays null: the check does not apply
        return row
    row["magic_ok"] = has_valid_magic(header, ext)
    if not row["magic_ok"]:
        row["reason"] = MAGIC_REASON
        return row
    _probe_opencv(path, row)
    return row


# ── Output ───────────────────────────────────────────────────────────────────
def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        return repr(round(value, 6))
    return str(value)


def write_csv(rows: list[dict[str, Any]], path: Path) -> None:
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        for row in rows:
            writer.writerow({col: _cell(row.get(col)) for col in CSV_COLUMNS})


def _output_paths(out_base: Path, videos_root: Path, protected: Sequence[Path], overwrite: bool) -> tuple[Path, Path]:
    if out_base.name in ("", ".", "..") or out_base.suffix.lower() in (".json", ".csv"):
        raise RegisterRefused("--out is a basename: give it without .json or .csv (both files are written)")
    resolved = out_base.resolve()
    if resolved == videos_root or videos_root in resolved.parents:
        raise RegisterRefused("--out must not be inside the videos folder (that folder is read-only)")
    json_path = out_base.with_name(out_base.name + ".json")
    csv_path = out_base.with_name(out_base.name + ".csv")
    for target in (json_path, csv_path):
        if target.resolve() in protected:
            raise RegisterRefused(f"--out would overwrite an input file: {target}")
    existing = [str(p) for p in (json_path, csv_path) if p.exists()]
    if existing and not overwrite:
        raise RegisterRefused("output already exists (use --overwrite to replace it): " + ", ".join(existing))
    return json_path, csv_path


# ── Entry point ──────────────────────────────────────────────────────────────
def register(manifest_path: Path, videos_root: Path, out_base: Path, overwrite: bool = False) -> dict[str, Any]:
    if not videos_root.is_dir():
        raise RegisterRefused(f"videos folder not found: {videos_root}")
    manifest = load_manifest(manifest_path)
    labels = load_annotations(manifest, manifest_path.resolve().parent)
    protected = [manifest_path.resolve()] + ([labels.path.resolve()] if labels else [])
    json_path, csv_path = _output_paths(out_base, videos_root.resolve(), protected, overwrite)

    files, skipped = scan_folder(videos_root)
    rows: list[dict[str, Any]] = []
    for relpath, path in files:
        row = probe_file(path, relpath)
        label, source, match = _label_for(relpath, relpath.rsplit("/", 1)[-1], labels)
        row.update({"label": label, "label_source": source, "label_match": match})
        rows.append(row)

    counts = {
        "files_total": len(rows),
        "allowed_video_type_files": sum(1 for r in rows if r["extension"] in ALLOWED_EXTENSIONS),
        "non_video_files": sum(1 for r in rows if r["extension"] not in ALLOWED_EXTENSIONS),
        "video_files_opened": sum(1 for r in rows if r["opens"]),
        "video_files_not_opened": sum(1 for r in rows if r["extension"] in ALLOWED_EXTENSIONS and not r["opens"]),
        "labels_copied": sum(1 for r in rows if r["label_source"] not in (LABEL_NONE, LABEL_AMBIGUOUS)),
        "labels_ambiguous": sum(1 for r in rows if r["label_source"] == LABEL_AMBIGUOUS),
        "labels_none": sum(1 for r in rows if r["label_source"] == LABEL_NONE),
        "skipped_entries": len(skipped),
    }
    doc = {
        "schema_version": REGISTER_SCHEMA_VERSION,
        "dataset": manifest,
        "run": {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "code_file": "events/register_videos.py",
            "code_file_sha256": sha256_file(_CODE_FILE),
            "manifest_file_name": manifest_path.name,
            "manifest_sha256": sha256_file(manifest_path),
            "videos_folder_name": videos_root.name,
            "videos_folder_access": "read-only: no file in this folder is moved, renamed, modified or deleted",
            "frame_check": "OpenCV opens each video, checks fps, frame count and size, reads one frame; no full decode",
            "opencv_version": cv2.__version__,
            "allowed_extensions": sorted(ALLOWED_EXTENSIONS),
            "sha256_algorithm": "sha256 of the whole file bytes",
            "labels": {
                "mode": "annotation_file" if labels else "not_configured",
                "annotation_file_name": labels.path.name if labels else None,
                "annotation_file_sha256": labels.sha256 if labels else None,
                "key_column": labels.key_column if labels else None,
                "label_column": labels.label_column if labels else None,
                "annotation_rows": labels.annotation_rows if labels else 0,
                "annotation_rows_blank_key": labels.blank_key_rows if labels else 0,
                "match_rule": "annotation key equals the file's relative path (\"/\" separators, trimmed) "
                              "first, else the file name; labels copied unchanged; never inferred from names",
            },
            "skipped_entries": skipped,
            "csv_columns": CSV_COLUMNS,
        },
        "counts": counts,
    }

    json_path.parent.mkdir(parents=True, exist_ok=True)
    write_csv(rows, csv_path)
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2, sort_keys=True, ensure_ascii=False)
        fh.write("\n")
    return {"json_path": json_path, "csv_path": csv_path, "counts": counts}


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m events.register_videos",
        description="Build a read-only video intake register (M2b) for a dataset folder. "
                    "Labels come only from the dataset's own annotation file named in the manifest.",
    )
    parser.add_argument("--manifest", type=Path, required=True, help="dataset manifest JSON (docs/DATASETS.md §4)")
    parser.add_argument("--videos", type=Path, required=True, help="folder of downloaded videos (read-only)")
    parser.add_argument("--out", type=Path, required=True,
                        help="register basename; writes <out>.json and <out>.csv")
    parser.add_argument("--overwrite", action="store_true", help="replace existing <out>.json / <out>.csv")
    args = parser.parse_args(argv)
    try:
        result = register(args.manifest, args.videos, args.out, overwrite=args.overwrite)
    except RegisterRefused as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return 2
    c = result["counts"]
    print(f"files={c['files_total']} video_files_opened={c['video_files_opened']} "
          f"video_files_not_opened={c['video_files_not_opened']} non_video={c['non_video_files']} "
          f"labels_copied={c['labels_copied']} -> {result['json_path']} , {result['csv_path']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
