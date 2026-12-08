"""File-backed local KovaaK run records.

Each run is stored as ``runs/{id}/meta.json``.  A simple counter file manages
auto-increment IDs.  The run record is deliberately separate from an Analysis
Session.
"""

from __future__ import annotations

import asyncio
import atexit
import json
import hashlib
import logging
import math
import os
import re
import shutil
import stat
import threading
import time
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Optional, TypeVar
from uuid import uuid4

from kovaak_tracker.csv_parser import parse_stats_csv
from kovaak_tracker.performance_parser import parse_performance_file
from kovaak_tracker.time_alignment import (
    TimeAlignmentError,
    resolve_time_window,
    resolve_time_window_stats_only,
)

from . import file_store
from .kovaak_ingest import (
    KovaaKFileDiscovery,
    NonRetryableIngestionError,
    RetryableIngestionError,
    normalize_kovaak_stem,
)
from .workspace import session_dir

log = logging.getLogger(__name__)


from .kovaak_snapshot_codec import (
    LEGACY_SNAPSHOT_VERSION,
    MAX_SNAPSHOT_BYTES,
    MAX_SNAPSHOT_POINTS,
    MAX_SNAPSHOT_SPAN_MS,
    SNAPSHOT_HEADER_SIZE,
    SNAPSHOT_MAGIC,
    SNAPSHOT_RECORD_SIZE,
    SNAPSHOT_SPAN_TOLERANCE_MS,
    SNAPSHOT_VERSION,
    SUPPORTED_BUTTON_MASK,
    SUPPORTED_SNAPSHOT_VERSIONS,
    _canonicalize_mouse_points,
    _decode_mouse_snapshot_bytes_with_version,
    _has_valid_mouse_snapshot_header,
    _validate_snapshot_points,
    count_mouse_snapshot_points_around_window,
    decode_mouse_snapshot_bytes,
    extract_mouse_snapshot_window,
    read_mouse_snapshot,
    read_mouse_snapshot_with_version,
    snapshot_bounds,
    write_mouse_snapshot,
)
from .kovaak_evidence_artifacts import (
    _file_fingerprint,
    _is_app_video_artifact,
    _managed_evidence_artifact,
    _managed_run_video_path,
    _quarantine_run_video_file,
    _resolve_evidence_relpath,
    _unlink_run_evidence_artifact,
    _video_receipt_path,
)
from .kovaak_run_projection import (
    _DROP_PUBLIC_VALUE,
    _SHA256_DIGEST,
    _canonical_time_window_from_run,
    _current_video_evidence,
    capture_window_mismatch,
    capture_window_relation,
    capture_trace_state,
    _is_absolute_path_or_file_uri,
    _path_like_key,
    _public_alignment,
    _public_stats_calibration,
    _public_string,
    _public_summary,
    _run_evidence_view,
    _sanitize_public_value,
    _source_ref,
    _source_revision_availability,
    _source_stat_availability,
    _summary_source,
    _trace_quality,
    _video_quality,
    derive_run_readiness,
    public_analysis_input_snapshot,
    public_kovaak_run,
)
STATS_PARSER_VERSION = "kovaak_stats.v2"
PERFORMANCE_PARSER_VERSION = "kovaak_performance.v2"
SCENARIO_IDENTITY_VERSION = "kovaak_scenario.v1"
ANALYSIS_INPUT_SNAPSHOT_VERSION = "analysis_input_snapshot.v3"
CANONICAL_TIME_WINDOW_VERSION = "canonical_time_window.v1"
_STRICT_IDENTIFIER = re.compile(r"^[A-Za-z0-9_-]+$")
_SCENARIO_DEFINITION_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,159}$")
_ERROR_CODE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
MAX_CAPTURE_WINDOW_MS = 300_000



_RUNS_DIR = "runs"
_COUNTER_PATH = "runs/_counter.json"
_RUN_ID_LOCK = threading.Lock()
_INGEST_LOCK = asyncio.Lock()
_EVIDENCE_TOMBSTONES = "runs/_evidence_tombstones.json"
_INCOMPLETE_TOMBSTONES = "runs/_incomplete_tombstones.json"
_DELETED_SOURCE_KEYS = "runs/_deleted_source_keys.json"

_RUN_META_CACHE: dict[int, tuple[tuple[int, int, int, int], dict]] = {}

_SESSION_LIGHT_CACHE: dict[str, tuple[tuple[int, int, int], tuple[object, object]]] = {}

_FILE_FINGERPRINT_CACHE: dict[str, tuple[tuple[int, int], dict[str, object]]] = {}


class _DirectorySnapshot:
    """Serve a snapshot only while Windows reports its directory unchanged."""

    def __init__(self, *, subtree: bool):
        self.subtree = subtree
        self.handle = None
        self.identity = None
        self.cache: dict = {}
        self.lock = threading.RLock()

    def invalidate(self):
        self.cache.clear()

    def close(self):
        if self.handle is not None:
            self.kernel.FindCloseChangeNotification(self.handle)
            self.handle = None
        self.invalidate()

    def poll(self, root: Path) -> bool:
        if os.name != "nt":
            return False
        import ctypes
        from ctypes import wintypes

        try:
            st = root.stat()
        except OSError:
            self.close()
            return False
        identity = (root, st.st_dev, st.st_ino)
        if self.handle is None or identity != self.identity:
            self.close()
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            first = kernel.FindFirstChangeNotificationW
            first.argtypes = (wintypes.LPCWSTR, wintypes.BOOL, wintypes.DWORD)
            first.restype = wintypes.HANDLE
            kernel.FindNextChangeNotification.argtypes = (wintypes.HANDLE,)
            kernel.FindCloseChangeNotification.argtypes = (wintypes.HANDLE,)
            kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
            # File/dir names, attributes, security, size and last write (not last access).
            handle = first(str(root), self.subtree, 0x11F)
            if handle == wintypes.HANDLE(-1).value:
                return False
            self.kernel, self.handle, self.identity = kernel, handle, identity
            return True
        state = self.kernel.WaitForSingleObject(self.handle, 0)
        if state == 258:  # WAIT_TIMEOUT: no changes since the last scan.
            return True
        self.invalidate()
        if state != 0 or not self.kernel.FindNextChangeNotification(self.handle):
            self.close()
            return False
        return True


_ALL_RUNS = object()
_VIDEO_REFS = object()
_RUN_DIRECTORY = _DirectorySnapshot(subtree=True)
_SESSION_DIRECTORY = _DirectorySnapshot(subtree=False)
atexit.register(_SESSION_DIRECTORY.close)
atexit.register(_RUN_DIRECTORY.close)


def _file_fingerprint_cached(path: Path) -> dict[str, object]:
    try:
        observed = path.stat()
    except OSError:
        _FILE_FINGERPRINT_CACHE.pop(str(path), None)
        raise
    fingerprint = (observed.st_size, observed.st_mtime_ns)
    cached = _FILE_FINGERPRINT_CACHE.get(str(path))
    if cached is not None and cached[0] == fingerprint:
        return cached[1]
    result = _file_fingerprint(path)
    _FILE_FINGERPRINT_CACHE[str(path)] = (fingerprint, result)
    return result

_STORAGE_LEDGER_VERSION = "run_storage_ledger.v1"
_STORAGE_LEDGER_KEY = "storage_ledger"
_LEDGER_VALIDATED_DIR_MTIME: dict[int, int] = {}
_ORPHAN_SPAN_CACHE: dict[str, tuple[tuple[int, int], list[tuple[Path, tuple[int, int]]]]] = {}


def _run_root(data_root: str | Path, run_id: int) -> Path:
    return Path(data_root) / "runs" / str(run_id)


def _run_dir_mtime_ns(run_id: int, data_root: str | Path) -> int | None:
    try:
        return os.stat(_run_root(data_root, run_id)).st_mtime_ns
    except OSError:
        return None


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _timestamp_to_wire_utc(value: object) -> object:
    if not isinstance(value, str):
        return value
    text = value.strip()
    if not text:
        return value
    if text.endswith("Z"):
        return text
    if " " in text and "T" not in text:
        return f"{text.replace(' ', 'T')}Z"
    if "T" in text:
        return f"{text}Z"
    return value


def _run_meta_path(run_id: int) -> str:
    return f"{_RUNS_DIR}/{run_id}/meta.json"


def _next_run_id() -> int:
    with _RUN_ID_LOCK:
        data = file_store.read_json(_COUNTER_PATH)
        if data is None:
            max_id = 0
            for p in file_store.list_subdirs(_RUNS_DIR):
                try:
                    max_id = max(max_id, int(p.name))
                except ValueError:
                    continue
            data = {"next_id": max_id + 1}
        next_id = int(data.get("next_id", 1))
        data["next_id"] = next_id + 1
        file_store.write_json(_COUNTER_PATH, data)
        return next_id


def _meta_fingerprint(st: os.stat_result) -> tuple[int, int, int, int]:
    return st.st_mtime_ns, st.st_size, st.st_ctime_ns, st.st_ino


def _run_fingerprint(rel: str) -> tuple[int, int, int, int] | None:
    try:
        return _meta_fingerprint((file_store.data_root() / rel).stat())
    except OSError:
        return None


def _load_run(run_id: int) -> Optional[dict]:
    rel = _run_meta_path(run_id)
    fingerprint = _run_fingerprint(rel)
    if fingerprint is None:
        _RUN_META_CACHE.pop(run_id, None)
        return None
    cached = _RUN_META_CACHE.get(run_id)
    if cached is not None and cached[0] == fingerprint:
        return dict(cached[1])
    data = file_store.read_json(rel)
    if data is None:
        return None
    _RUN_META_CACHE[run_id] = (fingerprint, data)
    return dict(data)


load_run = _load_run


def _save_run(run: dict) -> None:
    rel = _run_meta_path(run["id"])
    file_store.write_json(rel, run)
    with _RUN_DIRECTORY.lock:
        _RUN_DIRECTORY.invalidate()
    fingerprint = _run_fingerprint(rel)
    if fingerprint is None:
        _RUN_META_CACHE.pop(run["id"], None)
        return
    _RUN_META_CACHE[run["id"]] = (fingerprint, run)


def _all_runs(user_id: str | None = None) -> list[dict]:
    root = file_store.data_root() / _RUNS_DIR
    with _RUN_DIRECTORY.lock:
        watched = _RUN_DIRECTORY.poll(root)
        runs = _RUN_DIRECTORY.cache.get(_ALL_RUNS)
        if runs is None:
            runs, cacheable = _scan_runs(root, watched)
            if watched and cacheable:
                _RUN_DIRECTORY.cache[_ALL_RUNS] = runs
        return [dict(run) for run in runs if user_id is None or run.get("user_id") == user_id]


def _scan_runs(root: Path, watched: bool) -> tuple[list[dict], bool]:
    runs = []
    seen_ids: set[int] = set()
    cacheable = watched
    try:
        with os.scandir(root) as entries:
            directories = [entry for entry in entries if entry.name.isdecimal() and entry.is_dir()]
    except FileNotFoundError:
        directories = []
    for entry in directories:
        run_id = int(entry.name)
        rel = f"{_RUNS_DIR}/{entry.name}/meta.json"
        path = Path(entry.path) / "meta.json"
        try:
            st = path.stat()
            if watched:
                cacheable = cacheable and st.st_nlink == 1 and not (
                    entry.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                    or path.is_symlink()
                )
        except OSError:
            cacheable = False
            continue
        fingerprint = _meta_fingerprint(st)
        cached = _RUN_META_CACHE.get(run_id)
        # A subtree notification includes timestamp-preserving replacements.
        if watched or cached is None or cached[0] != fingerprint:
            try:
                data = file_store.read_json(rel)
            except (OSError, ValueError):
                log.warning("skipping unreadable run meta %s", rel)
                cacheable = False
                continue
            if data is None:
                cacheable = False
                continue
            cached = (fingerprint, data)
            _RUN_META_CACHE[run_id] = cached
        seen_ids.add(run_id)
        runs.append(cached[1])
    for stale_id in set(_RUN_META_CACHE).difference(seen_ids):
        _RUN_META_CACHE.pop(stale_id, None)
    runs.sort(key=lambda r: (r.get("created_at", ""), r.get("id", 0)), reverse=True)
    return runs, cacheable


def _get_analysis_count_for_run(run_id: int, user_id: str) -> int:
    return _analysis_counts_by_run(user_id).get(run_id, 0)


get_analysis_count_for_run = _get_analysis_count_for_run

def _analysis_counts_by_run(user_id: str) -> dict[int, int]:
    root = file_store.data_root() / "sessions"
    with _SESSION_DIRECTORY.lock:
        watched = _SESSION_DIRECTORY.poll(root)
        if watched and user_id in _SESSION_DIRECTORY.cache:
            return dict(_SESSION_DIRECTORY.cache[user_id])
        counts, cacheable = _scan_analysis_counts(root, user_id, watched)
        if watched and cacheable:
            _SESSION_DIRECTORY.cache[user_id] = counts.copy()
        return counts


def _scan_analysis_counts(root: Path, user_id: str, watched: bool) -> tuple[dict[int, int], bool]:
    cacheable = watched
    counts: dict[int, int] = {}
    seen_names: set[str] = set()
    try:
        with os.scandir(root) as directory:
            entries = [p for p in directory if p.name.lower().endswith(".json")]
    except FileNotFoundError:
        entries = []
    for p in entries:
        try:
            int(p.name[:-5])
        except ValueError:
            continue
        try:
            st = p.stat()
            if watched:
                cacheable = cacheable and not p.is_symlink() and os.stat(p.path).st_nlink == 1
        except OSError:
            cacheable = False
            continue
        seen_names.add(p.name)
        fingerprint = (st.st_mtime_ns, st.st_size, st.st_ctime_ns)
        cached = _SESSION_LIGHT_CACHE.get(p.name)
        if watched or cached is None or cached[0] != fingerprint:
            try:
                session = file_store.read_json(f"sessions/{p.name}")
            except (OSError, ValueError):
                cacheable = False
                log.warning("skipping unreadable session %s", p.name)
                continue
            if not session:
                continue
            run_id = session.get("kovaak_run_id")
            cached = (
                fingerprint,
                (session.get("user_id"), run_id if isinstance(run_id, int) else None),
            )
            _SESSION_LIGHT_CACHE[p.name] = cached
        owner, run_id = cached[1]
        if owner != user_id or not isinstance(run_id, int):
            continue
        counts[run_id] = counts.get(run_id, 0) + 1
    for stale in [name for name in _SESSION_LIGHT_CACHE if name not in seen_names]:
        _SESSION_LIGHT_CACHE.pop(stale, None)
    return counts, cacheable


def _normalize_scenario_identity(value: str | None) -> str:
    return " ".join((value or "").split()).casefold()


def _assert_same_scenario_identity(*values: str | None) -> None:
    identities = {
        normalized
        for value in values
        if (normalized := _normalize_scenario_identity(value))
    }
    if len(identities) > 1:
        raise NonRetryableIngestionError(
            "pairing_conflict: scenario identity mismatch", code="pairing_conflict",
        )


def _stat_revision(path: str | Path) -> tuple[int, int]:
    stat = Path(path).stat()
    return stat.st_size, stat.st_mtime_ns


