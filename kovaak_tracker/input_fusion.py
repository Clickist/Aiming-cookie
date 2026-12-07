"""Dual-source input fusion: raw-input trace + external telemetry inputs.

融合模块（合同：``.zcode/fusion-spec-1005.md``）。输入 Raw Input trace 点列
（``decode_mouse_snapshot_bytes`` 解码；``timestamp_ms`` 为 epoch 毫秒，与
canonical_time_window 天然同域）与遥测事件，输出两类事实供 family 分析器
消费：

- **按压沿序列**（带来源标注）：遥测 inputs L_down 沿（producer 的 shot
  事件）优先，trace buttons bit0 上升沿回填/交叉验证。两源沿时刻差
  |telemetry − trace| <= ``PRESS_EDGE_MATCH_TOLERANCE_MS`` 记为 matched
  （取遥测时刻，残差 = trace − telemetry 进指标 limitation）；仅单源出现的
  沿按其来源保留。实测（run 54101，133:133 沿）：残差中位 2ms、max 18ms，
  20ms 容差下 1:1 全配对。
- **瞄准运动发起时刻序列**：trace dx/dy × ``deg_per_count``（由
  ``cm_per_360`` 与 DPI 反推 counts_per_360 = cm_per_360 × DPI / 2.54）在
  ``MOTION_WINDOW_MS`` 桶上聚合为角速度流；锚事件后的运动发起 = 首个
  （角速度 >= 阈值 且 速度方向朝目标）桶的起点。
- **角位置序列**（``build_angular_position_series``）：窗内 dx/dy 逐点累计
  × deg/count 得 ``(t_ms, yaw_deg, pitch_deg)``（yaw 右正并 wrap ±180，
  pitch 取屏幕约定 dy 正 = 向下 = 增），供 tracking 家族把真实鼠标运动
  （crosshair 遥测恒钉视口中心）投影回运动学分析。

方向朝目标的方位用投影角域（px 偏移 -> atan，与 telemetry_signals 的
rectilinear 投影同一焦距语义；mouse dy 正 = 向下 = pitch 下降，故
pitch 分量取反）。px 线性差在大偏角段会扭曲线性组合的方向判定、产生
数百 ms 量级的长尾发起（run 54095 链锚实测），必须走 atan 角域
（同局 atan 角域 p90 = 108ms）。

模块纯计算、无 IO、结果确定；空输入给空结果（消费方按 unavailable 降级），
参数非法抛 ``InputFusionError``。
"""

from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from collections.abc import Mapping, Sequence


class InputFusionError(ValueError):
    """Invalid fusion input parameters (fail-closed for tampered payloads)."""


FUSION_VERSION = "input_fusion.v1"

PRESS_EDGE_MATCH_TOLERANCE_MS = 20
LEFT_BUTTON_BIT = 1
MOTION_WINDOW_MS = 20
MOTION_ONSET_THRESHOLD_DEG_S = 50.0
MOTION_ONSET_MAX_SEARCH_MS = 1500
VIEWPORT_CENTER_X_PX = 960.0
VIEWPORT_CENTER_Y_PX = 540.0


def counts_per_360(cm_per_360: float, dpi: float) -> float:
    """cm/360 + DPI -> 转 360° 所需鼠标计数（counts = 英寸 × DPI）。"""
    cm = float(cm_per_360)
    dots = float(dpi)
    if not math.isfinite(cm) or not math.isfinite(dots) or cm <= 0 or dots <= 0:
        raise InputFusionError("cm_per_360 and dpi must be positive finite numbers")
    return cm * dots / 2.54


def deg_per_count(cm_per_360: float, dpi: float) -> float:
    """每个鼠标计数对应的角度（deg）：360 / counts_per_360。"""
    return 360.0 / counts_per_360(cm_per_360, dpi)


