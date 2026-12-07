from __future__ import annotations

import hashlib
import os
from pathlib import Path

from .source_requirements import REPLAY_ONLY_MODES
from .workspace import resolve_managed_session_video


class SourceSnapshotChangedError(ValueError):
    """Frozen Analysis source is missing, unidentified, or no longer the same revision."""


def _read_frozen_source_bytes(kind: str, source: object) -> bytes:
    if not isinstance(source, dict):
        raise SourceSnapshotChangedError(f"source_unavailable: {kind} identity missing")
    fingerprint = source.get("fingerprint")
    if not isinstance(fingerprint, dict) or any(
        fingerprint.get(field) is None for field in ("sha256", "size", "mtime_ns")
    ):
        raise SourceSnapshotChangedError(f"source_unavailable: {kind} identity missing")
    expected = {
        "sha256": fingerprint["sha256"],
        "size": fingerprint["size"],
        "mtime_ns": fingerprint["mtime_ns"],
    }
    if (
        not isinstance(expected["sha256"], str)
        or isinstance(expected["size"], bool)
        or not isinstance(expected["size"], int)
        or expected["size"] < 0
        or isinstance(expected["mtime_ns"], bool)
        or not isinstance(expected["mtime_ns"], int)
    ):
        raise SourceSnapshotChangedError(f"source_unavailable: {kind} identity missing")
    path = source.get("path")
    if not isinstance(path, str) or not path:
        raise SourceSnapshotChangedError(f"source_unavailable: {kind} path missing")
    try:
        with Path(path).open("rb") as stream:
            before = os.fstat(stream.fileno())
            data = stream.read(expected["size"] + 1)
            after = os.fstat(stream.fileno())
    except OSError as exc:
        raise SourceSnapshotChangedError(
            f"source_unavailable: {kind} file missing or unreadable"
        ) from exc
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise SourceSnapshotChangedError(
            f"source_unavailable: {kind} changed while reading"
        )
    actual_sha = hashlib.sha256(data).hexdigest()
    if actual_sha != expected["sha256"] or len(data) != expected["size"]:
        raise SourceSnapshotChangedError(f"source_unavailable: {kind} revision changed")
    return data


def _managed_video_contract(job: dict, input_mode: str) -> tuple[str, str, int] | None:
    path = job.get("video_path")
    if input_mode in REPLAY_ONLY_MODES:
        if not path:
            return None
        managed_path = resolve_managed_session_video(job["id"], path)
        if managed_path is None:
            raise SourceSnapshotChangedError("source_unavailable: managed video missing or path invalid")
        path = str(managed_path)
    elif input_mode not in {"multimodal", "video_fallback"} or job.get("kovaak_run_id") is None:
        return None
    snapshot = job.get("input_snapshot")
    if not isinstance(snapshot, dict):
        raise SourceSnapshotChangedError("source_unavailable: video snapshot missing")
    sources = snapshot.get("sources")
    if not isinstance(sources, dict):
        raise SourceSnapshotChangedError("source_unavailable: video snapshot missing")
    video = sources.get("video")
    if not isinstance(video, dict):
        raise SourceSnapshotChangedError("source_unavailable: video identity missing")
    if "fingerprint" not in video:
        raise SourceSnapshotChangedError("source_unavailable: video identity missing")
    fingerprint = video.get("fingerprint")
    if not isinstance(fingerprint, dict):
        raise SourceSnapshotChangedError("source_unavailable: video identity missing")
    expected_sha = fingerprint.get("sha256")
    expected_size = fingerprint.get("size")
    if (
        not isinstance(expected_sha, str)
        or not expected_sha
        or isinstance(expected_size, bool)
        or not isinstance(expected_size, int)
        or expected_size < 0
    ):
        raise SourceSnapshotChangedError("source_unavailable: video identity missing")
    if not isinstance(path, str) or not path:
        raise SourceSnapshotChangedError("source_unavailable: managed video missing")
    return path, expected_sha, expected_size


def _assert_managed_video_matches_snapshot(job: dict, input_mode: str) -> None:
    contract = _managed_video_contract(job, input_mode)
    if contract is None:
        return
    path, expected_sha, expected_size = contract
    digest = hashlib.sha256()
    observed_size = 0
    try:
        with Path(path).open("rb") as stream:
            before = os.fstat(stream.fileno())
            if before.st_size != expected_size:
                raise SourceSnapshotChangedError(
                    "source_unavailable: managed video revision changed"
                )
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                observed_size += len(chunk)
                digest.update(chunk)
            after = os.fstat(stream.fileno())
    except SourceSnapshotChangedError:
        raise
    except OSError as exc:
        raise SourceSnapshotChangedError(
            "source_unavailable: managed video missing or unreadable"
        ) from exc
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise SourceSnapshotChangedError(
            "source_unavailable: managed video changed while reading"
        )
    if observed_size != expected_size or digest.hexdigest() != expected_sha:
        raise SourceSnapshotChangedError(
            "source_unavailable: managed video revision changed"
        )


def _managed_video_stat_fingerprint(path: str) -> tuple[int, int] | None:
    try:
        observed = os.stat(path)
    except OSError:
        return None
    return (observed.st_size, observed.st_mtime_ns)


def _establish_managed_video_baseline(
    job: dict, input_mode: str,
) -> tuple[int, int] | None:
    """Job 起始验证：全量读+SHA256 定约一次，并固定该刻的 (size, mtime_ns)。

    返回 None = 无托管视频合同（无基线可言），或定约期间 stat 指纹漂移
    （此时后续复核一律走全量哈希路径，语义与旧实现一致）。
    """
    contract = _managed_video_contract(job, input_mode)
    if contract is None:
        return None
    path = contract[0]
    before = _managed_video_stat_fingerprint(path)
    _assert_managed_video_matches_snapshot(job, input_mode)
    after = _managed_video_stat_fingerprint(path)
    if before is not None and before == after:
        return before
    return None


def _assert_managed_video_matches_snapshot_with_baseline(
    job: dict, input_mode: str, baseline: tuple[int, int] | None,
) -> None:
    """基线后的阶段复核：stat 命中基线即零读通过；漂移回退一次全量哈希。

    mtime_ns 非严格稳定（见本模块 :51-54 注释），所以语义是「漂移即触发
    一次重哈希」而不是宣称 stat 等价于内容校验；文件由冻结步骤一次写入、
    无人合法改写，未漂移即与基线全量哈希时的内容一致。
    """
    contract = _managed_video_contract(job, input_mode)
    if contract is None:
        return
    if baseline is not None:
        observed = _managed_video_stat_fingerprint(contract[0])
        if observed == baseline:
            return
    _assert_managed_video_matches_snapshot(job, input_mode)