def _source_metadata(path: str | Path, parser_version: str) -> dict[str, object]:
    source = Path(path).resolve()
    before = _stat_revision(source)
    digest = hashlib.sha256()
    with source.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    after = _stat_revision(source)
    if before != after:
        raise RetryableIngestionError(
            "source_unstable: source changed while fingerprinting", code="source_unstable",
        )
    return {
        "path": str(source),
        "basename": source.name,
        "sha256": digest.hexdigest(),
        "size": after[0],
        "mtime_ns": after[1],
        "parser_version": parser_version,
        "availability": "available",
    }


def _assert_source_identity(
    existing_summary: object | None,
    observed_source: dict[str, object] | None,
    kind: str,
) -> None:
    if not isinstance(existing_summary, dict) or observed_source is None:
        return
    existing_source = existing_summary.get("source")
    if not isinstance(existing_source, dict):
        return
    if existing_source.get("path") != observed_source.get("path"):
        raise NonRetryableIngestionError(
            f"pairing_conflict: second {kind} source", code="pairing_conflict",
        )
    revision_fields = ("sha256", "size", "mtime_ns", "parser_version")
    if any(
        existing_source.get(field) != observed_source.get(field)
        for field in revision_fields
    ):
        raise NonRetryableIngestionError(
            f"pairing_conflict: changed {kind} source revision", code="pairing_conflict",
        )


def _now_ms() -> int:
    return int(time.time() * 1000)