def left_press_edges(
    points: Sequence[Mapping[str, int]],
    *,
    start_ms: int,
    end_ms: int,
) -> list[int]:
    """trace 点列 -> 窗口内左键（bit0）上升沿时刻，升序。

    与既有 ``_raw_left_button_rising_edges`` 同语义：窗内前一点未按、当前
    点已按即一个沿；窗界外的点不参与状态传递（窗首点无法构成沿）。
    """
    edges: list[int] = []
    previous_pressed: bool | None = None
    for point in points:
        time_ms = int(point["timestamp_ms"])
        if not start_ms <= time_ms < end_ms:
            continue
        pressed = bool(int(point["buttons"]) & LEFT_BUTTON_BIT)
        if previous_pressed is False and pressed:
            edges.append(time_ms)
        previous_pressed = pressed
    return edges


def _ordered_press_matches(trace: list[int], telemetry: list[int], tolerance: int) -> dict[int, int]:
    """Prefix DP. Each row stores only trace prefixes inside this telemetry edge's window.

    Scores compare by count, negative cost, then the two selected index sets.
    Earlier edges occupy higher bits, so equal-cost paths prefer earlier trace
    indices, then earlier telemetry indices. The two sets pair in sorted order.
    """
    previous = [(0, 0, 0, 0)]
    previous_lo = 0
    for j, time in enumerate(telemetry):
        lo = bisect_left(trace, time - tolerance)
        hi = bisect_right(trace, time + tolerance, lo)
        if lo == hi:
            continue
        # To the right of its window, the previous row keeps its last score.
        last = len(previous) - 1
        row = [previous[min(lo - previous_lo, last)]]
        telemetry_bit = 1 << (len(telemetry) - 1 - j)
        for i in range(lo, hi):
            k = i - previous_lo
            count, cost, traces, times = previous[min(k, last)]
            match = (count + 1, cost - abs(trace[i] - time),
                     traces | (1 << (len(trace) - 1 - i)), times | telemetry_bit)
            row.append(max(match, row[-1], previous[min(k + 1, last)]))
        previous, previous_lo = row, lo
    _, _, traces, times = previous[-1]
    trace_indices = (i for i, bit in enumerate(f"{traces:0{len(trace)}b}") if bit == "1")
    telemetry_indices = (j for j, bit in enumerate(f"{times:0{len(telemetry)}b}") if bit == "1")
    return dict(zip(telemetry_indices, trace_indices))


def fuse_press_edges(
    trace_edge_ms: Sequence[int],
    telemetry_edge_ms: Sequence[int],
    *,
    tolerance_ms: int = PRESS_EDGE_MATCH_TOLERANCE_MS,
) -> dict:
    """两源按压沿互备融合：遥测优先，trace 回填/交叉验证。

    容差窗内保序配对：先最大化匹配数，再最小化总绝对残差，并列优先更早的
    trace 沿。matched 对取遥测时刻（来源 ``telemetry``），残差
    = trace − telemetry；仅 trace 出现的沿作为回填（来源 ``trace``）。

    Returns ``{"edges": [...], "validation": {...}}``；edges 按 time_ms 升序，
    edge = ``{time_ms, source, matched, residual_ms}``（residual_ms 仅
    matched 的 telemetry 沿携带）。
    """
    if tolerance_ms < 0:
        raise InputFusionError("tolerance_ms must be non-negative")
    trace_edges = [int(value) for value in trace_edge_ms]
    telemetry_edges = [int(value) for value in telemetry_edge_ms]
    if trace_edges != sorted(trace_edges) or telemetry_edges != sorted(telemetry_edges):
        raise InputFusionError("press edge series must be sorted")
    matches = _ordered_press_matches(trace_edges, telemetry_edges, tolerance_ms)
    used = set(matches.values())
    residuals: list[int] = []
    edges: list[dict] = []
    matched_count = len(matches)
    for j, telemetry_time in enumerate(telemetry_edges):
        best_index = matches.get(j)
        if best_index is None:
            edges.append({
                "time_ms": telemetry_time,
                "source": "telemetry",
                "matched": False,
                "residual_ms": None,
            })
            continue
        residual = trace_edges[best_index] - telemetry_time
        residuals.append(residual)
        edges.append({
            "time_ms": telemetry_time,
            "source": "telemetry",
            "matched": True,
            "residual_ms": residual,
        })
    for index, trace_time in enumerate(trace_edges):
        if index not in used:
            edges.append({
                "time_ms": trace_time,
                "source": "trace",
                "matched": False,
                "residual_ms": None,
            })
    edges.sort(key=lambda edge: (edge["time_ms"], edge["source"]))
    ordered_residuals = sorted(residuals)
    middle = len(ordered_residuals) // 2
    residual_median = (
        float(
            ordered_residuals[middle]
            if len(ordered_residuals) % 2 == 1
            else (
                ordered_residuals[middle - 1] + ordered_residuals[middle]
            ) / 2.0
        )
        if ordered_residuals
        else None
    )
    validation = {
        "matched": matched_count,
        "telemetry_only": len(telemetry_edges) - matched_count,
        "trace_only": len(trace_edges) - matched_count,
        "residual_max_ms": max(map(abs, residuals), default=None),
        "residual_median_ms": residual_median,
    }
    return {"edges": edges, "validation": validation}


