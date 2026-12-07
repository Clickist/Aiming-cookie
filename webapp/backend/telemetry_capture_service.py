"""Desktop-managed KovaaK's 目标真值遥测采集（telemetry_capture/ 的伴生进程管理）.

点点拍板（2026-09-06）：采集工具随产品分发并自动运行。本服务把仓库
``telemetry_capture/`` 的三个采集脚本作为桌面后端的伴生子进程常驻管理：

- 脚本自带 ``--wait`` / 重附着循环：服务启动即拉起，游戏出现即采、退出即停写、
  重开游戏自动重新附着（每次附着 = 新文件新 clock_map，FORMAT §2.4-5）；
- 监控线程观察游戏进程出现→消失的下降沿，把会话目录里已静止的原始 JSONL 收尾：
  ``cleaner.py`` 清洗分轮 → ``merge_channels.py`` 并旁车 → 托管 cleaned 根；
- 托管 cleaned 根在用户未配置 watch 根时由 ``ensure_managed_watch_root`` 自动
  指给外部遥测导入器（已配置则绝不覆盖）；
- AC 崩溃/被杀时残留的孤儿采集进程与会话目录，由下次启动的扫尾回收（孤儿按
  pid + 进程创建时间精确匹配后才终止，避免误杀回收的 pid）。

全部故障软化：采集/收尾的任何失败只记日志与诊断快照，绝不影响主摄取链路。
安全阀：环境变量 ``AIMING_COOKIE_TELEMETRY_CAPTURE=0`` 整体停用。
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import ctypes
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from . import config, file_store
from .kovaaks_settings_inject import find_game_processes

log = logging.getLogger(__name__)

DISABLE_ENV = "AIMING_COOKIE_TELEMETRY_CAPTURE"
SCRIPTS_DIR_ENV = "TELEMETRY_CAPTURE_DIR"
_MARKER_SCRIPT = "tp1.py"
_RAW_GLOB = "target_poll_out_*.jsonl"
_CAMERA_GLOB = "camera_probe_out_*.jsonl"
_INPUT_NAME = "input_log.jsonl"
_PROCESSED_SUBDIR = "processed"
_PIDS_FILE = "pids.json"
_CHILD_LOG_TAIL_CHARS = 8000
_KNOWN_ATTACH_CAUSES = frozenset({"open_process_denied", "open_process_failed"})
_ATTACH_CAUSE_RE = re.compile(r"cause=([A-Za-z0-9_]+)")
_FINALIZE_TIMEOUT_SECONDS = 300.0
_TERMINATE_TIMEOUT_SECONDS = 5.0
_CUT_RECEIPT_TIMEOUT_SECONDS = 5.0
_CUT_PRE_MARGIN_S = 10.0
_CUT_POST_MARGIN_S = 5.0
_CUT_INPUT_EXTRA_MARGIN_S = 15.0
_INCR_SUBDIR = "incr"

_RESTART_WINDOW_SECONDS = 60.0
_RESTART_MAX_IN_WINDOW = 2

_RUN_CUT_EVENTS: dict[int, threading.Event] = {}
_RUN_CUT_LOCK = threading.Lock()


def run_cut_pending(run_id: int) -> bool:
    """该 run 的按局切窗是否在途（分析侧等待门，进程级注册表）。"""
    with _RUN_CUT_LOCK:
        return run_id in _RUN_CUT_EVENTS


def wait_run_cut(run_id: int, timeout: float) -> bool:
    """阻塞等该 run 的切窗结束；返回结束时是否仍登记（False=已完成/不存在）。"""
    with _RUN_CUT_LOCK:
        event = _RUN_CUT_EVENTS.get(run_id)
    if event is None:
        return False
    event.wait(timeout)
    with _RUN_CUT_LOCK:
        return run_id in _RUN_CUT_EVENTS


def managed_capture_roots(data_root: Path | None = None) -> tuple[Path, Path]:
    """返回 (会话根, 托管 cleaned 根)，均位于 DATA_ROOT 下。"""
    base = Path(data_root) if data_root else config.DATA_ROOT
    root = base / "external-capture"
    return root / "sessions", root / "cleaned"


def _recording_year(session_dir: Path, raw: Path) -> int:
    try:
        anchor = datetime.strptime(session_dir.name, "session-%y%m%d-%H%M%S")
    except ValueError:
        try:
            anchor = datetime.fromtimestamp(raw.stat().st_mtime)
        except OSError:
            return datetime.now().year

    # Raw filenames contain the local month and day but omit the year. A session
    # can stay open across New Year, and a December file can close in January.
    stamp = raw.stem.removeprefix("target_poll_out_")
    candidates = []
    for year in (anchor.year - 1, anchor.year, anchor.year + 1):
        try:
            candidates.append(datetime.strptime(f"{year}{stamp}", "%Y%m%d_%H%M%S"))
        except ValueError:
            continue
    return min(candidates, key=lambda date: abs(date - anchor)).year if candidates else anchor.year


def resolve_scripts_dir() -> Path | None:
    """定位 telemetry_capture/ 脚本目录（env > 打包数据 > 仓库）。"""
    candidates: list[Path] = []
    override = os.environ.get(SCRIPTS_DIR_ENV, "").strip()
    if override:
        candidates.append(Path(override))
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "telemetry_capture")
    repo_root = Path(__file__).resolve().parent.parent.parent
    candidates.append(repo_root / "telemetry_capture")
    for candidate in candidates:
        if (candidate / _MARKER_SCRIPT).is_file():
            return candidate
    return None


def _force_utf8_stdio() -> None:
    """把 stdout/stderr 强制为 utf-8（冻结 bootloader 按系统 locale 初始化 stdio
    且无视 PYTHONIOENCODING，见 1013 巴西报障分诊）。与
    ``desktop_runtime.force_utf8_stdio`` 同逻辑的私有副本：desktop_runtime 模块级
    导入了本模块，反向顶层导入成环、函数内导入又会把 uvicorn/FastAPI 拖进轻量
    采集子进程，故就地内联；两处逻辑须同步维护。
    """
    for stream in (sys.stdout, sys.stderr):
        if stream is not None:
            try:
                stream.reconfigure(
                    encoding="utf-8", errors="replace", line_buffering=True,
                )
            except (AttributeError, OSError, ValueError):
                pass


def run_telemetry_child(script_name: str, argv: list[str]) -> None:
    """desktop-runtime-entry 的 ``--telemetry-child`` 模式。

    打包态 sys.executable 是 frozen 运行时本体，不能 ``python script.py``；
    主程序以脚本为主入口重新执行。脚本依赖按
    文件名同目录解析（tp1/names），先把目录挂上 sys.path。
    """
    _force_utf8_stdio()
    import runpy

    scripts_dir = resolve_scripts_dir()
    if scripts_dir is None:
        raise SystemExit("telemetry capture scripts not found")
    script_path = scripts_dir / script_name
    sys.path.insert(0, str(scripts_dir))
    sys.argv = [str(script_path), *argv]
    runpy.run_path(str(script_path), run_name="__main__")


def _is_managed_cleaned_path(path: Path) -> bool:
    """路径是否长得像托管 cleaned 根（…/external-capture/cleaned）。"""
    return path.name == "cleaned" and path.parent.name == "external-capture"


def ensure_managed_watch_root() -> bool:
    """watch 根未配置时自动指向托管 cleaned 根；已配置/失败一律不动现状。

    唯一例外（1.3.2 修复）：已配置的指针是"托管长相"但指向的目录已不存在
    （1.3.0 存储迁移搬走 DATA_ROOT 后的陈旧遗留——迁移没重写这份配置），
    且当前托管 cleaned 根真实存在时，重指当前托管根。用户自定义路径永不触碰。
    """
    try:
        from . import external_telemetry_store as store

        _, cleaned_root = managed_capture_roots()
        configured = store.get_watch_root()
        if configured is None:
            store.save_watch_root(str(cleaned_root))
            log.info("external telemetry watch root auto-configured to managed root")
            return True
        if (
            configured != cleaned_root
            and str(configured).casefold() != str(cleaned_root).casefold()
            and _is_managed_cleaned_path(configured)
            and not configured.is_dir()
            and cleaned_root.is_dir()
        ):
            store.save_watch_root(str(cleaned_root))
            log.warning(
                "external telemetry watch root repointed from stale managed "
                "path %s -> %s", configured, cleaned_root,
            )
            return True
        return False
    except Exception:
        log.exception("managed external-telemetry watch root auto-config failed")
        return False


def create_telemetry_capture_service() -> TelemetryCaptureService | None:
    try:
        return TelemetryCaptureService()
    except Exception:
        log.exception("telemetry capture service creation failed")
        return None


def _filetime_of(handle: int) -> int | None:
    """进程创建时间（FILETIME 100ns），用于 pid 复用防误杀；不可得返回 None。"""
    class _FT(ctypes.Structure):
        _fields_ = [("lo", ctypes.c_uint32), ("hi", ctypes.c_uint32)]

    kernel32 = ctypes.windll.kernel32
    creation = _FT(); exit_ = _FT(); kernel = _FT(); user = _FT()
    if not kernel32.GetProcessTimes(
        handle, ctypes.byref(creation), ctypes.byref(exit_),
        ctypes.byref(kernel), ctypes.byref(user),
    ):
        return None
    return (creation.hi << 32) | creation.lo


class TelemetryCaptureService:
    """常驻三采集通道 + 游戏退场收尾。见模块 docstring。"""

    def __init__(
        self,
        *,
        data_root: Path | None = None,
        scripts_dir: Path | None = None,
        poll_interval: float = 3.0,
        game_processes_fn=None,
        finalize_grace_seconds: float = 8.0,
        finalize_retry_seconds: float = 60.0,
    ) -> None:
        self.data_root = Path(data_root) if data_root else config.DATA_ROOT
        self.sessions_root, self.cleaned_root = managed_capture_roots(self.data_root)
        self.scripts_dir = Path(scripts_dir) if scripts_dir else resolve_scripts_dir()
        self.poll_interval = poll_interval
        self.finalize_grace_seconds = finalize_grace_seconds
        self.finalize_retry_seconds = finalize_retry_seconds
        self._game_processes_fn = game_processes_fn or find_game_processes
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._children: dict[str, subprocess.Popen] = {}
        self._dead_children: set[str] = set()
        self._child_log_tails: dict[str, str] = {}
        self._session_dir: Path | None = None
        self._game_present = False
        self._state = "idle"
        self._last_error: str | None = None
        self._last_finalize: dict[str, object] = {}
        self._next_finalize_retry_epoch = 0.0
        self._run_cuts: dict[int, str] = {}
        self._last_cut: dict[str, object] = {}
        self._last_cut_freeze_ms: float | None = None
        self._run_cut_rejections: dict[str, int] = {}
        self._run_cut_rejection_details: dict[str, str] = {}
        self._restart_epochs: list[float] = []
        self._restarts_total = 0
        self._restart_exhausted = False
        self._last_restart: dict[str, object] | None = None
        self._receipt_loop: asyncio.AbstractEventLoop | None = None

    def set_receipt_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """登记切窗回执写 run meta 的目标事件循环（desktop_runtime 启动时调用）。

        kovaak_run_store 的其余 run meta 写方全部在 runtime 事件循环线程上，
        此前唯一的 off-loop 写方是切窗线程的整份读改写，旧快照会覆盖 loop 上
        已落的新状态；登记后回执投递回 loop 执行，恢复单写方不变量。
        """
        self._receipt_loop = loop


    def start(self) -> bool:
        """常驻拉起三通道 + 起监控线程。返回是否实际启动。"""
        if os.environ.get(DISABLE_ENV) == "0":
            log.info("telemetry capture disabled via %s", DISABLE_ENV)
            return False
        if self.scripts_dir is None or not (self.scripts_dir / _MARKER_SCRIPT).is_file():
            self._state = "unavailable"
            self._last_error = "scripts_dir_not_found"
            self._persist_diagnostics()
            log.warning("telemetry capture scripts not found; capture stays off")
            return False
        try:
            self.sessions_root.mkdir(parents=True, exist_ok=True)
            self.cleaned_root.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            self._state = "unavailable"
            self._last_error = f"mkdir_failed: {error}"
            self._persist_diagnostics()
            log.warning("telemetry capture session dirs unavailable: %s", error)
            return False

        self._sweep_finished_sessions()
        if self._spawn_session():
            self._state = "capturing"
        self._thread = threading.Thread(
            target=self._monitor_loop, name="telemetry-capture", daemon=True,
        )
        self._thread.start()
        self._persist_diagnostics()
        return True

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=self.poll_interval + 5.0)
            self._thread = None
        self._terminate_children()
        if self._session_dir is not None and any(self._session_dir.glob(_RAW_GLOB)):
            self._state = "pending_finalize"
        else:
            self._state = "idle"
        self._persist_diagnostics()

    def diagnostics(self) -> dict[str, object]:
        session = self._session_dir.name if self._session_dir else None
        child_log_tail = self._collect_child_log_tails()
        return {
            "version": "telemetry_capture.v1",
            "state": self._state,
            "scripts_found": self.scripts_dir is not None
            and (self.scripts_dir / _MARKER_SCRIPT).is_file(),
            "game_present": self._game_present,
            "session": session,
            "children": sorted(self._children),
            "last_error": self._last_error,
            "child_log_tail": child_log_tail,
            "attach_causes": _scan_attach_causes(child_log_tail),
            "session_outputs": self._session_output_counts(),
            "last_finalize": self._last_finalize,
            "last_cut": dict(self._last_cut) if self._last_cut else None,
            "run_cuts_total": len(self._run_cuts),
            "run_cuts_in_flight": sum(
                1 for rid in self._run_cuts if run_cut_pending(rid)
            ),
            "run_cut_rejections": dict(self._run_cut_rejections),
            "run_cut_rejection_details": dict(self._run_cut_rejection_details),
            "freeze_full_scan_fallbacks": _freeze_full_scan_fallbacks(),
            "child_restarts_total": self._restarts_total,
            "last_child_restart": (
                dict(self._last_restart) if self._last_restart else None
            ),
            "restart_exhausted": self._restart_exhausted,
        }

    def _record_run_cut_rejection(self, reason: str) -> None:
        self._run_cut_rejections[reason] = (
            self._run_cut_rejections.get(reason, 0) + 1
        )

    def _session_output_counts(self) -> dict[str, object]:
        counts: dict[str, object] = {
            "target_files": 0,
            "camera_files": 0,
            "input_log": False,
            "input_log_bytes": 0,
        }
        if self._session_dir is not None:
            counts["target_files"] = sum(
                1 for _ in self._session_dir.glob(_RAW_GLOB)
            )
            counts["camera_files"] = sum(
                1 for _ in self._session_dir.glob(_CAMERA_GLOB)
            )
            input_path = self._session_dir / _INPUT_NAME
            counts["input_log"] = input_path.is_file()
            try:
                counts["input_log_bytes"] = input_path.stat().st_size
            except OSError:
                counts["input_log_bytes"] = 0
        return counts

    def _collect_child_log_tails(self) -> dict[str, str] | None:
        tails: dict[str, str] = {}
        if self._session_dir is not None:
            for role in self._children:
                tail = _read_log_tail(self._session_dir / f"{role}.log")
                if tail:
                    tails[role] = tail
        for role, tail in self._child_log_tails.items():
            tails.setdefault(role, tail)
        return tails if tails else None

    def _attach_causes(self) -> dict[str, str]:
        """[fix 病灶B 2026-10-06] 每 role 的附着被拒稳定 cause 码（拒绝记账用）。"""
        return _scan_attach_causes(self._collect_child_log_tails())


    def _monitor_loop(self) -> None:
        while not self._stop_event.wait(self.poll_interval):
            self._check_children_alive()
            try:
                present = bool(self._game_processes_fn())
            except Exception as error:
                log.exception("telemetry capture game detection failed")
                self._last_error = f"game_detect_failed: {error}"
                self._persist_diagnostics()
                continue
            if present == self._game_present:
                if (not present and self._session_dir is not None
                        and any(self._session_dir.glob(_RAW_GLOB))
                        and time.time() >= self._next_finalize_retry_epoch):
                    self._next_finalize_retry_epoch = time.time() + self.finalize_retry_seconds
                    self._run_finalize()
                continue
            self._game_present = present
            self._persist_diagnostics()
            if not present:
                self._stop_event.wait(self.finalize_grace_seconds)
                self._state = "finalizing"
                self._persist_diagnostics()
                self._run_finalize()
                self._state = "capturing"
                self._persist_diagnostics()

    def _check_children_alive(self) -> None:
        """采集子进程死亡可见性 + 自动拉起（滑动窗预算内）。

        [fix 2026-09-30] 子进程 stdout/stderr 已合并落会话目录 {role}.log（此前
        DEVNULL 吞掉一切未捕获异常，rc=1 无从定位）；死亡时把该日志尾部（≤8000
        字符）记入 diagnostics 的 child_log_tail，设置页诊断可见。
        [rb P1-16 2026-10-11] 重启语义已由产品拍板（自动拉起，60s 窗最多 2 次）：
        预算内即按同 role、同会话目录重新拉起（脚本自带 --wait，拉起不需要游戏
        在场）；预算耗尽或拉起本身失败 → 明确失败（restart_exhausted 稳定 cause
        码 + error 日志 + 诊断投影），设置页状态点据此转红，绝不静默降级。
        """
        for role, child in self._children.items():
            if role in self._dead_children:
                continue
            returncode = child.poll()
            if returncode is None:
                continue
            self._dead_children.add(role)
            self._last_error = f"child_exited: {role} rc={returncode}"
            tail = (
                _read_log_tail(self._session_dir / f"{role}.log")
                if self._session_dir is not None else None
            )
            if tail:
                self._child_log_tails[role] = tail
            log.error(
                "telemetry capture child exited role=%s pid=%s returncode=%s",
                role, child.pid, returncode,
            )
            self._restart_child(role, returncode)
            self._persist_diagnostics()

    def _restart_child(self, role: str, returncode: int) -> None:
        """死亡通道的预算内自动拉起；超限/失败折损为稳定 cause 码（不抛出）。"""
        if self._restart_exhausted:
            self._last_error = f"restart_exhausted: {role} rc={returncode}"
            return
        now = time.time()
        self._restart_epochs = [
            epoch for epoch in self._restart_epochs
            if now - epoch < _RESTART_WINDOW_SECONDS
        ]
        if len(self._restart_epochs) >= _RESTART_MAX_IN_WINDOW:
            self._restart_exhausted = True
            self._last_error = f"restart_exhausted: {role} rc={returncode}"
            log.error(
                "telemetry capture restart budget exhausted role=%s rc=%s "
                "window_s=%.0f max=%d; channel stays down until next session",
                role, returncode, _RESTART_WINDOW_SECONDS, _RESTART_MAX_IN_WINDOW,
            )
            return
        session_dir = self._session_dir
        if session_dir is None:
            self._record_restart_attempt(role, returncode, now, ok=False,
                                         cause="restart_failed_no_session")
            return
        try:
            child = self._spawn_process(
                self._child_command(role, session_dir),
                session_dir=session_dir, role=role,
            )
        except OSError as error:
            self._record_restart_attempt(
                role, returncode, now, ok=False,
                cause=f"restart_failed: {error}",
            )
            return
        self._children[role] = child
        self._dead_children.discard(role)
        self._child_log_tails.pop(role, None)
        self._record_restart_attempt(role, returncode, now, ok=True, cause=None)
        self._write_pids_file()

    def _record_restart_attempt(
        self, role: str, returncode: int, epoch: float, *, ok: bool, cause: str | None,
    ) -> None:
        """记账一次拉起尝试（成功与失败都占预算——失败重试同样不能热循环）。"""
        self._restart_epochs.append(epoch)
        self._restarts_total += 1
        self._last_restart = {
            "role": role,
            "epoch_s": epoch,
            "child_returncode": returncode,
            "ok": ok,
            "cause": cause,
        }
        if ok:
            log.info(
                "telemetry capture child restarted role=%s window_used=%d/%d",
                role, len(self._restart_epochs), _RESTART_MAX_IN_WINDOW,
            )
        else:
            self._last_error = cause
            log.error(
                "telemetry capture child restart failed role=%s cause=%s "
                "window_used=%d/%d",
                role, cause, len(self._restart_epochs), _RESTART_MAX_IN_WINDOW,
            )
            if len(self._restart_epochs) >= _RESTART_MAX_IN_WINDOW:
                self._restart_exhausted = True
                self._last_error = f"restart_exhausted: {role} ({cause})"

    def _run_finalize(self) -> None:
        try:
            self._finalize_dir(self._session_dir)
        except Exception as error:
            self._last_error = f"finalize_failed: {error}"
            log.exception("telemetry capture finalize failed")


    def _report_cut_state(
        self, run_id: int, state: str, error: str | None = None,
    ) -> None:
        try:
            from . import kovaak_run_store

            if self._deliver_cut_receipt_on_loop(run_id, state, error, kovaak_run_store):
                return
            kovaak_run_store.set_run_telemetry_cut_state_sync(
                run_id, config.DESKTOP_LOCAL_PROFILE, state, error,
            )
        except Exception:
            log.exception("telemetry cut state writeback failed run=%s", run_id)

    def _deliver_cut_receipt_on_loop(
        self,
        run_id: int,
        state: str,
        error: str | None,
        kovaak_run_store,
    ) -> bool:
        """把回执投递到 receipt loop 并有界等待；返回 True 表示已按 loop 路径
        处置，调用方不得再跨线程直写。

        单投递语义：提交失败（loop 已关）与等待超时（回执仍挂在 loop 队列稍
        后执行）都绝不直写兜底——直写会重新引入丢更新与后到双写。失败按因分
        类记 error 日志：delivery_loop_unavailable / delivery_pending /
        write_failed（callback 已执行但写盘异常），不静默装正常。
        """
        loop = self._receipt_loop
        if loop is None:
            return False
        try:
            current: asyncio.AbstractEventLoop | None = (
                asyncio.get_running_loop()
            )
        except RuntimeError:
            current = None
        if current is loop:
            kovaak_run_store.set_run_telemetry_cut_state_sync(
                run_id, config.DESKTOP_LOCAL_PROFILE, state, error,
            )
            return True
        outcome: dict[str, str] = {}
        done: concurrent.futures.Future[None] = concurrent.futures.Future()

        def apply_on_loop() -> None:
            try:
                kovaak_run_store.set_run_telemetry_cut_state_sync(
                    run_id, config.DESKTOP_LOCAL_PROFILE, state, error,
                )
                outcome["result"] = "written"
            except Exception as exc:
                outcome["result"] = "write_failed"
                outcome["cause"] = str(exc)
            finally:
                if not done.done():
                    done.set_result(None)

        try:
            loop.call_soon_threadsafe(apply_on_loop)
        except RuntimeError as exc:
            log.error(
                "telemetry cut receipt NOT written run=%s state=%s "
                "cause=delivery_loop_unavailable (%s)", run_id, state, exc,
            )
            return True
        try:
            done.result(timeout=_CUT_RECEIPT_TIMEOUT_SECONDS)
        except TimeoutError:
            log.error(
                "telemetry cut receipt NOT confirmed run=%s state=%s "
                "cause=delivery_pending; delivery stays queued on the runtime "
                "loop (single posting, no cross-thread fallback write)",
                run_id, state,
            )
            return True
        if outcome.get("result") == "write_failed":
            log.error(
                "telemetry cut state writeback failed on loop run=%s "
                "state=%s cause=write_failed (%s)",
                run_id, state, outcome.get("cause"),
            )
        return True

    def request_run_cut(
        self, run_id: int, window_start_ms: int, window_end_ms: int,
    ) -> bool:
        """stats 局窗口的增量遥测切片（fire-and-forget，幂等去重）。

        与 mp4/raw-input 的按局收尾对齐：run 收尾即切，游戏退场时的全量收尾
        仍是兜底（两者轮次会重叠入库一份，选轮按挑战窗贴合度择优，见
        kovaak_run_store._select_external_telemetry_meta）。游戏不在场时跳过
        （退场全量收尾已覆盖）。任何失败只记日志与诊断，不影响主链路。
        """
        if not isinstance(run_id, int) or isinstance(run_id, bool):
            return False
        if run_id in self._run_cuts:
            self._record_run_cut_rejection("duplicate")
            return False
        if (self._session_dir is None or not self._game_present
                or not any(self._session_dir.glob(_RAW_GLOB))):
            if self._session_dir is None:
                reason = "session_missing"
            elif not self._game_present:
                reason = "game_absent"
            else:
                reason = "no_session_outputs"
                attach_denied = ",".join(
                    f"{role}:{cause}"
                    for role, cause in sorted(self._attach_causes().items())
                )
                if attach_denied:
                    self._run_cut_rejection_details[reason] = attach_denied
                else:
                    self._run_cut_rejection_details.pop(reason, None)
            self._record_run_cut_rejection(reason)
            self._report_cut_state(run_id, "rejected", reason)
            return False
        try:
            (self._session_dir / "cuts").mkdir(exist_ok=True)
        except OSError as error:
            self._last_error = f"cut_staging_unavailable: {error}"
            self._record_run_cut_rejection("cut_staging_unavailable")
            self._report_cut_state(run_id, "rejected", "cut_staging_unavailable")
            return False
        self._run_cuts[run_id] = "pending"
        self._report_cut_state(run_id, "accepted")
        event = threading.Event()
        with _RUN_CUT_LOCK:
            _RUN_CUT_EVENTS[run_id] = event
        try:
            thread = threading.Thread(
                target=self._cut_run_window,
                args=(run_id, int(window_start_ms), int(window_end_ms), event),
                name=f"telemetry-cut-run{run_id}", daemon=True,
            )
            thread.start()
        except Exception as error:
            self._run_cuts[run_id] = "spawn_failed"
            self._last_error = f"cut_spawn_failed: {error}"
            self._record_run_cut_rejection("cut_spawn_failed")
            self._report_cut_state(run_id, "failed", f"cut_spawn_failed: {error}")
            with _RUN_CUT_LOCK:
                _RUN_CUT_EVENTS.pop(run_id, None)
            event.set()
            log.exception("telemetry run cut thread spawn failed run=%s", run_id)
            return False
        return True

    def _cut_run_window(
        self, run_id: int, window_start_ms: int, window_end_ms: int,
        event: threading.Event,
    ) -> None:
        _lower_current_thread_priority()
        outcome = "error"
        try:
            outcome = self._cut_run_window_inner(run_id, window_start_ms, window_end_ms)
        except Exception as error:
            self._last_error = f"run_cut_failed: {error}"
            log.exception("telemetry run cut failed run=%s", run_id)
        finally:
            self._run_cuts[run_id] = outcome
            self._report_cut_state(
                run_id, "ok" if outcome == "ok" else "failed",
                None if outcome == "ok" else str(outcome),
            )
            self._last_cut = {
                "run_id": run_id,
                "finished_epoch_s": time.time(),
                "outcome": outcome,
                "freeze_ms": self._last_cut_freeze_ms,
            }
            self._persist_diagnostics()
            with _RUN_CUT_LOCK:
                _RUN_CUT_EVENTS.pop(run_id, None)
            event.set()
        if outcome == "ok":
            log.info(
                "telemetry run cut landed run=%s window=[%s,%s] freeze_ms=%.1f",
                run_id, window_start_ms, window_end_ms,
                self._last_cut_freeze_ms or 0.0,
            )

    def _cut_run_window_inner(
        self, run_id: int, window_start_ms: int, window_end_ms: int,
    ) -> str:
        session_dir = self._session_dir
        assert session_dir is not None
        cut_id = f"cut-run{run_id}-{int(time.time() * 1000)}"
        frozen_dir = session_dir / "cuts" / cut_id
        cut_dir = self.cleaned_root / _INCR_SUBDIR / cut_id
        frozen_dir.mkdir(parents=True, exist_ok=True)
        cut_dir.mkdir(parents=True, exist_ok=True)
        lo = window_start_ms / 1000.0 - _CUT_PRE_MARGIN_S
        hi = window_end_ms / 1000.0 + _CUT_POST_MARGIN_S
        input_lo = lo - _CUT_INPUT_EXTRA_MARGIN_S
        input_hi = hi + _CUT_INPUT_EXTRA_MARGIN_S

        frozen_targets: list[Path] = []
        freeze_t0 = time.perf_counter()
        for raw in sorted(session_dir.glob(_RAW_GLOB)):
            dst = frozen_dir / raw.name
            if _freeze_windowed_jsonl(raw, dst, "target", lo, hi) > 0:
                frozen_targets.append(dst)
        if not frozen_targets:
            return "no_target_data"

        frozen_camera = None
        for camera in sorted(session_dir.glob(_CAMERA_GLOB), key=lambda p: p.name):
            dst = frozen_dir / camera.name
            if _freeze_windowed_jsonl(
                    camera, dst, "camera", lo, hi, count_event="cam") > 0:
                frozen_camera = dst
                break
        input_log = session_dir / _INPUT_NAME
        frozen_input = None
        if input_log.is_file():
            dst = frozen_dir / _INPUT_NAME
            if _freeze_windowed_jsonl(input_log, dst, "input", input_lo, input_hi) > 0:
                frozen_input = dst
        self._last_cut_freeze_ms = (time.perf_counter() - freeze_t0) * 1000.0

        with self._cut_finalize_runner(bundle=frozen_camera is not None and frozen_input is not None) as step:
            outcome = step(
                self._child_argv("cleaner.py")
                + [str(f) for f in frozen_targets]
                + ["--outdir", str(cut_dir),
                   "--epoch-min", repr(lo), "--epoch-max", repr(hi),
                   "--carryover-pre-margin", repr(_CUT_PRE_MARGIN_S)],
                label="cleaner.py",
            )
            if outcome != "ok":
                return f"cleaner_{outcome}"
            index_path = cut_dir / "rounds_index.json"
            if not index_path.is_file():
                return "cleaner_no_index"
            try:
                index = json.loads(index_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return "cut_index_unreadable"
            rounds_by_stem = {
                str(source.get("source", "")): source.get("rounds") or []
                for source in index.get("sources", []) or []
                if isinstance(source, dict)
            }
            merged_any = False
            for target in frozen_targets:
                stem = target.stem
                if not rounds_by_stem.get(f"{stem}.jsonl"):
                    continue
                if frozen_camera is None or frozen_input is None:
                    continue
                merge_outcome = step(
                    self._child_argv("merge_channels.py") + [
                        "--round-dir", str(cut_dir / stem),
                        "--camera", str(frozen_camera),
                        "--input", str(frozen_input),
                        "--year", str(_recording_year(session_dir, session_dir / target.name)),
                    ],
                    label="merge_channels.py",
                )
                merged_any = merged_any or merge_outcome == "ok"
        _remove_tree_quietly(frozen_dir)
        any_rounds = any(
            rounds_by_stem.get(f"{t.stem}.jsonl") for t in frozen_targets
        )
        if not any_rounds:
            return "no_rounds"
        return "ok" if merged_any else "merge_unavailable"

    def _spawn_session(self) -> bool:
        session_dir = self.sessions_root / datetime.now().strftime("session-%y%m%d-%H%M%S")
        try:
            session_dir.mkdir(parents=True)
        except OSError as error:
            self._last_error = f"session_mkdir_failed: {error}"
            return False
        spawned: dict[str, subprocess.Popen] = {}
        try:
            for role in ("target", "camera", "input"):
                spawned[role] = self._spawn_process(
                    self._child_command(role, session_dir),
                    session_dir=session_dir, role=role,
                )
        except OSError as error:
            self._last_error = f"spawn_failed: {error}"
            for child in spawned.values():
                self._terminate_process(child)
            return False
        self._children = spawned
        self._dead_children = set()
        self._child_log_tails = {}
        self._restart_epochs = []
        self._restart_exhausted = False
        self._last_restart = None
        self._session_dir = session_dir
        self._write_pids_file()
        log.info(
            "telemetry capture session started dir=%s pids=%s",
            session_dir.name, {role: child.pid for role, child in spawned.items()},
        )
        return True

    def _child_command(self, role: str, session_dir: Path) -> list[str]:
        """单通道采集子进程的固定 argv（初拉起与死亡重启共用同一拼装）。"""
        if role == "target":
            return self._child_argv("target_poll2.py") + [
                "--run", "--wait", "--out-dir", str(session_dir),
            ]
        if role == "camera":
            return self._child_argv("camera_probe.py") + [
                "--run", "--wait", "--out-dir", str(session_dir),
            ]
        if role == "input":
            return self._child_argv("input_logger.py") + [
                str(session_dir / _INPUT_NAME),
            ]
        raise ValueError(f"unknown capture role: {role}")

    def _spawn_process(
        self, argv: list[str], session_dir: Path, role: str,
    ) -> subprocess.Popen:
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        if os.name == "nt":
            flags |= subprocess.BELOW_NORMAL_PRIORITY_CLASS
        child_env = dict(os.environ,
                         AIMING_COOKIE_OFFSETS_CACHE=str(config.DATA_ROOT / "offsets.local.json"),
                         PYTHONIOENCODING="utf-8",
                         PYTHONUNBUFFERED="1")
        try:
            log_stream = (session_dir / f"{role}.log").open("a", encoding="utf-8")
        except OSError as error:
            log.warning(
                "telemetry capture role log unavailable role=%s (%s); "
                "falling back to DEVNULL", role, error,
            )
            log_stream = None
        try:
            return subprocess.Popen(  # noqa: S603 - argv 由本模块固定拼装
                argv,
                cwd=str(self.scripts_dir),
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=log_stream if log_stream is not None else subprocess.DEVNULL,
                stderr=log_stream if log_stream is not None else subprocess.DEVNULL,
                creationflags=flags,
            )
        finally:
            if log_stream is not None:
                log_stream.close()

    def _child_argv(self, script_name: str) -> list[str]:
        if getattr(sys, "frozen", False):
            return [sys.executable, "--telemetry-child", script_name]
        return [sys.executable, str(self.scripts_dir / script_name)]

    def _terminate_children(self) -> None:
        for child in self._children.values():
            self._terminate_process(child)
        self._children = {}

    @staticmethod
    def _terminate_process(child: subprocess.Popen) -> None:
        if child.poll() is not None:
            return
        child.terminate()
        try:
            child.wait(timeout=_TERMINATE_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            child.kill()
            try:
                child.wait(timeout=_TERMINATE_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                log.warning("telemetry capture child pid=%s unkillable", child.pid)

    def _write_pids_file(self) -> None:
        if self._session_dir is None:
            return
        entries = {}
        for role, child in self._children.items():
            creation = None
            try:
                creation = _filetime_of(int(child._handle))  # noqa: SLF001 - ctypes 句柄
            except Exception:
                creation = None
            entries[role] = {"pid": child.pid, "ctime": creation}
        _atomic_write_json(self._session_dir / _PIDS_FILE, entries)

    def _sweep_finished_sessions(self) -> None:
        """回收旧会话：先杀孤儿采集进程（pid+创建时间双匹配），再补收尾。"""
        try:
            dirs = [d for d in self.sessions_root.iterdir() if d.is_dir()]
        except OSError:
            return
        for old_dir in dirs:
            self._kill_orphans(old_dir)
        for old_dir in dirs:
            if old_dir == self._session_dir:
                continue
            if any(old_dir.glob(_RAW_GLOB)):
                try:
                    self._finalize_dir(old_dir)
                except Exception:
                    log.exception("telemetry capture sweep finalize failed dir=%s", old_dir.name)

    def _kill_orphans(self, session_dir: Path) -> None:
        pids_path = session_dir / _PIDS_FILE
        if os.name != "nt" or not pids_path.is_file():
            return
        try:
            entries = json.loads(pids_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        kernel32 = ctypes.windll.kernel32
        for role, entry in entries.items():
            try:
                pid = int(entry["pid"])
                ctime = int(entry["ctime"])
            except (KeyError, TypeError, ValueError):
                continue
            if ctime <= 0:
                continue
            handle = kernel32.OpenProcess(0x0001 | 0x0800, False, pid)
            if not handle:
                continue
            try:
                if _filetime_of(handle) == ctime:
                    kernel32.TerminateProcess(handle, 1)
                    log.info("telemetry capture orphan terminated role=%s pid=%s", role, pid)
            finally:
                kernel32.CloseHandle(handle)

    def _finalize_dir(self, session_dir: Path | None) -> None:
        if session_dir is None:
            return
        raw_files = sorted(session_dir.glob(_RAW_GLOB))
        if not raw_files:
            return
        camera = _latest_by_name(session_dir.glob(_CAMERA_GLOB))
        input_log = session_dir / _INPUT_NAME
        use_sidecars = camera is not None and input_log.is_file()
        processed_dir = session_dir / _PROCESSED_SUBDIR
        processed_dir.mkdir(exist_ok=True)
        results: dict[str, str] = {}
        merge_status: dict[str, str] = {}
        outcome = self._run_finalize_step(
            self._child_argv("cleaner.py") + [
                str(f) for f in raw_files
            ] + ["--outdir", str(self.cleaned_root)],
            label="cleaner.py",
        )
        index_path = self.cleaned_root / "rounds_index.json"
        if outcome != "ok" or not index_path.is_file():
            for target_file in raw_files:
                results[target_file.stem] = f"cleaner_{outcome}"
            self._last_finalize = {
                "finished_epoch_s": time.time(),
                "session": session_dir.name,
                "sidecars": use_sidecars,
                "merge": merge_status,
                "results": results,
            }
            return
        for target_file in raw_files:
            stem = target_file.stem
            round_dir = self.cleaned_root / stem
            if use_sidecars:
                outcome = self._run_finalize_step(
                    self._child_argv("merge_channels.py") + [
                        "--round-dir", str(round_dir),
                        "--camera", str(camera),
                        "--input", str(input_log),
                        "--year", str(_recording_year(session_dir, target_file)),
                    ],
                    label="merge_channels.py",
                )
                merge_status[stem] = "ok" if outcome == "ok" else outcome
            else:
                merge_status[stem] = "skipped_missing_channels"
            results[stem] = "ok"
            try:
                os.replace(target_file, processed_dir / target_file.name)
            except OSError as error:
                self._last_error = f"archive_pending: {error}"
                results[stem] = "ok_archive_pending"
        self._last_finalize = {
            "finished_epoch_s": time.time(),
            "session": session_dir.name,
            "sidecars": use_sidecars,
            "merge": merge_status,
            "results": results,
        }
        log.info(
            "telemetry capture finalize session=%s results=%s merge=%s",
            session_dir.name, results, merge_status,
        )

    @contextmanager
    def _cut_finalize_runner(self, *, bundle: bool):
        if not bundle or "_run_finalize_step" in vars(self):
            yield self._run_finalize_step
            return

        command = [sys.executable]
        if not getattr(sys, "frozen", False):
            command.append(str(Path(__file__).resolve().parents[2] / "scripts/desktop-runtime-entry.py"))
        command.extend(["--telemetry-child", "finalize_bundle"])
        try:
            child = subprocess.Popen(
                command, cwd=self.scripts_dir, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                text=True, encoding="utf-8", creationflags=_finalize_creation_flags(),
            )
        except OSError as error:
            log.warning("could not start finalize bundle, using separate steps: %s", error)
            yield self._run_finalize_step
            return

        with child, concurrent.futures.ThreadPoolExecutor(max_workers=1) as reader:
            def step(argv, *, label):
                if child.poll() is not None:
                    return self._run_finalize_step(argv, label=label)
                args = argv[len(self._child_argv(label)):]
                try:
                    child.stdin.write(json.dumps([label, args]) + "\n")
                    child.stdin.flush()
                    line = reader.submit(child.stdout.readline).result(_FINALIZE_TIMEOUT_SECONDS)
                    if not line:
                        rc = child.wait(timeout=_TERMINATE_TIMEOUT_SECONDS)
                        if rc:
                            return self._finalize_result(label, subprocess.CompletedProcess(argv, rc, "", ""))
                        raise OSError(f"finalize bundle exited before {label} receipt")
                    rc, out, err = json.loads(line)
                except (OSError, ValueError, TimeoutError, subprocess.TimeoutExpired) as error:
                    child.kill()
                    child.wait()
                    cause = f"{label} timeout after {_FINALIZE_TIMEOUT_SECONDS}s" if isinstance(error, TimeoutError) else str(error)
                    self._last_error = f"finalize_step_failed: {cause}"
                    return "error"
                return self._finalize_result(label, subprocess.CompletedProcess(argv, rc, out, err))

            try:
                yield step
            finally:
                child.stdin.close()
                if child.poll() is None:
                    try:
                        child.wait(timeout=_TERMINATE_TIMEOUT_SECONDS)
                    except subprocess.TimeoutExpired:
                        child.kill()

    def _run_finalize_step(self, argv: list[str], *, label: str) -> str:
        """跑单步收尾子进程；stdout/stderr 落会话 finalize.log；失败折损为返回码。"""
        try:
            completed = subprocess.run(  # noqa: S603 - argv 由本模块固定拼装
                argv,
                cwd=str(self.scripts_dir),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=_FINALIZE_TIMEOUT_SECONDS,
                creationflags=_finalize_creation_flags(),
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            self._last_error = f"finalize_step_failed: {error}"
            return "error"
        return self._finalize_result(label, completed)

    def _finalize_result(self, label: str, completed: subprocess.CompletedProcess) -> str:
        self._append_finalize_log(label, completed)
        if completed.returncode != 0:
            self._last_error = f"finalize_step_exit={completed.returncode}"
            return f"exit_{completed.returncode}"
        return "ok"

    def _append_finalize_log(self, label: str, completed: subprocess.CompletedProcess) -> None:
        if self._session_dir is None:
            return
        log_path = self._session_dir / "finalize.log"
        try:
            with log_path.open("a", encoding="utf-8") as stream:
                stream.write(f"===== {label} exit={completed.returncode}\n")
                if completed.stdout:
                    stream.write(completed.stdout[-8000:])
                if completed.stderr:
                    stream.write(completed.stderr[-8000:])
        except OSError:
            pass

    def _persist_diagnostics(self) -> None:
        snapshot = self.diagnostics()
        snapshot.pop("session", None)
        try:
            file_store.write_json("diagnostics/telemetry-capture.json", snapshot)
        except Exception:
            log.exception("telemetry capture diagnostics write failed")


def _finalize_creation_flags() -> int:
    if os.name == "nt":
        return subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS
    return 0


def _lower_current_thread_priority() -> None:
    """当前线程降到 BELOW_NORMAL（[perf 2026-10-06 A] 切窗线程让路前台游戏）。

    失败只记 debug 不阻断——降优先级是优化不是正确性依赖。
    """
    try:
        ok = ctypes.windll.kernel32.SetThreadPriority(
            ctypes.c_void_p(-2), -1)
    except Exception as error:  # noqa: BLE001 - 非 Windows/ctypes 缺失一律不阻断
        log.debug("telemetry cut thread SetThreadPriority unavailable: %s", error)
        return
    if not ok:
        log.debug("telemetry cut thread SetThreadPriority returned false")


def _latest_by_name(paths) -> Path | None:
    ordered = sorted(paths, key=lambda p: p.name)
    return ordered[-1] if ordered else None


def _read_log_tail(path: Path, max_chars: int = _CHILD_LOG_TAIL_CHARS) -> str | None:
    """读 {role}.log 尾部 ≤max_chars 字符；不可得（无文件/读失败）返回 None。

    按字节从尾部回读（utf-8 最长 4B/字符），起点若撕裂多字节字符由
    errors="replace" 吸收为一个替换符。"""
    try:
        with path.open("rb") as stream:
            size = stream.seek(0, os.SEEK_END)
            stream.seek(max(0, size - max_chars * 4))
            data = stream.read()
    except OSError:
        return None
    text = data.decode("utf-8", errors="replace")
    return text[-max_chars:] if text else None


def _scan_attach_causes(tails: dict[str, str] | None) -> dict[str, str]:
    """[fix 病灶B 2026-10-06] 从 child log 尾部提取每 role 最后一个已知 cause= 码。

    无状态、有界（输入即 _read_log_tail 的尾部文本，诊断随用随算）。只认
    open_process_denied / open_process_failed：未知码不收录、无 token 的 role
    缺席——不编造归因（与前端"未知码原样显示"合同对齐）。
    """
    causes: dict[str, str] = {}
    for role, tail in (tails or {}).items():
        tokens = _ATTACH_CAUSE_RE.findall(tail)
        if tokens and tokens[-1] in _KNOWN_ATTACH_CAUSES:
            causes[role] = tokens[-1]
    return causes


class _FreezeState:
    """单个采集文件切窗增量读的记账（进程级内存态，不持久化 offset）。

    服务重启/换数据目录 → 字典为空/键不同 → 自然全量首扫；无跨进程状态。
    """

    __slots__ = ("channel", "offset", "safe_epoch", "clock_lines", "anchor",
                 "first_delta", "poisoned")

    def __init__(self, channel: str) -> None:
        self.channel = channel
        self.offset = 0
        self.safe_epoch: float | None = None
        self.clock_lines: list[tuple[int, str]] = []
        self.anchor: float | None = None
        self.first_delta: float | None = None
        self.poisoned = False

    def reset(self, channel: str) -> None:
        self.channel = channel
        self.offset = 0
        self.safe_epoch = None
        self.clock_lines = []
        self.anchor = None
        self.first_delta = None


_FREEZE_LOCK = threading.Lock()
_FREEZE_STATE: dict[Path, _FreezeState] = {}
_FREEZE_FULL_SCAN_FALLBACKS = 0


def _freeze_full_scan_fallbacks() -> int:
    return _FREEZE_FULL_SCAN_FALLBACKS


def _freeze_safe_epoch_threshold(channel: str, hi_epoch_s: float) -> float:
    """本局切窗后 offset 的可推进判据：首个数据行 epoch ≥ 阈值处才可推进。

    下一局窗口 lo 只要不早于该阈值（否则守卫回退全量），其所需行必然全部
    位于记账位置之后。target/camera 取「本局 end」（hi 去掉后垫），input 再
    减 extra margin——两通道效果对称：下一局 stats 起点距本局 end ≤10s 时
    回退全量（可观测，见 _FREEZE_FULL_SCAN_FALLBACKS）。
    """
    threshold = hi_epoch_s - _CUT_POST_MARGIN_S
    if channel == "input":
        threshold -= _CUT_INPUT_EXTRA_MARGIN_S
    return threshold


def _freeze_windowed_jsonl(
    src: Path, dst: Path, channel: str, lo_epoch_s: float, hi_epoch_s: float,
    *, count_event: str | None = None,
) -> int:
    """把正在被采集进程追加的 JSONL 按绝对纪元窗冻结成副本。

    各通道锚约定（FORMAT §2.4-5）：target/camera 首行 clock_map 的 t 即纪元锚，
    帧 epoch = 锚 + t；input 的 clock_map 带 t/t_unix（delta = t_unix - t，多次
    出现用于漂移监控），事件 epoch ≈ t + 首个 delta（漂移为毫秒级，远小于切窗
    垫量）。锚行无条件保留；撕裂的尾行（写了一半）直接丢弃。返回保留记录数。

    [perf 2026-10-06 C] 增量读：按文件记账（_FREEZE_STATE）从上次安全推进点
    继续读，clock_map 行由缓存按序重发，输出与全量重读字节级等价。offset 只
    推进到「首个数据行 epoch ≥ 本局 end（input 再减 extra margin）」处，撕裂
    半行下次重读（=现行为等价）。count_event 用于按指定事件返回窗口数据行数。
    全量回退（全部可观测，计入诊断
    freeze_full_scan_fallbacks）：首次见到该文件（正常首扫，不计）、新窗口 lo
    早于记账 safe_epoch（stats 乱序/回放）、文件被截断、poisoned 文件（完整
    坏行——全量读法在此 break 且其后永不可达，增量绝不允许越过，本会话内
    永远回退全量）。
    """
    global _FREEZE_FULL_SCAN_FALLBACKS
    key = Path(src)
    kept = 0
    threshold = _freeze_safe_epoch_threshold(channel, hi_epoch_s)
    with _FREEZE_LOCK:
        state = _FREEZE_STATE.get(key)
        use_incremental = bool(
            state is not None
            and not state.poisoned
            and state.channel == channel
            and state.safe_epoch is not None
            and lo_epoch_s >= state.safe_epoch
        )
        if state is None:
            state = _FreezeState(channel)
            _FREEZE_STATE[key] = state
        elif not use_incremental and state.safe_epoch is not None:
            _FREEZE_FULL_SCAN_FALLBACKS += 1
            if not state.poisoned:
                log.warning(
                    "telemetry freeze full-scan fallback path=%s lo=%s "
                    "safe_epoch=%s poisoned=%s",
                    key.name, lo_epoch_s, state.safe_epoch, state.poisoned,
                )
        if not use_incremental:
            state.reset(channel)
        start = state.offset if use_incremental else 0
        try:
            if key.stat().st_size < start:
                _FREEZE_FULL_SCAN_FALLBACKS += 1
                log.warning(
                    "telemetry freeze truncated-file fallback path=%s", key.name)
                state.reset(channel)
                use_incremental = False
                start = 0
        except OSError:
            return 0
        threshold_pos: int | None = None
        last_nl = start
        pos = start
        try:
            with key.open("rb") as source, \
                    dst.open("w", encoding="utf-8") as target:
                if use_incremental:
                    state.clock_lines = [
                        e for e in state.clock_lines if e[0] < start]
                    for _line_pos, stripped in state.clock_lines:
                        target.write(stripped + "\n")
                        if count_event is None or count_event == "clock_map":
                            kept += 1
                source.seek(start)
                for raw_line in source:
                    line_start = pos
                    pos += len(raw_line)
                    complete = raw_line.endswith(b"\n")
                    stripped = raw_line.decode("utf-8", errors="replace").strip()
                    if not stripped:
                        if complete:
                            last_nl = pos
                        continue
                    try:
                        record = json.loads(stripped)
                    except ValueError:
                        if complete:
                            if not state.poisoned:
                                state.poisoned = True
                                log.warning(
                                    "telemetry freeze poisoned file "
                                    "(complete bad line) path=%s", key.name)
                        break
                    if not isinstance(record, dict):
                        if complete:
                            last_nl = pos
                        continue
                    try:
                        ev = record.get("ev")
                        if channel == "input":
                            if ev == "clock_map":
                                if state.first_delta is None:
                                    state.first_delta = (
                                        float(record["t_unix"]) - float(record["t"])
                                    )
                                state.clock_lines.append((line_start, stripped))
                                target.write(stripped + "\n")
                                if count_event is None or count_event == ev:
                                    kept += 1
                                if complete:
                                    last_nl = pos
                                continue
                            if ev != "m":
                                if complete:
                                    last_nl = pos
                                continue
                            base = state.first_delta
                        elif channel in {"target", "camera"}:
                            if ev == "clock_map":
                                if state.anchor is None:
                                    state.anchor = float(record["t"])
                                state.clock_lines.append((line_start, stripped))
                                target.write(stripped + "\n")
                                if count_event is None or count_event == ev:
                                    kept += 1
                                if complete:
                                    last_nl = pos
                                continue
                            if channel == "target" and ev not in (
                                    None, "frame", "death", "flag"):
                                if complete:
                                    last_nl = pos
                                continue
                            if channel == "camera" and ev != "cam":
                                if complete:
                                    last_nl = pos
                                continue
                            base = state.anchor
                        else:
                            if complete:
                                last_nl = pos
                            continue
                        epoch = None
                        if base is not None:
                            epoch = base + float(record["t"])
                            if lo_epoch_s <= epoch <= hi_epoch_s:
                                target.write(stripped + "\n")
                                if count_event is None or count_event == ev:
                                    kept += 1
                        if complete:
                            last_nl = pos
                            if epoch is not None and threshold_pos is None \
                                    and epoch >= threshold:
                                threshold_pos = line_start
                    except (KeyError, TypeError, ValueError):
                        if complete:
                            last_nl = pos
                        continue
        except OSError:
            return kept
        state.offset = threshold_pos if threshold_pos is not None else last_nl
        state.safe_epoch = threshold
        return kept


def _remove_tree_quietly(path: Path) -> None:
    import shutil

    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:  # noqa: BLE001 - 清理失败不影响产物
        pass


def _atomic_write_json(path: Path, payload: object) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)