def _stats_time_mapping_for_performance(start_epoch_ms: int) -> dict[str, object]:
    instant = datetime.fromtimestamp(start_epoch_ms / 1_000, timezone.utc)
    local = instant.astimezone()
    offset = local.utcoffset()
    if offset is None:
        raise TimeAlignmentError("anchor_timezone_unmapped: system timezone offset unavailable")
    offset_minutes = int(offset.total_seconds() // 60)
    return {
        "version": "stats_local_to_utc.v1",
        "source": "system_timezone_at_performance_anchor",
        "utc_offset_minutes": offset_minutes,
    }



@dataclass(frozen=True)
class _ScenarioTimer:
    limit: float
    timescale: float
    fixed_duration: bool


_CSV_ONLY_SCE_CACHE: dict[str, Optional[_ScenarioTimer]] = {}
_CSV_ONLY_SCE_CACHE_LOCK = threading.Lock()
_KOVAAK_STEAM_APP_ID = "824270"


def _summary_float(stats_summary: object, key: str) -> Optional[float]:
    if not isinstance(stats_summary, dict):
        return None
    summary = stats_summary.get("summary")
    if not isinstance(summary, dict):
        return None
    try:
        return float(summary.get(key))
    except (TypeError, ValueError):
        return None


def _csv_only_sce_search_dirs() -> list[tuple[Path, str]]:
    """(目录, glob 模式) 列表：本地 Scenarios 平铺 + workshop `<id>/<name>.sce`。"""
    dirs: list[tuple[Path, str]] = []
    try:
        from . import config

        install = config.resolve_kovaak_install_dir()
    except Exception:  # pragma: no cover - config 分层兜底，任何失败都只降级查找
        install = None
    if install is not None:
        install = Path(install)
        dirs.append((
            install / "FPSAimTrainer" / "Saved" / "SaveGames" / "Scenarios",
            "*.sce",
        ))
        library_root = install.parent.parent.parent
        dirs.append((
            library_root / "steamapps" / "workshop" / "content" / _KOVAAK_STEAM_APP_ID,
            "*/*.sce",
        ))
    return [(d, p) for d, p in dirs if d.is_dir()]


def _csv_only_scenario_timer(scenario: Optional[str]) -> Optional[_ScenarioTimer]:
    """Read the challenge timer and end conditions from the installed scene."""
    if not scenario:
        return None
    key = scenario.casefold()
    with _CSV_ONLY_SCE_CACHE_LOCK:
        if key in _CSV_ONLY_SCE_CACHE:
            return _CSV_ONLY_SCE_CACHE[key]
    result = None
    for directory, pattern in _csv_only_sce_search_dirs():
        try:
            candidates = list(directory.glob(pattern))
        except OSError:
            continue
        for path in candidates:
            if path.stem.casefold() != key:
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            header = {}
            for line in text.splitlines():
                line = line.strip()
                if line.startswith("[") and line.endswith("]"):
                    break
                field, separator, value = line.partition("=")
                if separator:
                    header[field.strip()] = value.strip()
            try:
                limit = float(header["Timelimit"])
                timescale = float(header.get("Timescale", "1"))
                end_conditions = [
                    float(header.get(field, "0"))
                    for field in ("EndChallengeAfterKills", "EndChallengeAfterDamage",
                                  "PlayerMaxLives", "TimeRefilledByKill")
                ]
                end_conditions.extend(
                    float(n) for n in header.get("BotMaxLives", "").split(";") if n
                )
            except (KeyError, ValueError):
                continue
            if 0 < limit < math.inf and 0 < timescale < math.inf:
                result = _ScenarioTimer(limit, timescale, all(n == 0 for n in end_conditions))
                break
        if result is not None:
            break
    with _CSV_ONLY_SCE_CACHE_LOCK:
        _CSV_ONLY_SCE_CACHE[key] = result
    return result


def _json(value: object | None) -> str | None:
    if value is None:
        return None
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _decode(value: str | None) -> object | None:
    if not value:
        return None
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return None


def _row(row: Any) -> dict:
    """Ensure a run dict has decoded JSON fields (already dicts in file store)."""
    result = dict(row)
    return result


def _public_run(
    raw: dict, *, shallow: bool = False, analysis_count: int | None = None,
) -> dict:
    """Wrap public_kovaak_run with analysis_count injection."""
    run = dict(raw)
    run["analysis_count"] = (
        analysis_count
        if analysis_count is not None
        else _get_analysis_count_for_run(int(run["id"]), str(run.get("user_id", "")))
    )
    return public_kovaak_run(run, shallow=shallow)


PRODUCT_RUN_LIMIT = 100


def first_run_proves_pending(user_id: str, *, has_sessions: bool) -> bool:
    """With fewer sessions than the list limit, one incomplete run proves pending.

    If it falls outside the list, the list itself contains more runs than there
    are sessions, so at least one listed run necessarily lacks an analysis.
    """
    root = file_store.data_root() / _RUNS_DIR
    try:
        with os.scandir(root) as entries:
            first = next((e for e in entries if e.name.isdecimal() and e.is_dir()), None)
    except FileNotFoundError:
        return False
    if first is None:
        return False
    run = file_store.read_json(_run_meta_path(int(first.name)))
    if not run or run.get("user_id") != user_id:
        return False
    return not has_sessions or not _run_evidence_view(run, shallow=True)["ready"]


def product_run_flags(user_id: str, analyzed_run_ids: set[int]) -> tuple[bool, bool]:
    """Return the startup flags without projecting evidence for every listed run."""
    runs = _all_runs(user_id)[:PRODUCT_RUN_LIMIT]
    if any(run["id"] not in analyzed_run_ids for run in runs):
        return True, True
    pending = any(not _run_evidence_view(run, shallow=True)["ready"] for run in runs)
    return bool(runs), pending


async def list_kovaak_run_summaries(user_id: str, limit: int = PRODUCT_RUN_LIMIT) -> list[dict]:
    def _build() -> list[dict]:
        runs = _all_runs(user_id)[:max(1, min(limit, 500))]
        counts = _analysis_counts_by_run(user_id)
        summaries = []
        for raw in runs:
            public = _public_run(
                raw, shallow=True, analysis_count=counts.get(int(raw["id"]), 0),
            )
            public.pop("stats_summary", None)
            public.pop("performance_summary", None)
            summaries.append(public)
        return summaries

    return await asyncio.to_thread(_build)


def _single_link_file(path: Path) -> bool:
    try:
        return path.stat().st_nlink == 1
    except OSError:
        return False


async def list_kovaak_run_attachments(user_id: str) -> list[dict]:
    """Minimal per-Run attachment view for the 1s capture-status poll.

    capture-status 的投影只消费 run_ref / trace_state / video_artifact_ref /
    alignment / finalization_state 五个字段；源文件可用性校验（对用户 KovaaK
    目录的逐文件 stat）与它无关。这里跳过全量 summaries 投影，轮询只付
    目录变更后的元数据扫描和已挂载视频的 size 校验，纯读放在线程池。
    输出字段与 list_kovaak_run_summaries 逐字段同义。
    """

    def _build() -> list[dict]:
        root = file_store.data_root() / _RUNS_DIR
        with _RUN_DIRECTORY.lock:
            runs = _all_runs(user_id)
            watched = _ALL_RUNS in _RUN_DIRECTORY.cache
            video_refs = _RUN_DIRECTORY.cache.setdefault(_VIDEO_REFS, {}) if watched else {}
            rows = []
            for raw in runs:
                run_id = raw["id"]
                video_ref = video_refs.get(run_id)
                if video_ref is None:
                    _, video = _current_video_evidence(raw, shallow=True)
                    if video:
                        video_ref = video["artifact_ref"]
                        # Keep checking external, symlinked and hard-linked files on every poll.
                        path = Path(video["path"])
                        if (watched and path.is_relative_to(root) and path == Path(raw["video_path"])
                                and _single_link_file(path)):
                            video_refs[run_id] = video_ref
                alignment = raw.get("alignment_summary")
                rows.append({
                    "run_ref": f"run:{run_id}",
                    "trace_state": capture_trace_state(raw),
                    "video_artifact_ref": video_ref,
                    "alignment": deepcopy(alignment) if isinstance(alignment, dict) else {},
                    "finalization_state": raw.get("finalization_state"),
                })
            return rows

    return await asyncio.to_thread(_build)


def _local_scenario_behavior_descriptor(
    scenario: object,
) -> dict[str, object] | None:
    if not isinstance(scenario, str) or not _SCENARIO_DEFINITION_NAME.fullmatch(scenario):
        return None
    from .config import resolve_kovaak_install_dir
    from kovaak_tracker.scenario_profiles import parse_local_scenario_behavior_descriptor

    install = resolve_kovaak_install_dir()
    if install is None:
        return None
    candidate = (
        install / "FPSAimTrainer" / "Saved" / "SaveGames" / "Scenarios"
        / f"{scenario}.sce"
    )
    try:
        data = candidate.read_bytes()
    except OSError:
        return None
    return parse_local_scenario_behavior_descriptor(data, expected_display_name=scenario)


def _local_scenario_reading(scenario: object) -> dict[str, object]:
    """诊断读图语境层（fail-open）：读本机 .sce 生成"这张图练什么"描述符。

    与 v1 behavior_descriptor（判型输入）互不影响：本键只做语境透出，绝不
    参与 resolve_scenario_profile 判型。unavailable 也以描述符形态入快照
    （availability + reason），让 Coach 能区分"没装 KovaaK / 没这张图 /
    解析失败"，与 video source 的 availability 模式一致。
    """
    from .config import resolve_kovaak_install_dir
    from kovaak_tracker.sce_reading import (
        read_scenario_reading_from_dirs,
        reading_unavailable,
    )

    display_name = scenario if isinstance(scenario, str) else ""
    install = resolve_kovaak_install_dir()
    if install is None:
        return reading_unavailable(display_name, "install_unavailable")
    return read_scenario_reading_from_dirs(scenario, install_dir=install)


def _ext_epoch_window_ms(meta: dict) -> tuple[float, float] | None:
    """ext meta 的绝对纪元窗（ms）：time.t_start/t_end + epoch anchor 换算。

    anchor 或 t 域缺失/不可信（t_end <= t_start）时返回 None——该候选无法
    参与挑战窗贴合度比较。
    """
    time_meta = meta.get("time") if isinstance(meta.get("time"), dict) else {}
    anchor = (
        time_meta.get("epoch_anchor")
        if isinstance(time_meta.get("epoch_anchor"), dict) else {}
    )
    anchor_start = anchor.get("epoch_start_est")
    t_start = time_meta.get("t_start")
    t_end = time_meta.get("t_end")
    numeric = (int, float)
    if (
        not isinstance(anchor_start, numeric) or isinstance(anchor_start, bool)
        or not isinstance(t_start, numeric) or isinstance(t_start, bool)
        or not isinstance(t_end, numeric) or isinstance(t_end, bool)
        or t_end <= t_start
    ):
        return None
    return ((anchor_start + t_start) * 1000.0, (anchor_start + t_end) * 1000.0)


def _select_external_telemetry_meta(
    metas: list[dict],
    run_id: int,
    run_window_ms: tuple[object, object] | None,
) -> dict | None:
    """为 run 从多个配对 ext 轮里按挑战窗贴合度选优（快照选轮用）。

    粗配对（±1s 窗交集）可能把同一 run 匹配给多条 ext 轮（相邻轮边界重叠），
    只按 imported_at 取最新会选错轮次。这里换算每条 ext 的绝对纪元窗，与 run
    的官方挑战窗比较：

    1. 覆盖率降序（交集时长 / run 窗时长，夹到 [0,1]）；
    2. 平手时优先"该 run 是其唯一匹配"，再优先"该 run 是其 perf_official
       主匹配"的 ext；
    3. 再平手取 ext 起点接近度；最终平手保持 imported_at 最新（旧语义兜底）。

    run 窗缺失/无效，或候选窗不可换算时，回退旧行为（imported_at 最新）。
    输入 metas 约定已按 imported_at 新→旧排序（matched_metas 的输出），
    排序稳定，完整平手时保持该顺序。
    """
    if not metas:
        return None
    start_ms, end_ms = run_window_ms if run_window_ms is not None else (None, None)
    numeric = (int, float)
    window_valid = (
        isinstance(start_ms, numeric) and not isinstance(start_ms, bool)
        and isinstance(end_ms, numeric) and not isinstance(end_ms, bool)
        and end_ms > start_ms
    )
    if not window_valid:
        return metas[0]
    duration_ms = end_ms - start_ms

    def _sort_key(meta: dict) -> tuple:
        window = _ext_epoch_window_ms(meta)
        if window is None:
            return (1.0, 0, 0, float("inf"))
        overlap = min(end_ms, window[1]) - max(start_ms, window[0])
        coverage = max(0.0, min(1.0, overlap / duration_ms))
        pairing = meta.get("pairing") if isinstance(meta.get("pairing"), dict) else {}
        matched = (
            pairing.get("matched_run_ids")
            if isinstance(pairing.get("matched_run_ids"), list) else []
        )
        unique = 1 if len(matched) == 1 and matched[0] == run_id else 0
        official = (
            pairing.get("perf_official")
            if isinstance(pairing.get("perf_official"), dict) else {}
        )
        primary = 1 if official.get("run_id") == run_id else 0
        return (-coverage, -unique, -primary, abs(window[0] - start_ms))

    return min(metas, key=_sort_key)


def external_telemetry_ready(
    run_id: int,
    user_id: object,
    run_window_ms: tuple[object, object] | None = None,
) -> bool:
    """按局切窗导入是否已给该 run 配对出可用的外部遥测源（含旁车冻结校验）。

    分析创建前的有界等待用（等增量切窗 + watcher 导入落地）；同步轻查询。
    ``run_window_ms`` 传挑战窗时与快照构建同口径按贴合度选轮——列表投影
    必须传，否则多轮匹配局会选中与分析时不同的一轮 ext，出现「列表说遥测
    可用、分析时却不可用」的漂移（1026 架构复核）。
    """
    return (
        _external_telemetry_source(run_id, user_id, run_window_ms).get(
            "availability"
        )
        == "available"
    )


def _external_telemetry_for_run(run: dict) -> dict[str, object]:
    return _external_telemetry_source(
        run["id"], run.get("user_id"),
        (run.get("window_start_epoch_ms"), run.get("window_end_epoch_ms")),
        require_full_window=capture_window_relation(run) not in {"unknown", "exact"},
    )


def _external_telemetry_source(
    run_id: int,
    user_id: object,
    run_window_ms: tuple[object, object] | None = None,
    *,
    require_full_window: bool = False,
) -> dict[str, object]:
    """外部遥测源以“可用/不可用 + 原因”进入快照（照抄 video 不可用桩模式）：
    分析结果、progressive disclosure 与 Coach 才能区分“没有配对轮”与“配对
    了但冻结侧已过期”，而不是把事实静默吞掉。

    可用性判定以导入清单为基准：meta.fingerprints（round.jsonl）与
    meta.sidecars（SIDECARS.md v1 冻结旁车）记录的指纹与冻结侧现状不符
    （含副本缺失）即 unavailable + sidecars_stale，绝不把对不上的旧副本
    当新数据用；帧副本缺失单独给 frames_missing。

    多条 ext 轮匹配同一 run 时按挑战窗贴合度选优（run_window_ms =
    (window_start_epoch_ms, window_end_epoch_ms)，见
    _select_external_telemetry_meta）；窗缺失时保持旧行为（最新导入优先）。
    """
    from . import external_telemetry_store as telemetry_store

    source: dict[str, object] = {
        "artifact_ref": f"run:{run_id}:external_telemetry",
        "availability": "unavailable",
        "external_run_id": None,
        "round": None,
        "frames_path": None,
        "sidecars": {},
        "pairing_confidence": None,
        "reason": "telemetry_not_paired",
    }
    meta = _select_external_telemetry_meta(
        telemetry_store.matched_metas(run_id), run_id, run_window_ms,
    )
    if meta is None or meta.get("user_id") != user_id:
        return source
    if require_full_window and run_window_ms is not None:
        observed = _ext_epoch_window_ms(meta)
        # The filename wall clock used for pairing has one-second precision.
        from .external_telemetry_ingest import _PAIR_TOLERANCE_MS

        start, end = run_window_ms
        if (observed is None or observed[0] > start + _PAIR_TOLERANCE_MS
                or observed[1] < end - _PAIR_TOLERANCE_MS):
            source["reason"] = "run_window_mismatch"
            return source
    origin = meta.get("origin") if isinstance(meta.get("origin"), dict) else {}
    pairing = meta.get("pairing") if isinstance(meta.get("pairing"), dict) else {}
    fingerprints = (
        meta.get("fingerprints") if isinstance(meta.get("fingerprints"), dict) else {}
    )
    sidecars = meta.get("sidecars") if isinstance(meta.get("sidecars"), dict) else {}
    frames_rel = meta.get("frames_path")
    source.update({
        "artifact_ref": f"external:{meta.get('external_run_id')}",
        "external_run_id": meta.get("external_run_id"),
        "round": origin.get("round"),
        "frames_path": (
            str((file_store.data_root() / str(frames_rel)).resolve())
            if isinstance(frames_rel, str) and frames_rel
            else None
        ),
        "sidecars": {
            key: {
                "present": record.get("present") is True,
                "sha256": record.get("sha256"),
                "size": record.get("size"),
            }
            for key, record in sidecars.items()
            if isinstance(record, dict)
        },
        "pairing_confidence": pairing.get("pair_confidence"),
    })

    data_root = file_store.data_root()
    frames_stale = False
    frames_missing = True
    if isinstance(frames_rel, str) and frames_rel:
        frozen_frames = data_root / frames_rel
        if frozen_frames.is_file():
            frames_missing = False
            observed = _file_fingerprint_cached(frozen_frames)
            frames_stale = (
                observed["sha256"] != fingerprints.get("round_sha256")
                or observed["size"] != fingerprints.get("round_size")
            )
    sidecars_stale = False
    if not frames_missing and not frames_stale:
        external_id = str(meta.get("external_run_id") or "")
        round_file = str(origin.get("round_file") or "").replace("\\", "/").rsplit("/", 1)[-1]
        for key, record in source["sidecars"].items():
            if record["present"] is not True:
                continue
            name = telemetry_store.sidecar_source_name(key, round_file)
            if name is None:
                sidecars_stale = True
                break
            frozen = data_root / telemetry_store.sidecar_path(external_id, name)
            if not frozen.is_file():
                sidecars_stale = True
                break
            observed = _file_fingerprint_cached(frozen)
            if (
                observed["sha256"] != record["sha256"]
                or observed["size"] != record["size"]
            ):
                sidecars_stale = True
                break
    if frames_missing:
        source["availability"] = "unavailable"
        source["reason"] = "frames_missing"
    elif frames_stale or sidecars_stale:
        source["availability"] = "unavailable"
        source["reason"] = "sidecars_stale"
    else:
        source["availability"] = "available"
        source["reason"] = None
    return source


async def build_analysis_input_snapshot(run_id: int, user_id: str) -> dict:
    run = await get_kovaak_run(run_id, user_id)
    if run is None:
        raise LookupError("kovaak run not found")
    sources: dict[str, dict[str, object]] = {}
    for kind, path_key, summary_key in (
        ("stats", "stats_path", "stats_summary"),
        ("performance", "performance_path", "performance_summary"),
    ):
        path = run.get(path_key)
        if not path or not Path(path).is_file():
            continue
        summary = run.get(summary_key)
        source = summary.get("source") if isinstance(summary, dict) else None
        if not isinstance(source, dict) or not source.get("sha256"):
            raise ValueError(f"source_unavailable: {kind} identity missing")
        observed = _source_metadata(
            path,
            str(source.get("parser_version") or f"kovaak_{kind}.v1"),
        )
        if observed != source:
            raise ValueError(f"source_unavailable: {kind} revision changed")
        sources[kind] = {
            "artifact_ref": _source_ref(run_id, kind, summary),
            "basename": source.get("basename"),
            "fingerprint": {
                "sha256": source.get("sha256"),
                "size": source.get("size"),
                "mtime_ns": source.get("mtime_ns"),
            },
            "path": str(Path(path).resolve()),
            "availability": "available",
            "parser_version": source.get("parser_version"),
        }
    trace: dict[str, object] | None = None
    trace_path = run.get("mouse_trace_path")
    mismatch = capture_window_mismatch(run)
    if mismatch and run.get("trace_state") == "attached":
        trace = {
            "artifact_ref": f"run:{run_id}:trace",
            "availability": "unavailable",
            "reason": run.get("trace_error") or "run_window_mismatch",
        }
    elif run.get("trace_state") == "attached" and trace_path and Path(trace_path).is_file():
        trace_version, _ = read_mouse_snapshot_with_version(trace_path)
        trace_revision = _source_metadata(
            trace_path, f"raw_input_snapshot.v{trace_version}",
        )
        trace = {
            "artifact_ref": f"run:{run_id}:trace",
            "path": str(Path(trace_path).resolve()),
            "availability": "available",
            "format_version": trace_version,
            "fingerprint": {
                "sha256": trace_revision["sha256"],
                "size": trace_revision["size"],
                "mtime_ns": trace_revision["mtime_ns"],
            },
        }
    video_availability, video = _current_video_evidence(run)
    if video is not None:
        sources["video"] = video
    else:
        sources["video"] = {
            "artifact_ref": f"run:{run_id}:video",
            "availability": video_availability,
            "reason": run.get("video_error")
            or ("run_window_mismatch" if mismatch else f"video_state_{run.get('video_state') or 'none'}"),
            "ownership": "run",
        }
    sources["external_telemetry"] = _external_telemetry_for_run(run)
    canonical_time_window = _canonical_time_window_from_run(run)
    performance_summary = run.get("performance_summary")
    performance_header = (
        performance_summary.get("header")
        if isinstance(performance_summary, dict)
        else None
    )
    observed_scenario_hash = (
        performance_header.get("scenario_hash")
        if isinstance(performance_header, dict)
        else None
    )
    if not isinstance(observed_scenario_hash, str) or not observed_scenario_hash:
        stats_summary = run.get("stats_summary")
        if isinstance(stats_summary, dict):
            candidate = stats_summary.get("scenario_hash")
            if isinstance(candidate, str) and candidate:
                observed_scenario_hash = candidate
    from kovaak_tracker.scenario_profiles import resolve_scenario_profile

    behavior_descriptor = _local_scenario_behavior_descriptor(run.get("scenario"))
    scenario_reading = _local_scenario_reading(run.get("scenario"))
    scenario_resolution = resolve_scenario_profile(
        observed_scenario_hash if isinstance(observed_scenario_hash, str) else None,
        run.get("scenario") if isinstance(run.get("scenario"), str) else None,
        behavior_descriptor=behavior_descriptor,
    )
    return {
        "schema_version": ANALYSIS_INPUT_SNAPSHOT_VERSION,
        "run_id": run_id,
        "scenario": run.get("scenario"),
        "scenario_identity_version": SCENARIO_IDENTITY_VERSION,
        "scenario_resolution": scenario_resolution,
        "scenario_behavior_descriptor": behavior_descriptor,
        "scenario_reading_descriptor": scenario_reading,
        "sources": sources,
        "trace": trace,
        "canonical_time_window": canonical_time_window,
    }


async def upsert_kovaak_run(
    *,
    user_id: str,
    source_key: str,
    scenario: Optional[str] = None,
    stats_path: Optional[str] = None,
    performance_path: Optional[str] = None,
    stats_summary: object | None = None,
    performance_summary: object | None = None,
    mouse_trace_path: Optional[str] = None,
) -> dict:
    existing = next((run for run in _all_runs(user_id) if run.get("source_key") == source_key), None)
    return _store_kovaak_run(
        existing, user_id=user_id, source_key=source_key, scenario=scenario,
        stats_path=stats_path, performance_path=performance_path,
        stats_summary=stats_summary, performance_summary=performance_summary,
        mouse_trace_path=mouse_trace_path,
    )


def _store_kovaak_run(
    existing: dict | None,
    *,
    user_id: str,
    source_key: str,
    scenario: Optional[str] = None,
    stats_path: Optional[str] = None,
    performance_path: Optional[str] = None,
    stats_summary: object | None = None,
    performance_summary: object | None = None,
    mouse_trace_path: Optional[str] = None,
) -> dict:
    if mouse_trace_path is not None:
        read_mouse_snapshot(mouse_trace_path)
    now = _utc_now()
    if existing is not None:
        existing["scenario"] = scenario or existing.get("scenario")
        existing["stats_path"] = stats_path or existing.get("stats_path")
        existing["performance_path"] = performance_path or existing.get("performance_path")
        existing["mouse_trace_path"] = mouse_trace_path or existing.get("mouse_trace_path")
        if mouse_trace_path is not None:
            existing["trace_state"] = "attached"
            existing["pending_trace_path"] = None
            existing["trace_error"] = None
        if stats_summary is not None:
            existing["stats_summary"] = stats_summary
        if performance_summary is not None:
            existing["performance_summary"] = performance_summary
        existing["updated_at"] = now
        _save_run(existing)
        return existing
    else:
        run_id = _next_run_id()
        run = {
            "id": run_id,
            "user_id": user_id,
            "source_key": source_key,
            "scenario": scenario,
            "stats_path": stats_path,
            "performance_path": performance_path,
            "mouse_trace_path": mouse_trace_path,
            "trace_state": "attached" if mouse_trace_path is not None else "none",
            "pending_trace_path": None,
            "trace_error": None,
            "capture_session_id": None,
            "window_start_epoch_ms": None,
            "window_end_epoch_ms": None,
            "alignment_state": "unresolved",
            "alignment_summary": None,
            "finalization_state": "discovered",
            "finalization_error": None,
            "video_path": None,
            "video_state": "none",
            "pending_video_path": None,
            "video_request_digest": None,
            "video_receipt": None,
            "video_summary": None,
            "video_error": None,
            "stats_summary": stats_summary,
            "performance_summary": performance_summary,
            "created_at": now,
            "updated_at": now,
        }
        _save_run(run)
        return run


async def attach_mouse_trace_snapshot_window(
    run: dict,
    *,
    user_id: str,
    raw_input_snapshot_path: str | Path | None,
    covered_through_epoch_ms: int | None = None,
    raw_snapshot_receipt: dict[str, object] | None = None,
    require_coverage: bool = False,
) -> dict:
    start_ms = run.get("window_start_epoch_ms")
    end_ms = run.get("window_end_epoch_ms")
    if (
        isinstance(start_ms, bool)
        or isinstance(end_ms, bool)
        or not isinstance(start_ms, int)
        or not isinstance(end_ms, int)
        or end_ms <= start_ms
    ):
        return run
    within_retention = _now_ms() <= end_ms + MAX_SNAPSHOT_SPAN_MS
    if raw_snapshot_receipt is not None:
        receipt_error, covered_through_epoch_ms = _raw_snapshot_receipt_quality(
            raw_snapshot_receipt,
            start_ms=start_ms,
            end_ms=end_ms,
        )
        if receipt_error is not None:
            return await mark_mouse_trace_unavailable(
                run["id"], user_id, receipt_error,
                receipt_echo=_receipt_diagnostic_echo(
                    raw_snapshot_receipt,
                    start_ms=start_ms,
                    end_ms=end_ms,
                ),
            ) or run
    if require_coverage and (
        isinstance(covered_through_epoch_ms, bool)
        or not isinstance(covered_through_epoch_ms, int)
        or covered_through_epoch_ms < end_ms
    ):
        if within_retention:
            await mark_mouse_trace_waiting(
                run["id"], user_id,
                pending_echo={
                    "coveredThroughEpochMs": covered_through_epoch_ms,
                    "window_end_epoch_ms": end_ms,
                },
            )
            raise RetryableIngestionError(
                "trace_pending: Raw Input snapshot coverage is not ready",
                code="trace_pending",
            )
        return await mark_mouse_trace_unavailable(
            run["id"], user_id, "trace_snapshot_stale",
        ) or run
    if not raw_input_snapshot_path or not Path(raw_input_snapshot_path).is_file():
        if within_retention:
            await mark_mouse_trace_waiting(
                run["id"], user_id,
                pending_echo={"snapshotFilePresent": False},
            )
            raise RetryableIngestionError(
                "trace_pending: waiting for Raw Input snapshot", code="trace_pending",
            )
        return await mark_mouse_trace_unavailable(
            run["id"], user_id, "trace_capture_unavailable",
        ) or run

    from . import config

    target = (
        config.DATA_ROOT / "runs" / str(run["id"])
        / f"trace-{uuid4().hex}.bin"
    )
    run = await begin_mouse_trace_attach(run["id"], user_id, target) or run
    try:
        count = extract_mouse_snapshot_window(
            raw_input_snapshot_path,
            start_ms,
            end_ms,
            target,
        )
    except (OSError, ValueError) as error:
        if isinstance(error, OSError):
            extract_echo: dict[str, object] = {"extractError": "extract_io_error"}
        else:
            extract_echo = {"extractError": str(error)[:200]}
        if within_retention:
            await mark_mouse_trace_waiting(
                run["id"], user_id, expected_pending_trace_path=target,
                pending_echo=extract_echo,
            )
            raise RetryableIngestionError(
                "trace_pending: Raw Input snapshot is not ready",
                code="trace_pending",
            ) from error
        return await mark_mouse_trace_unavailable(
            run["id"], user_id, "trace_snapshot_failed",
            expected_pending_trace_path=target,
            pending_echo=extract_echo,
        ) or run
    if not count:
        bounds = snapshot_bounds(raw_input_snapshot_path)
        histogram = count_mouse_snapshot_points_around_window(
            raw_input_snapshot_path, start_ms, end_ms,
        )
        if bounds is not None and bounds[1] >= end_ms:
            return await mark_mouse_trace_unavailable(
                run["id"], user_id, "trace_no_points_in_window",
                expected_pending_trace_path=target,
                pending_echo=_pending_diagnostic_echo(
                    bounds, start_ms=start_ms, end_ms=end_ms,
                    histogram=histogram,
                ),
            ) or run
        if within_retention:
            await mark_mouse_trace_waiting(
                run["id"], user_id, expected_pending_trace_path=target,
                pending_echo=_pending_diagnostic_echo(
                    bounds, start_ms=start_ms, end_ms=end_ms,
                    histogram=histogram,
                ),
            )
            raise RetryableIngestionError(
                "trace_pending: trace window is not flushed yet", code="trace_pending",
            )
        return await mark_mouse_trace_unavailable(
            run["id"], user_id, "trace_quality_insufficient",
            expected_pending_trace_path=target,
        ) or run
    try:
        return await attach_mouse_trace(
            run["id"], user_id, str(target),
            expected_pending_trace_path=target,
        ) or run
    except (OSError, ValueError):
        return await mark_mouse_trace_unavailable(
            run["id"], user_id, "trace_attach_failed",
            expected_pending_trace_path=target,
        ) or run


def _pending_diagnostic_echo(
    bounds: tuple[int, int, int] | None,
    *,
    start_ms: int,
    end_ms: int,
    histogram: dict[str, int] | None = None,
) -> dict[str, object]:
    first_ms, last_ms, point_count = bounds if bounds is not None else (None, None, None)
    echo: dict[str, object] = {
        "snapshotFirstPointMs": first_ms,
        "snapshotLastPointMs": last_ms,
        "snapshotPointCount": point_count,
        "window_start_epoch_ms": start_ms,
        "window_end_epoch_ms": end_ms,
    }
    if histogram is not None:
        echo["pointsBeforeWindow5s"] = histogram["before_margin"]
        echo["pointsInWindow"] = histogram["in_window"]
        echo["pointsAfterWindow5s"] = histogram["after_margin"]
    return echo


def _receipt_diagnostic_echo(
    receipt: dict[str, object],
    *,
    start_ms: int,
    end_ms: int,
) -> dict[str, object]:
    echo: dict[str, object] = {
        "receiptVersion": receipt.get("receiptVersion"),
        "window_start_epoch_ms": start_ms,
        "window_end_epoch_ms": end_ms,
    }
    for key in (
        "captureSessionStartEpochMs",
        "coveredThroughEpochMs",
        "snapshotAtEpochMs",
        "pointCount",
        "queueDroppedPoints",
        "ringExpiredPoints",
    ):
        echo[key] = receipt.get(key)
    return echo


def _raw_snapshot_receipt_quality(
    receipt: dict[str, object],
    *,
    start_ms: int,
    end_ms: int,
) -> tuple[str | None, int | None]:
    legacy_keys = {
        "coveredThroughEpochMs",
        "snapshotAtEpochMs",
        "pointCount",
        "clockSource",
        "timebaseVersion",
    }
    v2_keys = legacy_keys | {
        "receiptVersion",
        "captureSessionStartEpochMs",
        "queueDroppedPoints",
        "queueDropFirstEpochMs",
        "queueDropLastEpochMs",
        "ringExpiredPoints",
        "ringExpiredThroughEpochMs",
    }
    if set(receipt) == legacy_keys:
        return "trace_legacy_quality_unknown", None
    if (
        set(receipt) != v2_keys
        or receipt.get("receiptVersion") != "raw_snapshot_receipt.v2"
    ):
        return "trace_quality_insufficient", None

    values: dict[str, int] = {}
    for key in (
        "captureSessionStartEpochMs",
        "coveredThroughEpochMs",
        "snapshotAtEpochMs",
        "pointCount",
        "queueDroppedPoints",
        "ringExpiredPoints",
    ):
        value = receipt.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return "trace_quality_insufficient", None
        values[key] = value
    clock_source = receipt.get("clockSource")
    if clock_source == "utc_epoch_ms+qpc":
        return "trace_legacy_quality_unknown", None
    if (
        values["coveredThroughEpochMs"] > values["snapshotAtEpochMs"]
        or clock_source != "utc_epoch_ms+qpc_guard"
        or receipt.get("timebaseVersion") != "time_alignment.v2"
    ):
        return "trace_quality_insufficient", None
    queue_first = receipt.get("queueDropFirstEpochMs")
    queue_last = receipt.get("queueDropLastEpochMs")
    if values["queueDroppedPoints"] == 0:
        if queue_first is not None or queue_last is not None:
            return "trace_quality_insufficient", None
    elif (
        isinstance(queue_first, bool)
        or isinstance(queue_last, bool)
        or not isinstance(queue_first, int)
        or not isinstance(queue_last, int)
        or queue_first > queue_last
    ):
        return "trace_quality_insufficient", None
    elif queue_first < end_ms and queue_last >= start_ms:
        return "trace_raw_queue_dropped", values["coveredThroughEpochMs"]

    ring_through = receipt.get("ringExpiredThroughEpochMs")
    if values["ringExpiredPoints"] == 0:
        if ring_through is not None:
            return "trace_quality_insufficient", None
    elif (
        isinstance(ring_through, bool)
        or not isinstance(ring_through, int)
    ):
        return "trace_quality_insufficient", None
    elif ring_through >= start_ms:
        return "trace_raw_ring_expired", values["coveredThroughEpochMs"]
    if values["captureSessionStartEpochMs"] > start_ms:
        return "trace_raw_window_coverage_gap", values["coveredThroughEpochMs"]
    return None, values["coveredThroughEpochMs"]


_ParsedSource = TypeVar("_ParsedSource")


def _parse_discovery_source(
    path: Path, parser: Callable[[Path], _ParsedSource], version: str, label: str,
) -> tuple[_ParsedSource, dict[str, object]]:
    revision = _stat_revision(path)
    parsed = parser(path)
    source = _source_metadata(path, version)
    if revision != (source["size"], source["mtime_ns"]):
        raise RetryableIngestionError(
            f"source_unstable: {label} changed while parsing", code="source_unstable",
        )
    return parsed, source


async def ingest_discovery(
    discovery: KovaaKFileDiscovery,
    *,
    user_id: str = "desktop-local",
    trace_path: Optional[str] = None,
    raw_input_snapshot_path: str | Path | None = None,
    raw_snapshot_covered_through_epoch_ms: int | None = None,
    require_stats_for_trace: bool = False,
    defer_trace_attachment: bool = False,
) -> dict:
    stats_summary: object | None = None
    performance_summary: object | None = None
    stats_source: dict[str, object] | None = None
    performance_source: dict[str, object] | None = None
    performance = None
    stats = None
    stats_event_times_seconds: list[float] = []
    stats_pause_count: str | None = None
    stats_scenario: Optional[str] = None
    performance_scenario: Optional[str] = None
    if discovery.stats_path is not None:
        stats, stats_source = await asyncio.to_thread(
            _parse_discovery_source, discovery.stats_path, parse_stats_csv, STATS_PARSER_VERSION, "Stats",
        )
        stats_scenario = stats.scenario
        stats_summary = {
            "file_name": stats.file_name,
            "summary": stats.summary,
            "config": stats.config,
            "cm_per_360": getattr(stats, "cm_per_360", None),
            "kill_count": int(len(stats.kills.index)),
            "weapon_aggregates": list(
                getattr(stats, "weapon_aggregates", ()) or ()
            ),
            "field_presence": dict(
                getattr(stats, "field_presence", {}) or {}
            ),
            "source": stats_source,
            "scenario_hash": stats.summary.get("Hash") or None,
        }
        stats_pause_count = stats.summary.get("Pause Count")
    if discovery.performance_path is not None:
        performance, performance_source = await asyncio.to_thread(
            _parse_discovery_source, discovery.performance_path, parse_performance_file, PERFORMANCE_PARSER_VERSION, "Performance",
        )
        performance_scenario = performance.header.scenario_name or None
        performance_summary = {
            "header": asdict(performance.header),
            "event_count": len(performance.events),
            "source_event_count": performance.source_event_count,
            "omitted_event_indexes": list(performance.omitted_event_indexes),
            "post_window_event_count": performance.post_window_event_count,
            "timeline_status": performance.timeline_status,
            "unknown_field_observability": performance.unknown_field_observability,
            "source": performance_source,
        }
        profile = performance.header.challenge_profile
        event_terminated = bool(
            any(value > 0 for value in profile.bot_max_lives)
            or profile.end_challenge_after_kills > 0
            or profile.end_challenge_after_damage > 0
        )
        if event_terminated and stats is not None and "time_s" in stats.kills:
            stats_event_times_seconds = [
                float(value)
                for value in stats.kills["time_s"].tolist()
                if value == value and float(value) >= 0
            ]
    if (
        performance is None
        and stats is not None
        and "time_s" in stats.kills
        and not stats_event_times_seconds
    ):
        stats_event_times_seconds = [
            float(value)
            for value in stats.kills["time_s"].tolist()
            if value == value and float(value) >= 0
        ]
    source_key = discovery.stem or normalize_kovaak_stem(discovery.paths[0])
    async with _INGEST_LOCK:
        existing = await get_kovaak_run_by_source_key(user_id, source_key)
        if is_kovaak_run_source_deleted(user_id, source_key):
            raise NonRetryableIngestionError("source deleted by user", code="source_deleted_by_user")
        if existing:
            existing = _load_run(existing["id"])
        _assert_same_scenario_identity(
            existing.get("scenario") if existing else None,
            stats_scenario,
            performance_scenario,
        )
        _assert_source_identity(
            existing.get("stats_summary") if existing else None,
            stats_source,
            "Stats",
        )
        _assert_source_identity(
            existing.get("performance_summary") if existing else None,
            performance_source,
            "Performance",
        )
        if (
            existing
            and existing.get("finalization_state") == "finalized"
            and existing.get("finalization_error") == "video_coverage_gap"
        ):
            return existing
        if existing and len(discovery.paths) == 1:
            if (
                stats_source is not None
                and not existing.get("performance_path")
                and existing.get("trace_state") == "none"
                and _summary_source(existing.get("stats_summary")) == stats_source
            ):
                return existing
            if (
                performance_source is not None
                and not existing.get("stats_path")
                and existing.get("trace_state") == "none"
                and _summary_source(existing.get("performance_summary")) == performance_source
            ):
                return existing
        performance_revision_unchanged = bool(
            existing
            and isinstance(existing.get("performance_summary"), dict)
            and existing["performance_summary"].get("source") == performance_source
        )
        scenario = stats_scenario or performance_scenario
        run = _store_kovaak_run(
            existing,
            user_id=user_id,
            source_key=source_key,
            scenario=scenario,
            stats_path=str(discovery.stats_path) if discovery.stats_path else None,
            performance_path=str(discovery.performance_path) if discovery.performance_path else None,
            stats_summary=stats_summary,
            performance_summary=performance_summary,
        )
    if trace_path is not None:
        try:
            run = await attach_mouse_trace(run["id"], user_id, trace_path) or run
        except (OSError, ValueError):
            return await mark_mouse_trace_unavailable(
                run["id"], user_id, "trace_attach_failed",
            ) or run
    has_alignment_window = bool(
        performance is not None
        and performance.header.challenge_start_utc > 0
        and performance.header.challenge_profile.time_limit > 0
    )
    has_trace_window = bool(
        has_alignment_window and (stats is not None or not require_stats_for_trace)
    )
    alignment_window = None
    alignment_error: str | None = None
    stats_start = None
    if performance is not None and has_alignment_window:
        if isinstance(stats_summary, dict):
            summary = stats_summary.get("summary")
            if isinstance(summary, dict):
                stats_start = summary.get("Challenge Start")
        try:
            alignment_window = resolve_time_window(
                performance,
                stats_challenge_start=stats_start,
                stats_event_times_seconds=stats_event_times_seconds,
                pause_count=stats_pause_count,
                stats_local_to_utc_mapping=_stats_time_mapping_for_performance(
                    performance.header.challenge_start_utc
                ),
            )
        except TimeAlignmentError as error:
            alignment_error = str(error)
            alignment_window = None
    if alignment_window is None and performance is None and stats is not None:
        persisted_mapping = None
        if (
            existing
            and existing.get("alignment_state") == "resolved"
            and isinstance(existing.get("alignment_summary"), dict)
        ):
            candidate = existing["alignment_summary"].get("stats_local_to_utc_mapping")
            if (
                isinstance(candidate, dict)
                and candidate.get("version") == "stats_local_to_utc.v1"
            ):
                persisted_mapping = candidate
        timer = await asyncio.to_thread(_csv_only_scenario_timer, stats_scenario)
        try:
            alignment_window = resolve_time_window_stats_only(
                stats_challenge_start=(
                    stats_summary.get("summary", {}).get("Challenge Start")
                    if isinstance(stats_summary, dict)
                    else None
                ),
                filename_time=source_key,
                stats_event_times_seconds=(
                    () if timer and timer.fixed_duration else stats_event_times_seconds
                ),
                time_limit_seconds=timer.limit if timer else None,
                timescale=timer.timescale if timer else 1.0,
                time_remaining_seconds=_summary_float(stats_summary, "Time Remaining"),
                pause_count=stats_pause_count,
                pause_duration_seconds=_summary_float(stats_summary, "Pause Duration") or 0.0,
                stats_local_to_utc_mapping=persisted_mapping,
            )
        except TimeAlignmentError as error:
            alignment_error = str(error)
            alignment_window = None
    if alignment_window is not None:
        summary = asdict(alignment_window)
        if performance is None:
            summary["csv_only_alignment"] = True
        run = await set_run_alignment(
            run["id"],
            user_id,
            state="resolved",
            summary=summary,
            start_epoch_ms=alignment_window.start_ms,
            end_epoch_ms=alignment_window.end_ms,
        ) or run
    elif alignment_error is not None:
        error_prefix = alignment_error.split(":", 1)[0]
        error_code = (
            error_prefix
            if error_prefix in {
                "pause_unsupported",
                "anchor_conflict",
                "anchor_timezone_unmapped",
                "duration_missing",
            }
            else "time_alignment_unavailable"
        )
        log.warning(
            "kovaak run alignment unavailable source_key=%s error_code=%s "
            "stats_challenge_start=%r performance_challenge_start_utc=%s",
            source_key,
            error_code,
            stats_start,
            (
                performance.header.challenge_start_utc
                if performance is not None
                else None
            ),
        )
        run = await set_run_alignment(
            run["id"],
            user_id,
            state="unavailable",
            summary={
                "timebase_version": "time_alignment.v2",
                "error_code": error_code,
                "stats_challenge_start": stats_start,
                "performance_challenge_start_utc": (
                    performance.header.challenge_start_utc
                    if performance is not None
                    else None
                ),
            },
        ) or run
    if (
        trace_path is None
        and has_trace_window
        and existing
        and existing.get("trace_state") == "attached"
        and performance_revision_unchanged
    ):
        return run
    if (
        trace_path is None
        and has_trace_window
        and alignment_window is not None
        and not defer_trace_attachment
    ):
        run = await attach_mouse_trace_snapshot_window(
            run,
            user_id=user_id,
            raw_input_snapshot_path=raw_input_snapshot_path,
            covered_through_epoch_ms=raw_snapshot_covered_through_epoch_ms,
            require_coverage=(
                require_stats_for_trace
                or raw_snapshot_covered_through_epoch_ms is not None
            ),
        )
    return run


async def list_kovaak_runs(user_id: str, limit: int = 100) -> list[dict]:
    return [_row(run) for run in _all_runs(user_id)[:max(1, min(limit, 500))]]


async def get_kovaak_run(run_id: int, user_id: str) -> Optional[dict]:
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    return run


async def get_kovaak_run_any_owner(run_id: int) -> Optional[dict]:
    return _load_run(run_id)


async def set_run_alignment(
    run_id: int,
    user_id: str,
    *,
    state: str,
    summary: object | None,
    start_epoch_ms: int | None = None,
    end_epoch_ms: int | None = None,
) -> Optional[dict]:
    if state not in {"unresolved", "resolved", "unavailable"}:
        raise ValueError("alignment state is invalid")
    if state == "resolved":
        if (
            isinstance(start_epoch_ms, bool)
            or isinstance(end_epoch_ms, bool)
            or not isinstance(start_epoch_ms, int)
            or not isinstance(end_epoch_ms, int)
            or end_epoch_ms <= start_epoch_ms
        ):
            raise ValueError("resolved alignment window is invalid")
    else:
        start_epoch_ms = None
        end_epoch_ms = None
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    run["alignment_state"] = state
    run["alignment_summary"] = summary
    run["window_start_epoch_ms"] = start_epoch_ms
    run["window_end_epoch_ms"] = end_epoch_ms
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def set_run_finalization_state(
    run_id: int,
    user_id: str,
    state: str,
    error: str | None = None,
) -> Optional[dict]:
    if state not in {"discovered", "pending", "retryable", "finalized"}:
        raise ValueError("finalization state is invalid")
    if error is not None and _ERROR_CODE.fullmatch(error) is None:
        raise ValueError("finalization error code is invalid")
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    run["finalization_state"] = state
    run["finalization_error"] = error
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


def set_run_telemetry_cut_state_sync(
    run_id: int,
    user_id: str,
    state: str,
    error: str | None = None,
) -> None:
    """[fix 2026-10-07 W4] run 级遥测切窗状态回执（切窗线程同步回写）。

    按局增量切窗（telemetry_capture_service.request_run_cut）被守卫拒绝 /
    受理 / 完成时回写 run meta，让 Coach 与诊断层能对单局回答「动作层为何
    缺失」，而不是只看到聚合计数。error=守卫 reason 码（no_session_outputs
    等）或失败摘要；调用方须吞掉本函数异常，不让回写影响切窗主链路。
    并发说明：切窗线程内已有 _persist_diagnostics 写会话诊断文件的先例；
    本函数只追加 telemetry_cut_state/telemetry_cut_error 两键，_save_run
    整文件落盘无部分写，与其他写方的交错最坏是键级覆盖顺序。
    """
    if state not in {"rejected", "accepted", "ok", "failed"}:
        raise ValueError("telemetry cut state is invalid")
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return
    run["telemetry_cut_state"] = state
    run["telemetry_cut_error"] = error
    run["updated_at"] = _utc_now()
    _save_run(run)


PENDING_SOURCES_MAX_AGE = timedelta(hours=24)


def _parse_storage_utc(value: object) -> Optional[datetime]:
    if not isinstance(value, str):
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


async def expire_stale_pending_runs(
    user_id: str,
    *,
    now: Optional[datetime] = None,
) -> list[int]:
    """把超龄的 pending「waiting_for_sources」run 终态标记为 source_unavailable。

    返回本次标记的 run id 列表（空列表 = 无变化）。只碰这一种组合，其余状态
    一律不动；就地为终态，finalization_error 原样保留供排查。
    """
    current = now or datetime.now(timezone.utc)
    expired: list[int] = []
    for run in await asyncio.to_thread(_all_runs, user_id):
        if run.get("finalization_state") != "pending":
            continue
        if run.get("finalization_error") != "waiting_for_sources":
            continue
        created = _parse_storage_utc(run.get("created_at"))
        if created is None or current - created < PENDING_SOURCES_MAX_AGE:
            continue
        run_id = run.get("id")
        stored = _load_run(run_id) if isinstance(run_id, int) else None
        if (stored is None or stored.get("user_id") != user_id
                or stored.get("finalization_state") != "pending"
                or stored.get("finalization_error") != "waiting_for_sources"):
            continue
        stored["finalization_state"] = "source_unavailable"
        stored["updated_at"] = _utc_now()
        _save_run(stored)
        expired.append(run_id)
    if expired:
        log.warning(
            "expired %s stale waiting_for_sources runs as source_unavailable: %s",
            len(expired),
            expired,
        )
    return expired


async def get_kovaak_run_by_source_key(
    user_id: str,
    source_key: str,
) -> Optional[dict]:
    for run in await asyncio.to_thread(_all_runs, user_id):
        if run.get("source_key") == source_key:
            return run
    return None


def _strict_receipt_integer(
    value: object,
    field: str,
    *,
    minimum: int = 0,
) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f"capture receipt {field} is invalid")
    return value