def bearing_toward_target(
    *,
    crosshair_x: float,
    crosshair_y: float,
    target_x: float,
    target_y: float,
    focal_px: float,
) -> tuple[float, float] | None:
    """准星 -> 目标的方位向量（鼠标计数角域，非单位向量）。

    鼠标 dx 正 = 向右 = yaw 增；dy 正 = 向下 = pitch 降。要缩短准星-目标
    角误差，鼠标运动应与 ``(dyaw_err, -dpitch_err)`` 同向，其中
    ``dyaw_err = atan2(target_x - crosshair_x, f)``、
    ``dpitch_err = atan2(crosshair_y - target_y, f)``（目标在上方为正）。
    目标与准星重合（模长为 0）时返回 None（无方向可判）。
    """
    focal = float(focal_px)
    if not math.isfinite(focal) or focal <= 0:
        raise InputFusionError("focal_px must be a positive finite number")
    bearing = (
        math.atan2(float(target_x) - float(crosshair_x), focal),
        -math.atan2(float(crosshair_y) - float(target_y), focal),
    )
    norm = math.hypot(*bearing)
    if norm <= 0.0:
        return None
    return bearing


def build_angular_speed_stream(
    points: Sequence[Mapping[str, int]],
    *,
    deg_per_count_value: float,
    window_ms: int = MOTION_WINDOW_MS,
) -> list[dict[str, float]]:
    """trace 点列 -> 角速度流（固定窗聚合）。

    每个桶 = ``{start_ms, deg_per_s, vx, vy}``：``start_ms`` 桶起点（当前
    点与上一桶起点的间隔 >= window_ms 时开新桶，与点密度无关），角速度为
    桶内位移角度 / 桶实际时长，``(vx, vy)`` 为桶内平均计数速度（counts/ms，
    方向即鼠标运动方向）。点列须时间单调不减（codec 已校验）。
    """
    per_count = float(deg_per_count_value)
    window = int(window_ms)
    if not math.isfinite(per_count) or per_count <= 0:
        raise InputFusionError("deg_per_count must be a positive finite number")
    if window <= 0:
        raise InputFusionError("window_ms must be positive")
    stream: list[dict[str, float]] = []
    window_start: int | None = None
    degrees = 0.0
    dx_sum = 0
    dy_sum = 0
    for point in points:
        time_ms = int(point["timestamp_ms"])
        if window_start is None:
            window_start = time_ms
            degrees = 0.0
            dx_sum = 0
            dy_sum = 0
        elif time_ms - window_start >= window:
            duration_ms = time_ms - window_start
            stream.append({
                "start_ms": float(window_start),
                "deg_per_s": degrees / duration_ms * 1000.0,
                "vx": dx_sum / duration_ms,
                "vy": dy_sum / duration_ms,
            })
            window_start = time_ms
            degrees = 0.0
            dx_sum = 0
            dy_sum = 0
        degrees += math.hypot(int(point["dx"]), int(point["dy"])) * per_count
        dx_sum += int(point["dx"])
        dy_sum += int(point["dy"])
    return stream