def _assert_exact_receipt_keys(
    value: object,
    expected: set[str],
    field: str,
    *,
    optional: frozenset[str] = frozenset(),
) -> dict:
    """Exact-key check with an explicit optional-key allowance.

    带 ``optional`` 的调用点仍要求全部必需键在场，只额外容忍白名单里的
    可选加性字段（如窗口漂移 replay 的 ``geometryEvents``）；可选字段的
    值形态不在这一层做深度校验。
    """
    if (
        not isinstance(value, dict)
        or not expected <= set(value)
        or not set(value) <= expected | optional
    ):
        raise ValueError(f"capture receipt {field} is invalid")
    return value


_RECEIPT_OPTIONAL_GEOMETRY_KEYS = frozenset({"geometryEvents"})


def _validate_video_receipt(
    video_path: Path,
    *,
    run_id: int,
    request_id: str,
    request_digest: str,
    capture_session_id: str,
    start_epoch_ms: int,
    end_epoch_ms: int,
) -> tuple[dict, dict[str, object]]:
    receipt_path = _video_receipt_path(video_path)
    if not video_path.is_file() or not receipt_path.is_file():
        raise ValueError("capture receipt or MP4 is missing")
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("capture receipt is malformed") from error
    receipt = _assert_exact_receipt_keys(
        receipt,
        {
            "version",
            "requestDigest",
            "requestId",
            "runId",
            "captureSessionId",
            "startEpochMs",
            "endEpochMs",
            "replay",
            "file",
        },
        "root",
        optional=_RECEIPT_OPTIONAL_GEOMETRY_KEYS,
    )
    if receipt.get("version") != "capture_receipt.v1":
        raise ValueError("capture receipt version is invalid")
    if receipt.get("requestDigest") != request_digest:
        raise ValueError("capture receipt request digest does not match")
    if receipt.get("requestId") != request_id:
        raise ValueError("capture receipt request id does not match")
    if receipt.get("runId") != run_id:
        raise ValueError("capture receipt Run id does not match")
    if receipt.get("captureSessionId") != capture_session_id:
        raise ValueError("capture receipt capture session does not match")
    if (
        receipt.get("startEpochMs") != start_epoch_ms
        or receipt.get("endEpochMs") != end_epoch_ms
    ):
        raise ValueError("capture receipt canonical window does not match")

    replay = _assert_exact_receipt_keys(
        receipt.get("replay"),
        {
            "requestedStart100ns",
            "requestedEnd100ns",
            "decodeStart100ns",
            "visibleDuration100ns",
            "decodePreroll100ns",
            "packetCount",
            "encodedBytes",
            "reencodedFrames",
            "captureClock",
        },
        "replay",
        optional=_RECEIPT_OPTIONAL_GEOMETRY_KEYS,
    )
    requested_start = _strict_receipt_integer(
        replay.get("requestedStart100ns"), "requestedStart100ns",
    )
    requested_end = _strict_receipt_integer(
        replay.get("requestedEnd100ns"), "requestedEnd100ns", minimum=1,
    )
    if requested_end <= requested_start:
        raise ValueError("capture receipt replay window is invalid")
    _strict_receipt_integer(replay.get("decodeStart100ns"), "decodeStart100ns")
    visible_duration = _strict_receipt_integer(
        replay.get("visibleDuration100ns"), "visibleDuration100ns", minimum=1,
    )
    _strict_receipt_integer(replay.get("decodePreroll100ns"), "decodePreroll100ns")
    packet_count = _strict_receipt_integer(
        replay.get("packetCount"), "packetCount", minimum=1,
    )
    _strict_receipt_integer(replay.get("encodedBytes"), "encodedBytes")
    _strict_receipt_integer(replay.get("reencodedFrames"), "reencodedFrames")
    clock = _assert_exact_receipt_keys(
        replay.get("captureClock"),
        {"utcEpochMs", "qpcNs", "clockSource", "timebaseVersion"},
        "captureClock",
    )
    _strict_receipt_integer(clock.get("utcEpochMs"), "utcEpochMs")
    _strict_receipt_integer(clock.get("qpcNs"), "qpcNs")
    if clock.get("clockSource") != "utc_epoch_ms+qpc+wgc_system_relative_time":
        raise ValueError("capture receipt clock source is invalid")
    if clock.get("timebaseVersion") != "time_alignment.v2":
        raise ValueError("capture receipt timebase is invalid")

    stored_file = _assert_exact_receipt_keys(
        receipt.get("file"), {"size", "digest"}, "file",
    )
    stored_size = _strict_receipt_integer(stored_file.get("size"), "file size")
    stored_digest = stored_file.get("digest")
    if not isinstance(stored_digest, str) or not _SHA256_DIGEST.fullmatch(stored_digest):
        raise ValueError("capture receipt file fingerprint is invalid")
    observed = _file_fingerprint(video_path)
    if observed != {"sha256": stored_digest.lower(), "size": stored_size}:
        raise ValueError("capture receipt file fingerprint does not match")

    summary = {
        "availability": "available",
        "fingerprint": observed,
        "packetCount": packet_count,
        "visibleDuration100ns": visible_duration,
        "timebaseVersion": clock["timebaseVersion"],
    }
    return receipt, summary