def build_angular_position_series(
    points: Sequence[Mapping[str, int]],
    *,
    deg_per_count_value: float,
    start_ms: int,
    end_ms: int,
) -> list[tuple[int, float, float]]:
    """trace 点列 -> 窗内角位置序列 ``[(t_ms, yaw_deg, pitch_deg)]``。

    与 ``build_angular_speed_stream`` 同族的位置版：以窗内首点为原点 (0, 0)，
    dx/dy 逐点累计 × ``deg_per_count``；yaw 右正并 wrap 到 ±180（+180 归
    -180，半开区间 [-180, 180)），pitch 取屏幕约定（dy 正 = 向下 = 增，
    不 wrap；换算视图角由消费方按 ``bearing_toward_target`` 的 -pitch
    约定处理）。仅窗内点（``start_ms <= t < end_ms``，半开窗）参与累计，
    窗外点不贡献位移；点列时间须单调（codec 已校验）。trace 只携带相对
    计数，序列即窗内相对角位移，无绝对朝向语义。
    """
    per_count = float(deg_per_count_value)
    start = int(start_ms)
    end = int(end_ms)
    if not math.isfinite(per_count) or per_count <= 0:
        raise InputFusionError("deg_per_count must be a positive finite number")
    if end <= start:
        raise InputFusionError("window must satisfy end_ms > start_ms")
    series: list[tuple[int, float, float]] = []
    yaw_deg = 0.0
    pitch_deg = 0.0
    for point in points:
        time_ms = int(point["timestamp_ms"])
        if not start <= time_ms < end:
            continue
        yaw_deg = (yaw_deg + int(point["dx"]) * per_count + 180.0) % 360.0 - 180.0
        pitch_deg += int(point["dy"]) * per_count
        series.append((time_ms, yaw_deg, pitch_deg))
    return series


def movement_onset_ms(
    stream: Sequence[Mapping[str, float]],
    *,
    anchor_ms: int,
    bearing: Sequence[float],
    threshold_deg_s: float = MOTION_ONSET_THRESHOLD_DEG_S,
    max_search_ms: int = MOTION_ONSET_MAX_SEARCH_MS,
) -> int | None:
    """锚事件后首个（角速度 >= 阈值 且 方向朝目标）桶的起点；无则 None。

    只看 ``start_ms >= anchor_ms`` 的桶（运动完全在锚之后；锚时已在进行的
    摆臂会被首个后继桶在 <= window_ms 内捕获）。阈值取 >=（边界值算发起）；
    方向判定为鼠标速度单位向量与方位向量的点积 > 0。轴承为零向量由调用方
    先行排除（``bearing_toward_target`` 返回 None 的情形）。
    """
    threshold = float(threshold_deg_s)
    search_limit = int(max_search_ms)
    if not math.isfinite(threshold) or threshold < 0:
        raise InputFusionError("threshold_deg_s must be a non-negative finite number")
    if search_limit < 0:
        raise InputFusionError("max_search_ms must be non-negative")
    bearing_x = float(bearing[0])
    bearing_y = float(bearing[1])
    bearing_norm = math.hypot(bearing_x, bearing_y)
    if bearing_norm <= 0.0:
        return None
    bearing_x /= bearing_norm
    bearing_y /= bearing_norm
    for bucket in stream:
        start_ms = int(bucket["start_ms"])
        if start_ms < anchor_ms:
            continue
        if start_ms - anchor_ms > search_limit:
            break
        if float(bucket["deg_per_s"]) < threshold:
            continue
        vx = float(bucket["vx"])
        vy = float(bucket["vy"])
        velocity_norm = math.hypot(vx, vy)
        if velocity_norm <= 0.0:
            continue
        if (vx / velocity_norm) * bearing_x + (vy / velocity_norm) * bearing_y > 0.0:
            return start_ms
    return None


__all__ = [
    "FUSION_VERSION",
    "LEFT_BUTTON_BIT",
    "MOTION_ONSET_MAX_SEARCH_MS",
    "MOTION_ONSET_THRESHOLD_DEG_S",
    "MOTION_WINDOW_MS",
    "PRESS_EDGE_MATCH_TOLERANCE_MS",
    "VIEWPORT_CENTER_X_PX",
    "VIEWPORT_CENTER_Y_PX",
    "InputFusionError",
    "bearing_toward_target",
    "build_angular_position_series",
    "build_angular_speed_stream",
    "counts_per_360",
    "deg_per_count",
    "fuse_press_edges",
    "left_press_edges",
    "movement_onset_ms",
]