async def begin_run_video_attach(
    run_id: int,
    user_id: str,
    *,
    pending_video_path: str | Path,
    request_digest: str,
    capture_session_id: str,
    start_epoch_ms: int,
    end_epoch_ms: int,
    data_root: str | Path,
    alignment_summary: object | None = None,
) -> Optional[dict]:
    candidate, _request_id = _managed_run_video_path(
        data_root, run_id, pending_video_path,
    )
    if not isinstance(request_digest, str) or not _SHA256_DIGEST.fullmatch(
        request_digest
    ):
        raise ValueError("video request digest is invalid")
    request_digest = request_digest.lower()
    if (
        not isinstance(capture_session_id, str)
        or not 8 <= len(capture_session_id) <= 128
        or _STRICT_IDENTIFIER.fullmatch(capture_session_id) is None
    ):
        raise ValueError("capture session id is invalid")
    if (
        isinstance(start_epoch_ms, bool)
        or isinstance(end_epoch_ms, bool)
        or not isinstance(start_epoch_ms, int)
        or not isinstance(end_epoch_ms, int)
        or end_epoch_ms <= start_epoch_ms
        or end_epoch_ms - start_epoch_ms > MAX_CAPTURE_WINDOW_MS
    ):
        raise ValueError("canonical capture window is invalid")

    current = await get_kovaak_run(run_id, user_id)
    if current is None or current.get("video_state") == "attached":
        return current
    if current.get("video_state") == "pending":
        return current

    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if run.get("video_state") not in ("none", "unavailable"):
        return run
    run["capture_session_id"] = capture_session_id
    run["window_start_epoch_ms"] = start_epoch_ms
    run["window_end_epoch_ms"] = end_epoch_ms
    run["alignment_state"] = "resolved"
    run["alignment_summary"] = alignment_summary
    run["finalization_state"] = "pending"
    run["finalization_error"] = None
    run["video_path"] = None
    run["video_state"] = "pending"
    run["pending_video_path"] = str(candidate)
    run["video_request_digest"] = request_digest
    run["video_receipt"] = None
    run["video_summary"] = None
    run["video_error"] = None
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def mark_run_video_unavailable(
    run_id: int,
    user_id: str,
    error: str,
    *,
    expected_pending_video_path: str | Path | None = None,
    expected_request_digest: str | None = None,
) -> Optional[dict]:
    if not isinstance(error, str) or _ERROR_CODE.fullmatch(error) is None:
        raise ValueError("video error code is invalid")
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if expected_pending_video_path is not None:
        if run.get("video_state") != "pending":
            return run
        expected = str(Path(expected_pending_video_path).resolve())
        if run.get("pending_video_path") != expected:
            return run
    else:
        if run.get("video_state") == "attached":
            return run
    if expected_request_digest is not None:
        if _SHA256_DIGEST.fullmatch(expected_request_digest) is None:
            raise ValueError("video request digest is invalid")
        if run.get("video_request_digest") != expected_request_digest.lower():
            return run
    run["video_path"] = None
    run["video_state"] = "unavailable"
    run["pending_video_path"] = None
    run["video_receipt"] = None
    run["video_summary"] = None
    run["video_error"] = error
    run["updated_at"] = _utc_now()
    _save_run(run)
    log.warning(
        "run %s video marked unavailable: %s (capture_session=%s)",
        run_id, error, run.get("capture_session_id") or "unknown",
    )
    return run


async def mark_run_video_evidence_missing(
    run_id: int,
    user_id: str,
) -> Optional[dict]:
    """[fix 2026-10-09] 僵尸 attached 降级（video 侧）。

    mark_run_video_unavailable 的 attached 保护挡的是补跑误清（不可绕）；
    本函数是启动对账的专用降级：证据文件已不在场的历史事故记录（如 storage
    迁移漏改路径）不得继续冒充可用数据。仅 reconcile 应调用。
    """
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if run.get("video_state") != "attached":
        return run
    run["video_path"] = None
    run["video_state"] = "unavailable"
    run["pending_video_path"] = None
    run["video_receipt"] = None
    run["video_summary"] = None
    run["video_error"] = "video_evidence_missing"
    run["updated_at"] = _utc_now()
    _save_run(run)
    log.warning(
        "run %s video attached evidence missing on disk, demoted", run_id,
    )
    return run


async def invalidate_run_for_video_coverage_gap(
    run_id: int,
    user_id: str,
    *,
    expected_pending_video_path: str | Path,
    expected_request_digest: str,
    data_root: str | Path,
) -> Optional[dict]:
    """Mark only the video unavailable; the trace stays for input_native."""
    candidate, _request_id = _managed_run_video_path(
        data_root, run_id, expected_pending_video_path,
    )
    if _SHA256_DIGEST.fullmatch(expected_request_digest) is None:
        raise ValueError("video request digest is invalid")
    expected_request_digest = expected_request_digest.lower()

    run = _load_run(run_id)
    if run is None:
        return None
    if run.get("user_id") != user_id:
        raise PermissionError("kovaak run is not owned by this user")
    if (
        run.get("finalization_state") == "finalized"
        and run.get("finalization_error") == "video_coverage_gap"
        and run.get("video_state") == "unavailable"
    ):
        return run
    if (
        run.get("video_state") != "pending"
        or run.get("pending_video_path") != str(candidate)
        or run.get("video_request_digest") != expected_request_digest
    ):
        raise ValueError("video pending state changed before coverage invalidation")

    run["video_path"] = None
    run["video_state"] = "unavailable"
    run["pending_video_path"] = None
    run["video_receipt"] = None
    run["video_summary"] = None
    run["video_error"] = "video_coverage_gap"
    run["updated_at"] = _utc_now()
    _save_run(run)
    log.warning(
        "run %s video invalidated: video_coverage_gap "
        "(capture_session=%s, window=%s..%s)",
        run_id, run.get("capture_session_id") or "unknown",
        run.get("window_start_epoch_ms"), run.get("window_end_epoch_ms"),
    )
    return run


async def attach_run_video(
    run_id: int,
    user_id: str,
    video_path: str | Path,
    *,
    expected_pending_video_path: str | Path,
    expected_request_digest: str,
    data_root: str | Path,
) -> Optional[dict]:
    candidate, request_id = _managed_run_video_path(data_root, run_id, video_path)
    expected_path = Path(expected_pending_video_path).resolve()
    if candidate != expected_path:
        raise ValueError("video attachment path does not match pending path")
    if _SHA256_DIGEST.fullmatch(expected_request_digest) is None:
        raise ValueError("video request digest is invalid")
    expected_request_digest = expected_request_digest.lower()

    current = await get_kovaak_run(run_id, user_id)
    if current is None:
        return None
    if current.get("video_state") == "pending" and (
        current.get("pending_video_path") != str(expected_path)
        or current.get("video_request_digest") != expected_request_digest
    ):
        return current
    if current.get("video_state") not in {"pending", "attached"}:
        return current

    receipt, summary = _validate_video_receipt(
        candidate,
        run_id=run_id,
        request_id=request_id,
        request_digest=expected_request_digest,
        capture_session_id=current.get("capture_session_id"),
        start_epoch_ms=current.get("window_start_epoch_ms"),
        end_epoch_ms=current.get("window_end_epoch_ms"),
    )
    if current.get("video_state") == "attached":
        if (
            current.get("video_path") == str(candidate)
            and current.get("video_request_digest") == expected_request_digest
            and current.get("video_receipt") == receipt
            and current.get("video_summary") == summary
        ):
            return current
        raise ValueError("attached video artifact conflicts with existing evidence")

    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if run.get("video_state") != "pending":
        return run
    run["video_path"] = str(candidate)
    run["video_state"] = "attached"
    run["pending_video_path"] = None
    run["video_receipt"] = receipt
    run["video_summary"] = summary
    run["video_error"] = None
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def replace_run_capture(
    previous: dict, data_root: Path, request_id: str, digest: str,
    snapshot: Path, raw_receipt: dict,
) -> dict:
    """Publish both validated artifacts with one meta write, retaining prior files."""
    run_id = previous["id"]
    start = previous["window_start_epoch_ms"]
    end = previous["window_end_epoch_ms"]
    error, covered_through = _raw_snapshot_receipt_quality(raw_receipt, start_ms=start, end_ms=end)
    if error or covered_through is None or covered_through < end:
        raise ValueError(error or "trace_waiting_snapshot")
    directory = data_root / "runs" / str(run_id)
    video, _ = _managed_run_video_path(data_root, run_id, directory / f"video-{request_id}.mp4")
    receipt, summary = await asyncio.to_thread(
        _validate_video_receipt, video, run_id=run_id, request_id=request_id,
        request_digest=digest, capture_session_id=previous["capture_session_id"],
        start_epoch_ms=start, end_epoch_ms=end,
    )
    trace = directory / f"trace-{uuid4().hex}.bin"
    count = await asyncio.to_thread(extract_mouse_snapshot_window, snapshot, start, end, trace)
    if not count:
        raise ValueError("trace_no_points_in_window")
    await asyncio.to_thread(read_mouse_snapshot, trace)
    current = _load_run(run_id)
    if current is None or current.get("user_id") != previous["user_id"]:
        raise NonRetryableIngestionError("source deleted by user", code="source_deleted_by_user")
    # A later import or user removal wins over this in-flight refresh.
    if any(current.get(key) != previous.get(key) for key in (
        "video_state", "video_request_digest", "capture_session_id", "trace_state",
        "trace_error", "mouse_trace_path", "alignment_state", "window_start_epoch_ms", "window_end_epoch_ms",
    )):
        return current
    current.update(
        video_path=str(video), video_receipt=receipt, video_summary=summary,
        video_request_digest=digest, video_error=None, mouse_trace_path=str(trace),
        trace_state="attached", trace_error=None, pending_trace_path=None,
        finalization_state="finalized", finalization_error=None, updated_at=_utc_now(),
    )
    _save_run(current)
    return current


async def _mark_run_video_waiting(
    run_id: int,
    user_id: str,
    pending_video_path: str | Path,
    request_digest: str,
) -> None:
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return
    if run.get("video_state") != "pending":
        return
    if run.get("pending_video_path") != str(Path(pending_video_path).resolve()):
        return
    if run.get("video_request_digest") != request_digest:
        return
    run["video_error"] = "video_waiting_artifact"
    run["updated_at"] = _utc_now()
    _save_run(run)


async def _cleanup_evidence_tombstone(
    row: dict[str, object], data_root: str | Path,
) -> tuple[bool, int]:
    run_id = int(row["run_id"])
    evidence_kind = str(row["evidence_kind"])
    try:
        artifact = _resolve_evidence_relpath(
            data_root, run_id, evidence_kind, str(row["artifact_relpath"]),
        )
        if artifact.is_file():
            observed = _file_fingerprint(artifact)
            expected = {
                "sha256": str(row["expected_sha256"]),
                "size": int(row["expected_size"]),
            }
            if observed != expected:
                raise OSError("Run evidence fingerprint changed before cleanup")
        if evidence_kind == "video":
            await _remove_analysis_video_aliases(
                run_id,
                str(row["owner_id"]),
                artifact,
            )
        reclaimed = _unlink_run_evidence_artifact(artifact)
        if evidence_kind == "video":
            reclaimed += _unlink_run_evidence_artifact(_video_receipt_path(artifact))
    except (OSError, ValueError):
        tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
        for t in tombstones:
            if t.get("run_id") == run_id and t.get("evidence_kind") == evidence_kind:
                t["cleanup_state"] = "failed"
                t["cleanup_attempts"] = int(t.get("cleanup_attempts", 0)) + 1
                t["last_error_code"] = "artifact_cleanup_failed"
        file_store.write_json(_EVIDENCE_TOMBSTONES, tombstones)
        return False, 0

    tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
    tombstones = [
        t for t in tombstones
        if not (t.get("run_id") == run_id and t.get("evidence_kind") == evidence_kind)
    ]
    file_store.write_json(_EVIDENCE_TOMBSTONES, tombstones)
    return True, reclaimed


async def _remove_analysis_video_aliases(
    run_id: int,
    owner_id: str,
    run_video: Path,
) -> None:
    for p in file_store.list_dir("sessions", "*.json"):
        try:
            session_id = int(p.stem)
        except ValueError:
            continue
        session = file_store.read_json(f"sessions/{p.name}")
        if session is None:
            continue
        if session.get("kovaak_run_id") != run_id or session.get("user_id") != owner_id:
            continue
        alias = session_dir(session_id) / "video.mp4"
        stored_path = session.get("video_path")
        if not isinstance(stored_path, str) or Path(stored_path).resolve() != alias.resolve():
            continue
        try:
            metadata = alias.lstat()
        except FileNotFoundError:
            continue
        if alias.is_symlink() or not stat.S_ISREG(metadata.st_mode):
            raise OSError("Analysis video alias is not a regular file")
        run_video = run_video.resolve()
        if run_video.is_file() and not alias.samefile(run_video):
            continue
        alias.unlink()
        session["video_path"] = None
        file_store.write_json(f"sessions/{p.name}", session)


def _removal_result(
    run_id: int,
    evidence_kind: str,
    removal_state: str,
    reclaimed_bytes: int,
    artifact_ref: str | None,
) -> dict[str, object]:
    return {
        "run_ref": f"run:{run_id}",
        "evidence_kind": evidence_kind,
        "artifact_ref": artifact_ref,
        "availability": "unavailable",
        "removal_state": removal_state,
        "reclaimed_bytes": reclaimed_bytes,
        "affected_modes": (
            [] if evidence_kind == "video" else ["input_native"]
        ),
    }


async def remove_run_evidence(
    run_id: int,
    user_id: str,
    evidence_kind: str,
    data_root: str | Path,
) -> dict[str, object]:
    if evidence_kind not in {"video", "raw"}:
        raise ValueError("evidence kind must be video or raw")
    run = _load_run(run_id)
    if run is None:
        raise LookupError("kovaak run not found")
    if run.get("user_id") != user_id:
        raise PermissionError("kovaak run is not owned by this user")

    tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
    existing = None
    for t in tombstones:
        if t.get("run_id") == run_id and t.get("evidence_kind") == evidence_kind:
            existing = t
            break
    if existing is not None:
        completed, reclaimed = await _cleanup_evidence_tombstone(existing, data_root)
        return _removal_result(
            run_id, evidence_kind,
            "completed" if completed else "pending_cleanup",
            reclaimed if completed else 0,
            None,
        )

    state = run.get("video_state") if evidence_kind == "video" else run.get("trace_state")
    path_value = run.get("video_path") if evidence_kind == "video" else run.get("mouse_trace_path")
    if state != "attached" or not path_value:
        return _removal_result(run_id, evidence_kind, "already_unavailable", 0, None)

    artifact, relative_path = _managed_evidence_artifact(
        data_root, run_id, evidence_kind, path_value,
    )
    fingerprint = _file_fingerprint(artifact)
    artifact_ref = (
        f"run:{run_id}:video:{str(fingerprint['sha256'])[:16]}"
        if evidence_kind == "video"
        else f"run:{run_id}:trace"
    )
    tombstones.append({
        "run_id": run_id,
        "evidence_kind": evidence_kind,
        "owner_id": user_id,
        "artifact_relpath": relative_path,
        "expected_sha256": fingerprint["sha256"],
        "expected_size": fingerprint["size"],
    })
    file_store.write_json(_EVIDENCE_TOMBSTONES, tombstones)

    if evidence_kind == "video":
        run["video_path"] = None
        run["video_state"] = "unavailable"
        run["pending_video_path"] = None
        run["video_error"] = "removed_by_user"
    else:
        run["mouse_trace_path"] = None
        run["trace_state"] = "unavailable"
        run["pending_trace_path"] = None
        run["trace_error"] = "removed_by_user"
    run["updated_at"] = _utc_now()
    _save_run(run)

    tombstone = {
        "run_id": run_id,
        "evidence_kind": evidence_kind,
        "owner_id": user_id,
        "artifact_relpath": relative_path,
        "expected_sha256": fingerprint["sha256"],
        "expected_size": fingerprint["size"],
    }
    completed, reclaimed = await _cleanup_evidence_tombstone(tombstone, data_root)
    return _removal_result(
        run_id, evidence_kind,
        "completed" if completed else "pending_cleanup",
        reclaimed if completed else 0,
        artifact_ref,
    )


def is_kovaak_run_source_deleted(user_id: str, source_key: str) -> bool:
    """run 删除后的 source_key 抑制：KovaaK 源 CSV 仍在游戏目录，不抑制的话
    周期扫描会按同一 source_key 把它重新导入成新 run（删除等于没删）。"""
    if not source_key:
        return False
    entries = file_store.read_json(_DELETED_SOURCE_KEYS) or []
    return any(
        isinstance(e, dict)
        and e.get("user_id") == user_id
        and e.get("source_key") == source_key
        for e in entries
    )


async def delete_kovaak_run(
    run_id: int,
    user_id: str,
    data_root: str | Path,
) -> dict[str, object]:
    """删除整个 run（[ac P0-5 2026-10-11] 点点拍板三层清理后为级联语义）：
    关联分析产物级联删除（done/failed 的分析记录+工作区+孤立工作区；活动分析
    仍拒绝）→ 证据文件（走证据墓碑，失败留待对账）→ source_key 抑制 → 移除
    run 目录。Run-owned 录像与 Raw 只随本动作（用户手动删记录）删除。"""
    run = _load_run(run_id)
    if run is None:
        raise LookupError("kovaak run not found")
    if run.get("user_id") != user_id:
        raise PermissionError("kovaak run is not owned by this user")

    from . import queue as analysis_queue

    cascade = await analysis_queue.delete_sessions_for_run(run_id, user_id)

    reclaimed = int(cascade.get("reclaimed_bytes", 0))
    for evidence_kind in ("video", "raw"):
        removal = await remove_run_evidence(run_id, user_id, evidence_kind, data_root)
        reclaimed += int(removal.get("reclaimed_bytes", 0))

    source_key = run.get("source_key")
    if isinstance(source_key, str) and source_key and not is_kovaak_run_source_deleted(user_id, source_key):
        entries = file_store.read_json(_DELETED_SOURCE_KEYS) or []
        entries.append({
            "user_id": user_id,
            "source_key": source_key,
            "deleted_at": _utc_now(),
        })
        file_store.write_json(_DELETED_SOURCE_KEYS, entries)

    meta_rel = _run_meta_path(run_id)
    if file_store.stat_json(meta_rel) is not None:
        file_store.delete_file(meta_rel)
    with _RUN_DIRECTORY.lock:
        _RUN_DIRECTORY.invalidate()
    _RUN_META_CACHE.pop(run_id, None)

    run_dir = Path(data_root) / _RUNS_DIR / str(run_id)
    if run_dir.is_dir():
        shutil.rmtree(run_dir)
    return {"deleted_run_id": run_id, "reclaimed_bytes": reclaimed}


async def reconcile_run_evidence_deletions(
    data_root: str | Path,
) -> dict[str, int]:
    tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
    outcome = {"completed": 0, "failed": 0}
    for row in tombstones:
        completed, _reclaimed = await _cleanup_evidence_tombstone(row, data_root)
        outcome["completed" if completed else "failed"] += 1
    return outcome


def _owned_artifact_names(run: dict, data_root: str | Path) -> dict[str, str]:
    """Managed evidence file names -> storage bucket.

    Managed video/raw artifacts are always direct children of the run root
    (``_managed_evidence_artifact`` enforces it), so name equality inside the
    flat run directory is equivalent to the resolved-path set it replaces —
    without paying a ``Path.resolve()`` per walked file.
    """
    owned: dict[str, str] = {}
    run_id = int(run["id"])
    candidates: list[tuple[str, str, object]] = [
        ("video", "video", run.get("video_path") if run.get("video_state") == "attached" else None),
        ("raw", "raw", run.get("mouse_trace_path") if run.get("trace_state") == "attached" else None),
    ]
    for kind, bucket, path_value in candidates:
        if not path_value:
            continue
        try:
            artifact, _relpath = _managed_evidence_artifact(
                data_root, run_id, kind, path_value,
            )
        except ValueError:
            continue
        owned[artifact.name] = bucket
        if kind == "video":
            owned[_video_receipt_path(artifact).name] = bucket
    return owned


def _scan_run_storage(run: dict, data_root: str | Path) -> dict[str, object]:
    """Pure read/scan: classify every regular file under runs/{id}/ except
    meta.json. No hashing, no writes — safe to run inside asyncio.to_thread.
    """
    run_id = int(run["id"])
    root = _run_root(data_root, run_id)
    owned = _owned_artifact_names(run, data_root)
    totals = {"video_bytes": 0, "raw_bytes": 0, "other_bytes": 0}
    files: dict[str, dict[str, object]] = {}
    if root.is_dir():
        for directory, _subdirs, names in os.walk(root, followlinks=False):
            for name in names:
                if name == "meta.json":
                    continue
                candidate = Path(directory) / name
                try:
                    metadata = candidate.lstat()
                except OSError:
                    continue
                if candidate.is_symlink() or not stat.S_ISREG(metadata.st_mode):
                    continue
                in_run_root = "/" not in candidate.relative_to(root).as_posix()
                relpath = f"runs/{run_id}/{candidate.relative_to(root).as_posix()}"
                bucket = owned.get(name) if in_run_root else None
                size = metadata.st_size
                if bucket == "video":
                    totals["video_bytes"] += size
                elif bucket == "raw":
                    totals["raw_bytes"] += size
                else:
                    bucket = "other"
                    totals["other_bytes"] += size
                files[relpath] = {
                    "bucket": bucket,
                    "size": size,
                    "mtime_ns": metadata.st_mtime_ns,
                }
    return {
        "schema_version": _STORAGE_LEDGER_VERSION,
        "video_bytes": totals["video_bytes"],
        "raw_bytes": totals["raw_bytes"],
        "other_bytes": totals["other_bytes"],
        "files": files,
    }


def _storage_ledger_is_current(run: dict, data_root: str | Path) -> bool:
    ledger = run.get(_STORAGE_LEDGER_KEY)
    if not isinstance(ledger, dict) or ledger.get("schema_version") != _STORAGE_LEDGER_VERSION:
        return False
    run_id = int(run["id"])
    validated = _LEDGER_VALIDATED_DIR_MTIME.get(run_id)
    if validated is None:
        return False
    return _run_dir_mtime_ns(run_id, data_root) == validated


def _adopt_run_storage_ledger(run: dict, ledger: dict[str, object], data_root: str | Path) -> None:
    """Persist one freshly scanned ledger (self-heal write happens on the
    event loop; the pure scan runs in to_thread at the call sites)."""
    run_id = int(run["id"])
    existing = run.get(_STORAGE_LEDGER_KEY)
    if not isinstance(existing, dict) or existing != ledger:
        run[_STORAGE_LEDGER_KEY] = ledger
        try:
            _save_run(run)
        except OSError:
            log.exception("run %s storage ledger write-back failed", run.get("id"))
    dir_mtime = _run_dir_mtime_ns(run_id, data_root)
    if dir_mtime is not None:
        _LEDGER_VALIDATED_DIR_MTIME[run_id] = dir_mtime


def _scan_orphan_storage(data_root: str | Path) -> int:
    """实测 runs/orphans/ 的字节数（这些文件不属于任何 run，台账扫不到）。

    之前完全不计入 storage：实测 72 个 mp4 共 3.0GB 在用户眼里"不存在"，
    但它确实占盘。单列 orphan_quarantine 分类——它们够不到"未完成采集"的
    明细与删除入口，混进去会让分类数字和列表对不上。
    """
    root = Path(data_root) / "runs" / "orphans"
    if not root.is_dir():
        return 0
    total = 0
    for candidate in root.iterdir():
        try:
            metadata = candidate.lstat()
        except OSError:
            continue
        if candidate.is_symlink() or not stat.S_ISREG(metadata.st_mode):
            continue
        total += metadata.st_size
    return total


async def run_storage_usage(
    user_id: str, data_root: str | Path,
) -> dict[str, int]:
    def _collect() -> tuple[list[dict], dict[int, dict[str, object]], int]:
        runs = _all_runs(user_id)
        stale = [run for run in runs if not _storage_ledger_is_current(run, data_root)]
        scanned = {int(run["id"]): _scan_run_storage(run, data_root) for run in stale}
        return runs, scanned, _scan_orphan_storage(data_root)

    runs, scanned, orphan_bytes = await asyncio.to_thread(_collect)
    for run in runs:
        ledger = scanned.get(int(run["id"]))
        if ledger is not None:
            _adopt_run_storage_ledger(run, ledger, data_root)
    totals = {
        "run_video_bytes": 0,
        "run_raw_bytes": 0,
        "incomplete_recovery_bytes": 0,
        "orphan_quarantine_bytes": orphan_bytes,
    }
    for run in runs:
        ledger = run.get(_STORAGE_LEDGER_KEY)
        if not isinstance(ledger, dict):
            continue
        totals["run_video_bytes"] += int(ledger.get("video_bytes") or 0)
        totals["run_raw_bytes"] += int(ledger.get("raw_bytes") or 0)
        totals["incomplete_recovery_bytes"] += int(ledger.get("other_bytes") or 0)
    return totals


def _incomplete_reason(path: Path) -> str:
    name = path.name.casefold()
    if "partial" in name or "recovery" in name or name.endswith(".tmp"):
        return "interrupted_finalization"
    return "unclassified_capture_artifact"


def _incomplete_item(
    *,
    owner_id: str,
    run_id: int,
    relative_path: str,
    size_bytes: int,
    mtime_ns: int,
) -> dict[str, object]:
    item_key = json.dumps(
        {
            "owner_id": owner_id,
            "run_id": run_id,
            "relative_path": relative_path,
            "size": size_bytes,
            "mtime_ns": mtime_ns,
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    item_ref = f"incomplete:{hashlib.sha256(item_key.encode('utf-8')).hexdigest()[:32]}"
    return {
        "schema_version": "incomplete_capture_item.v1",
        "item_ref": item_ref,
        "run_ref": f"run:{run_id}",
        "size_bytes": int(size_bytes),
        "reason": _incomplete_reason(Path(relative_path)),
        "removable": True,
        "impact": {
            "code": "incomplete_recovery_only",
            "message": (
                "Only this incomplete recovery artifact will be removed; "
                "Run evidence and user source files are unchanged."
            ),
        },
        "created_at": datetime.fromtimestamp(
            mtime_ns / 1_000_000_000, tz=timezone.utc,
        ).isoformat().replace("+00:00", "Z"),
        "_relative_path": relative_path,
    }


async def list_incomplete_capture_items(
    owner_id: str,
    data_root: str | Path,
) -> list[dict[str, object]]:
    def _collect() -> tuple[list[dict], dict[int, dict[str, object]]]:
        runs = _all_runs(owner_id)
        stale = [run for run in runs if not _storage_ledger_is_current(run, data_root)]
        scanned = {int(run["id"]): _scan_run_storage(run, data_root) for run in stale}
        return runs, scanned

    runs, scanned = await asyncio.to_thread(_collect)
    for run in runs:
        ledger = scanned.get(int(run["id"]))
        if ledger is not None:
            _adopt_run_storage_ledger(run, ledger, data_root)
    items: list[dict[str, object]] = []
    for run in runs:
        run_id = int(run["id"])
        ledger = run.get(_STORAGE_LEDGER_KEY)
        if not isinstance(ledger, dict):
            continue
        files = ledger.get("files")
        if not isinstance(files, dict):
            continue
        for relative_path in sorted(files):
            entry = files[relative_path]
            if not isinstance(entry, dict) or entry.get("bucket") != "other":
                continue
            items.append(_incomplete_item(
                owner_id=owner_id,
                run_id=run_id,
                relative_path=relative_path,
                size_bytes=int(entry.get("size") or 0),
                mtime_ns=int(entry.get("mtime_ns") or 0),
            ))
    return items


def _resolve_incomplete_relpath(
    data_root: str | Path,
    run_id: int,
    relative_path: str,
) -> Path:
    if (
        not relative_path
        or "\\" in relative_path
        or any(part in {"", ".", ".."} for part in relative_path.split("/"))
    ):
        raise ValueError("stored incomplete capture path is invalid")
    root = Path(data_root).resolve()
    run_root = (root / "runs" / str(run_id)).resolve()
    candidate = (root / Path(*relative_path.split("/"))).resolve()
    try:
        candidate.relative_to(run_root)
    except ValueError as error:
        raise ValueError("stored incomplete capture path escapes the Run root") from error
    return candidate


async def _cleanup_incomplete_capture_tombstone(
    tombstone: dict[str, object],
    data_root: str | Path,
) -> tuple[bool, int]:
    item_ref = str(tombstone["item_ref"])
    try:
        artifact = _resolve_incomplete_relpath(
            data_root,
            int(tombstone["run_id"]),
            str(tombstone["artifact_relpath"]),
        )
        reclaimed = 0
        try:
            metadata = artifact.lstat()
        except FileNotFoundError:
            metadata = None
        if metadata is not None:
            if artifact.is_symlink() or not stat.S_ISREG(metadata.st_mode):
                raise OSError("incomplete capture artifact is not a regular file")
            observed = _file_fingerprint(artifact)
            if (
                observed["sha256"] != tombstone["expected_sha256"]
                or int(observed["size"]) != int(tombstone["expected_size"])
            ):
                raise OSError("incomplete capture fingerprint changed before cleanup")
            reclaimed = metadata.st_size
            artifact.unlink()
    except (OSError, ValueError):
        all_tombstones = file_store.read_json(_INCOMPLETE_TOMBSTONES) or []
        for t in all_tombstones:
            if t.get("item_ref") == item_ref:
                t["cleanup_state"] = "failed"
                t["cleanup_attempts"] = int(t.get("cleanup_attempts", 0)) + 1
                t["last_error_code"] = "artifact_cleanup_failed"
        file_store.write_json(_INCOMPLETE_TOMBSTONES, all_tombstones)
        return False, 0
    all_tombstones = file_store.read_json(_INCOMPLETE_TOMBSTONES) or []
    for t in all_tombstones:
        if t.get("item_ref") == item_ref:
            t["cleanup_state"] = "completed"
            t["cleanup_attempts"] = int(t.get("cleanup_attempts", 0)) + 1
            t["last_error_code"] = None
            t["reclaimed_bytes"] = reclaimed
    file_store.write_json(_INCOMPLETE_TOMBSTONES, all_tombstones)
    return True, reclaimed


async def remove_incomplete_capture_item(
    owner_id: str,
    item_ref: str,
    data_root: str | Path,
) -> dict[str, object] | None:
    all_tombstones = file_store.read_json(_INCOMPLETE_TOMBSTONES) or []
    existing = None
    for t in all_tombstones:
        if t.get("item_ref") == item_ref and t.get("owner_id") == owner_id:
            existing = t
            break
    if existing is not None:
        if existing.get("cleanup_state") == "completed":
            return {
                "schema_version": "incomplete_capture_removal.v1",
                "item_ref": item_ref,
                "removal_state": "already_unavailable",
                "reclaimed_bytes": 0,
                "impact": {
                    "code": "incomplete_recovery_only",
                    "message": "The incomplete recovery artifact is already unavailable.",
                },
            }
        completed, reclaimed = await _cleanup_incomplete_capture_tombstone(existing, data_root)
        return {
            "schema_version": "incomplete_capture_removal.v1",
            "item_ref": item_ref,
            "removal_state": "completed" if completed else "pending_cleanup",
            "reclaimed_bytes": reclaimed,
            "impact": {
                "code": "incomplete_recovery_only",
                "message": "Only the incomplete recovery artifact is affected.",
            },
        }
    current = {
        str(item["item_ref"]): item
        for item in await list_incomplete_capture_items(owner_id, data_root)
    }.get(item_ref)
    if current is None:
        return None
    run_ref = str(current["run_ref"])
    run_id = int(run_ref.split(":", 1)[1])
    artifact = _resolve_incomplete_relpath(
        data_root, run_id, str(current["_relative_path"]),
    )
    fingerprint = _file_fingerprint(artifact)
    all_tombstones.append({
        "item_ref": item_ref,
        "owner_id": owner_id,
        "run_id": run_id,
        "artifact_relpath": current["_relative_path"],
        "expected_sha256": fingerprint["sha256"],
        "expected_size": fingerprint["size"],
    })
    file_store.write_json(_INCOMPLETE_TOMBSTONES, all_tombstones)
    all_tombstones = file_store.read_json(_INCOMPLETE_TOMBSTONES) or []
    for t in all_tombstones:
        if t.get("item_ref") == item_ref:
            completed, reclaimed = await _cleanup_incomplete_capture_tombstone(t, data_root)
            return {
                "schema_version": "incomplete_capture_removal.v1",
                "item_ref": item_ref,
                "removal_state": "completed" if completed else "pending_cleanup",
                "reclaimed_bytes": reclaimed,
                "impact": {
                    "code": "incomplete_recovery_only",
                    "message": "Only the incomplete recovery artifact is affected.",
                },
            }
    return None


async def resolve_storage_reveal_path(
    owner_id: str,
    kind: str,
    run_id: int | None,
    item_ref: str | None,
    data_root: str | Path,
) -> Path:
    """「打开文件位置」的路径解析：输入条目 id/kind，输出一个存在的本地文件。

    安全合同：路径只在后端解析、只用于调起系统文件管理器，绝不下发前端；
    越权（他人 Run）、未 attached、路径逃出托管 Run 根、文件不存在时分别以
    PermissionError / LookupError / ValueError / FileNotFoundError 失败。
    """
    if kind in {"run_video", "run_raw"}:
        if run_id is None:
            raise ValueError("run_id is required for run evidence reveal")
        run = _load_run(int(run_id))
        if run is None:
            raise LookupError("kovaak run not found")
        if run.get("user_id") != owner_id:
            raise PermissionError("kovaak run is not owned by this user")
        state_key = "video_state" if kind == "run_video" else "trace_state"
        path_key = "video_path" if kind == "run_video" else "mouse_trace_path"
        state = run.get(state_key)
        path_value = run.get(path_key)
        if state != "attached" or not path_value:
            raise LookupError("run evidence is not attached")
        artifact, _relative_path = _managed_evidence_artifact(
            data_root, int(run_id), "video" if kind == "run_video" else "raw",
            path_value,
        )
    elif kind == "incomplete_capture":
        if not item_ref:
            raise ValueError("item_ref is required for incomplete capture reveal")
        current = {
            str(item["item_ref"]): item
            for item in await list_incomplete_capture_items(owner_id, data_root)
        }.get(item_ref)
        if current is None:
            raise LookupError("incomplete capture item not found")
        artifact = _resolve_incomplete_relpath(
            data_root,
            int(str(current["run_ref"]).split(":", 1)[1]),
            str(current["_relative_path"]),
        )
    else:
        raise ValueError("reveal kind must be run_video, run_raw or incomplete_capture")
    if not artifact.is_file():
        raise FileNotFoundError("revealed artifact is missing on disk")
    return artifact


async def reconcile_run_videos(data_root: str | Path) -> dict[str, int]:
    await reconcile_run_evidence_deletions(data_root)
    runs_root = (Path(data_root) / "runs").resolve()
    quarantine_root = runs_root / "orphans"
    outcome = {"attached": 0, "retryable": 0, "unavailable": 0, "quarantined": 0}

    for run in await asyncio.to_thread(_all_runs):
        if run.get("video_state") != "attached":
            continue
        video_path = run.get("video_path")
        if video_path and Path(video_path).is_file():
            continue
        await mark_run_video_evidence_missing(run["id"], run["user_id"])
        outcome["unavailable"] += 1

    for run in await asyncio.to_thread(_all_runs):
        if run.get("video_state") != "pending":
            continue
        pending_path = run.get("pending_video_path")
        request_digest = run.get("video_request_digest")
        if not pending_path or not isinstance(request_digest, str):
            await mark_run_video_unavailable(
                run["id"], run["user_id"], "video_pending_state_invalid",
            )
            outcome["unavailable"] += 1
            continue
        try:
            candidate, _request_id = _managed_run_video_path(
                data_root, run["id"], pending_path,
            )
        except ValueError:
            await mark_run_video_unavailable(
                run["id"], run["user_id"], "video_managed_path_invalid",
                expected_pending_video_path=pending_path,
                expected_request_digest=request_digest,
            )
            outcome["unavailable"] += 1
            continue
        receipt_path = _video_receipt_path(candidate)
        if not candidate.is_file() or not receipt_path.is_file():
            await _mark_run_video_waiting(
                run["id"], run["user_id"], pending_path, request_digest,
            )
            outcome["retryable"] += 1
            continue
        try:
            await attach_run_video(
                run["id"],
                run["user_id"],
                candidate,
                expected_pending_video_path=pending_path,
                expected_request_digest=request_digest,
                data_root=data_root,
            )
        except (OSError, ValueError):
            for artifact in (candidate, receipt_path):
                if _quarantine_run_video_file(artifact, quarantine_root):
                    outcome["quarantined"] += 1
            await mark_run_video_unavailable(
                run["id"], run["user_id"], "video_receipt_invalid",
                expected_pending_video_path=pending_path,
                expected_request_digest=request_digest,
            )
            outcome["unavailable"] += 1
        else:
            outcome["attached"] += 1

    if not runs_root.is_dir():
        return outcome
    candidates = await asyncio.to_thread(
        lambda: [path for path in runs_root.rglob("*") if _is_app_video_artifact(path) and path.is_file()]
    )
    referenced: set[Path] = set()
    for run in await asyncio.to_thread(_all_runs):
        for value in (run.get("video_path"), run.get("pending_video_path")):
            if not value:
                continue
            video = Path(value).resolve()
            referenced.add(video)
            referenced.add(_video_receipt_path(video))
    tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
    for t in tombstones:
        if t.get("evidence_kind") != "video":
            continue
        try:
            video = _resolve_evidence_relpath(
                data_root, int(t["run_id"]), "video", t["artifact_relpath"],
            )
        except ValueError:
            continue
        referenced.update({video, _video_receipt_path(video)})
    for candidate in candidates:
        try:
            candidate.relative_to(quarantine_root)
            continue
        except ValueError:
            pass
        if candidate.resolve() in referenced:
            continue
        if _quarantine_run_video_file(candidate, quarantine_root):
            outcome["quarantined"] += 1
    return outcome


async def begin_mouse_trace_attach(
    run_id: int, user_id: str, pending_trace_path: str | Path,
) -> Optional[dict]:
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    run["mouse_trace_path"] = None
    run["trace_state"] = "pending"
    run["pending_trace_path"] = str(pending_trace_path)
    run["trace_error"] = None
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def mark_mouse_trace_waiting(
    run_id: int,
    user_id: str,
    *,
    expected_pending_trace_path: str | Path | None = None,
    pending_echo: dict[str, object] | None = None,
) -> Optional[dict]:
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if expected_pending_trace_path is not None:
        if run.get("trace_state") != "pending":
            return run
        if run.get("pending_trace_path") != str(expected_pending_trace_path):
            return run
    run["mouse_trace_path"] = None
    run["trace_state"] = "pending"
    run["pending_trace_path"] = None
    run["trace_error"] = "trace_waiting_snapshot"
    if pending_echo is not None:
        run["trace_pending_echo"] = pending_echo
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def mark_mouse_trace_unavailable(
    run_id: int,
    user_id: str,
    error: str,
    *,
    expected_pending_trace_path: str | Path | None = None,
    receipt_echo: dict[str, object] | None = None,
    pending_echo: dict[str, object] | None = None,
    preserve_fine_verdict: bool = False,
) -> Optional[dict]:
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if (
        preserve_fine_verdict
        and run.get("trace_state") == "unavailable"
        and run.get("trace_error")
        and run.get("trace_error") != "trace_waiting_snapshot"
    ):
        return run
    if expected_pending_trace_path is not None:
        if run.get("trace_state") != "pending":
            return run
        if run.get("pending_trace_path") != str(expected_pending_trace_path):
            return run
    run["mouse_trace_path"] = None
    run["trace_state"] = "unavailable"
    run["pending_trace_path"] = None
    run["trace_error"] = error
    if receipt_echo is not None:
        run["trace_receipt_echo"] = receipt_echo
    if pending_echo is not None:
        run["trace_pending_echo"] = pending_echo
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


async def attach_mouse_trace(
    run_id: int,
    user_id: str,
    trace_path: str,
    *,
    expected_pending_trace_path: str | Path | None = None,
) -> Optional[dict]:
    read_mouse_snapshot(trace_path)
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if expected_pending_trace_path is not None:
        if run.get("trace_state") != "pending":
            return run
        if run.get("pending_trace_path") != str(expected_pending_trace_path):
            return run
    run["mouse_trace_path"] = trace_path
    run["trace_state"] = "attached"
    run["pending_trace_path"] = None
    run["trace_error"] = None
    run["updated_at"] = _utc_now()
    _save_run(run)
    return run


_ORPHAN_MATCH_TOLERANCE_MS = 2_000


def _mouse_snapshot_span(path: Path) -> Optional[tuple[int, int]]:
    """Return (min_ts, max_ts) of a snapshot file, or None if unreadable/empty."""
    try:
        points = read_mouse_snapshot(path)
    except (OSError, ValueError):
        return None
    if not points:
        return None
    timestamps = [int(point["timestamp_ms"]) for point in points]
    return min(timestamps), max(timestamps)


def _load_orphan_spans(
    orphans_dir: Path,
) -> list[tuple[Path, tuple[int, int]]]:
    """孤儿切片的时间跨度索引（按目录签名缓存）。

    每次启动补跑都会对几十个 trace 不可用的局尝试 heal-from-disk，每个局都
    全量读一遍孤儿仓的 .bin（实测 234 个文件、单次数秒，30 个局累计 145s，
    启动期把事件循环占满）。目录签名 = (mtime_ns, .bin 数量)：新增/删除切片
    会变，同一批候选因此只扫一次。
    """
    if not orphans_dir.is_dir():
        return []
    key = str(orphans_dir)
    try:
        dir_stat = orphans_dir.stat()
    except OSError:
        return []
    candidates = sorted(orphans_dir.glob("*.bin"))
    signature = (dir_stat.st_mtime_ns, len(candidates))
    cached = _ORPHAN_SPAN_CACHE.get(key)
    if cached is not None and cached[0] == signature:
        return list(cached[1])
    spans: list[tuple[Path, tuple[int, int]]] = []
    for candidate in candidates:
        span = _mouse_snapshot_span(candidate)
        if span is not None:
            spans.append((candidate, span))
    _ORPHAN_SPAN_CACHE[key] = (signature, list(spans))
    return spans


def _match_orphan_span(
    spans: list[tuple[Path, tuple[int, int]]],
    start_ms: int,
    end_ms: int,
    run_id: int,
    user_id: str,
) -> Optional[Path]:
    """Find the quarantined trace that belongs to this run's window, uniquely.

    reconcile 清扫会把无引用切片平铺收进 runs/orphans/（局归属丢失）；切片内
    的点带 epoch 时间戳，可用局窗口回配。命中不唯一（孤儿多候选或其他局窗口
    同样命中）即放弃，宁可留孤儿也不冒险认领错数据。
    """
    low = start_ms - _ORPHAN_MATCH_TOLERANCE_MS
    high = end_ms + _ORPHAN_MATCH_TOLERANCE_MS
    hits: list[tuple[Path, tuple[int, int]]] = []
    for candidate, span in spans:
        if span[0] >= low and span[1] <= high:
            hits.append((candidate, span))
    if len(hits) != 1:
        return None
    candidate, (span_low, span_high) = hits[0]
    for other in _all_runs(user_id):
        if other.get("id") == run_id:
            continue
        other_start = other.get("window_start_epoch_ms")
        other_end = other.get("window_end_epoch_ms")
        if not isinstance(other_start, int) or isinstance(other_start, bool):
            continue
        if not isinstance(other_end, int) or isinstance(other_end, bool):
            continue
        if span_low >= other_start - _ORPHAN_MATCH_TOLERANCE_MS and (
            span_high <= other_end + _ORPHAN_MATCH_TOLERANCE_MS
        ):
            return None
    return candidate


def _match_orphan_trace(
    orphans_dir: Path,
    start_ms: int,
    end_ms: int,
    run_id: int,
    user_id: str,
) -> Optional[Path]:
    return _match_orphan_span(
        _load_orphan_spans(orphans_dir), start_ms, end_ms, run_id, user_id,
    )


async def reattach_mouse_trace_from_disk(
    run_id: int,
    user_id: str,
) -> Optional[dict]:
    """[fix 2026-10-09] 重启补跑自愈：回挂磁盘上仍留存的窗口切片 trace 文件。

    v1.4.5~v1.4.9 的补跑预判会把已 attach 的 trace 清成 unavailable（只清
    mouse_trace_path 指针）。切片文件有两个可能去处：仍在 runs/{id}/ 原地；
或已被 reconcile 孤儿清扫收进 runs/orphans/（按窗口时间唯一回配认领，
    拷回本局目录再 attach）。没有可回挂文件时返回 None，调用方照旧走终态。
    """
    run = _load_run(run_id)
    if run is None or run.get("user_id") != user_id:
        return None
    if run.get("trace_state") == "attached":
        return run
    start_ms = run.get("window_start_epoch_ms")
    end_ms = run.get("window_end_epoch_ms")
    from . import config

    runs_root = Path(config.DATA_ROOT) / "runs"
    run_dir = runs_root / str(run_id)
    try:
        in_place = sorted(
            run_dir.glob("trace-*.bin"),
            key=lambda path: path.stat().st_mtime_ns,
            reverse=True,
        )
    except OSError:
        in_place = []
    orphan_hit: Optional[Path] = None
    if (
        isinstance(start_ms, int)
        and not isinstance(start_ms, bool)
        and isinstance(end_ms, int)
        and not isinstance(end_ms, bool)
        and end_ms > start_ms
    ):
        orphan_hit = await asyncio.to_thread(
            _match_orphan_trace,
            runs_root / "orphans", start_ms, end_ms, run_id, user_id,
        )
    candidates: list[tuple[Path, bool]] = [(path, False) for path in in_place]
    if orphan_hit is not None:
        candidates.append((orphan_hit, True))
    for candidate, needs_copy in candidates:
        try:
            points = read_mouse_snapshot(candidate)
        except (OSError, ValueError):
            continue
        if not points:
            continue
        target = candidate
        if needs_copy:
            target = run_dir / f"trace-{uuid4().hex}.bin"
            try:
                run_dir.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(candidate, target)
            except OSError:
                continue
        return await attach_mouse_trace(run_id, user_id, str(target))
    return None


def _normalized_path(path: str | Path) -> Path:
    return Path(path).resolve()


async def reconcile_mouse_traces(data_root: str | Path) -> dict[str, int]:
    await reconcile_run_evidence_deletions(data_root)
    runs_root = Path(data_root) / "runs"
    outcome = {"attached": 0, "unavailable": 0, "quarantined": 0}

    for run in await asyncio.to_thread(_all_runs):
        if run.get("trace_state") != "pending":
            continue
        trace_path = run.get("pending_trace_path")
        if not trace_path:
            continue
        expected_root = (runs_root / str(run["id"])).resolve()
        candidate = Path(trace_path).resolve()
        if not candidate.is_relative_to(expected_root):
            await mark_mouse_trace_unavailable(
                run["id"], run["user_id"], "trace_attach_failed",
                expected_pending_trace_path=trace_path,
            )
            outcome["unavailable"] += 1
            continue
        if not candidate.is_file():
            await mark_mouse_trace_unavailable(
                run["id"], run["user_id"], "trace_attach_failed",
                expected_pending_trace_path=trace_path,
            )
            outcome["unavailable"] += 1
            continue
        try:
            await attach_mouse_trace(
                run["id"], run["user_id"], str(candidate),
                expected_pending_trace_path=trace_path,
            )
        except (OSError, ValueError):
            await mark_mouse_trace_unavailable(
                run["id"], run["user_id"], "trace_quality_insufficient",
                expected_pending_trace_path=trace_path,
            )
            outcome["unavailable"] += 1
        else:
            outcome["attached"] += 1

    orphan_spans = _load_orphan_spans(runs_root / "orphans")
    for run in await asyncio.to_thread(_all_runs):
        if run.get("trace_state") != "attached":
            continue
        trace_path = run.get("mouse_trace_path")
        if trace_path and Path(trace_path).is_file():
            continue
        start_ms = run.get("window_start_epoch_ms")
        end_ms = run.get("window_end_epoch_ms")
        has_window = (
            isinstance(start_ms, int)
            and not isinstance(start_ms, bool)
            and isinstance(end_ms, int)
            and not isinstance(end_ms, bool)
            and end_ms > start_ms
        )
        orphan_hit = None
        if has_window:
            orphan_hit = _match_orphan_span(
                orphan_spans, start_ms, end_ms, run["id"], run["user_id"],
            )
        recovered = False
        if orphan_hit is not None:
            target = runs_root / str(run["id"]) / f"trace-{uuid4().hex}.bin"
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(orphan_hit, target)
            except OSError:
                pass
            else:
                try:
                    await attach_mouse_trace(
                        run["id"], run["user_id"], str(target),
                    )
                except (OSError, ValueError):
                    target.unlink(missing_ok=True)
                else:
                    outcome["attached"] += 1
                    recovered = True
        if not recovered:
            await mark_mouse_trace_unavailable(
                run["id"], run["user_id"], "trace_evidence_missing",
            )
            outcome["unavailable"] += 1

    if not runs_root.is_dir():
        return outcome

    candidates = await asyncio.to_thread(lambda: list(runs_root.rglob("*.bin")))
    referenced: set[Path] = set()
    for run in await asyncio.to_thread(_all_runs):
        for value in (run.get("mouse_trace_path"), run.get("pending_trace_path")):
            if value:
                referenced.add(_normalized_path(value))
    tombstones = file_store.read_json(_EVIDENCE_TOMBSTONES) or []
    for t in tombstones:
        if t.get("evidence_kind") != "raw":
            continue
        try:
            trace = _resolve_evidence_relpath(
                data_root, int(t["run_id"]), "raw", t["artifact_relpath"],
            )
        except ValueError:
            continue
        referenced.add(_normalized_path(trace))
    quarantine_root = runs_root / "orphans"
    for candidate in candidates:
        try:
            candidate.relative_to(quarantine_root)
            continue
        except ValueError:
            pass
        if _normalized_path(candidate) in referenced:
            continue
        quarantine_root.mkdir(parents=True, exist_ok=True)
        destination = quarantine_root / candidate.name
        if destination.exists():
            destination = quarantine_root / f"{candidate.stem}-{uuid4().hex}{candidate.suffix}"
        candidate.replace(destination)
        outcome["quarantined"] += 1
    return outcome
