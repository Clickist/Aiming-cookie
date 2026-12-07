#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""merge_channels.py — 把同会话的相机(通道B)/OS输入(通道C)并进 cleaned 轮次目录（旁车）。

产出（写在 --round-dir 内，全部原子写 tmp+os.replace；文件名刻意不以 round_ 开头——
Aiming-cookie 导入器按 round_*.jsonl glob 轮文件，旁车不得匹配该模式）:
  views_NN.jsonl       每行 {"t","pos","rot","fov"}，t 域 = 轮文件 t 域（源文件相对秒）
  inputs_NN.jsonl      每行 {"t","dx","dy","btn"}
  merge_manifest.json  对齐回执 + 每轮覆盖统计（--check 时含击杀几何回执）

对齐算法（FORMAT.md §5.3 两步法，全部已有实证）:
  1) 粗锚: 轮目录名 target_poll_out_<MMDD_HHMMSS> 墙钟（±1s，--year 补年）；
     若 rounds_index 的 source 条目带 t0_epoch（cleaner 配套补丁透传），直接用精确锚
  2) 细化: 池化 click↔death 互相关（±3s, 2ms 步；score = 死亡时刻前 ≤250ms 存在
     L_down 点击的死亡数），峰值 ≥5×随机基线 p95 才接受（FORMAT §5.3 判据）；
     相机/输入各自有文件内 clock_map epoch 锚，换算源 t 域: t_src = epoch - s
  3) fail-closed: 无 t0_epoch 且互相关不达峰 → 拒绝写任何旁车（退出码 2），
     宁可无旁车不可错对齐

用法:
  python merge_channels.py --round-dir cleaned/final_0831/target_poll_out_0831_003140 \
      --camera camera_probe_out_0831_003138.jsonl --input input_log_final_0831.jsonl \
      [--year 2026] [--check]

只读 相机/输入/轮次源文件；副作用仅限 round-dir 内旁车件。输入日志可达数十 MB：
两遍流式（一遍取 clock_map+点击，一遍按窗分桶），不整载入内存。
"""
import argparse
import bisect
import glob
import json
import math
import os
import random
import re
import statistics
import sys
import time

CLICK_CLUSTER_S = 0.05
POOL_HALF, POOL_STEP = 3.0, 0.002
CLICK2DEATH_MAX = 0.25
BASELINE_N = 100
BASELINE_RANGE_S = (50.0, 950.0)
ACCEPT_RATIO = 5.0
XCORR_DEV_MAX_S = 0.250
CLICK_CHECK_MIN_N = 5
AIM_CHECK_MIN_N = 5
AIM_MEDIAN_MAX_DEG = 5.0
AIM_SHARE10_MIN = 0.5
AIM_MEDIAN_DEGRADED_MAX_DEG = 7.0
INPUT_DELTA_TOL_S = 0.25
CLICK_SEMANTICS_MIN_SHARE = 0.5
# [fix 2026-10-19] click_geom 下分位簇门：高射速+击杀即刷新场景（1w1ts Advanced
# e0d6721b 1019 案三局）中位被污染——死亡前 250ms 窗内的最近点击大量是 miss 点击、
# 且击杀瞬间目标刷新后 target_poll（60Hz）可能已读到下一目标位置——但锚本身健康
# （xcorr 偏差 1ms、score 72/72 满分、click→death 中位 3.7ms）。误差分布双峰：
# 真击杀簇 <3°（share_lt_3deg 0.21~0.32），污染簇 15~30°，中位被拉到 17~18° 而
# 双挂。负对照不回退：错锚（2156 R3 ±1.125s）中位 34~44°、<10° 占 3~10% ⇒ <3°≈0；
# 垃圾死亡流 37°+；虚拟屏域错位角误差近均匀（3°/180°≈2%）。0.15 下限与负对照
# 间隔 ≥7×，与最小实证样本（0.21）留 0.06 裕量。过此门 grade=click_geom_cluster
# （manifest/stdout 区分，非静默放行）；中位门路径一字不动。
CLICK_SHARE3_MIN = 0.15
PER_ROUND_MIN_N = 3
GAP_MS = 200.0



def find_index_and_source(round_dir):
    idx_path = None
    for cand in (os.path.join(round_dir, "rounds_index.json"),
                 os.path.join(os.path.dirname(round_dir), "rounds_index.json")):
        if os.path.isfile(cand):
            idx_path = cand
            break
    if idx_path is None:
        raise SystemExit("!! 找不到 rounds_index.json（round-dir 内/父目录均无）")
    idx = json.load(open(idx_path, encoding="utf-8"))
    name = os.path.basename(os.path.normpath(round_dir))
    entry = None
    for src in idx.get("sources", []):
        if src.get("outdir") == name or str(src.get("source", "")).startswith(name + "."):
            entry = src
            break
    if entry is None:
        raise SystemExit("!! rounds_index 里没有 source 匹配目录名 %r" % name)
    return idx_path, idx, entry



def load_camera(path):
    """首行 clock_map(epoch 锚) + cam 帧流。null 行只计数（无 t，§2.4-2）。
    [B 2026-10-04] 透传首行 clock_map 的 reflection 标记（camera_probe 常量回退
    在效时为 'degraded'；旧文件无此字段 → None，manifest 不写该键）。"""
    epoch = None
    reflection = None
    frames = []
    nulls = 0
    extra_maps = 0
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                nulls += 1
                continue
            if rec is None:
                nulls += 1
            elif rec.get("ev") == "clock_map":
                if epoch is None:
                    epoch = float(rec["t"])
                    if isinstance(rec.get("reflection"), str):
                        reflection = rec["reflection"]
                else:
                    extra_maps += 1
            elif rec.get("ev") == "cam":
                frames.append((float(rec["t"]), rec["pos"], rec["rot"], rec["fov"]))
    if epoch is None:
        raise SystemExit("!! 相机文件缺首行 clock_map（无法定 epoch 锚）")
    frames.sort(key=lambda r: r[0])
    dts = [b[0] - a[0] for a, b in zip(frames, frames[1:])]
    return {
        "path": path, "epoch": epoch, "frames": frames, "n_null": nulls,
        "n_extra_map": extra_maps, "reflection": reflection,
        "dt": {"median_ms": round(statistics.median(dts) * 1000, 2),
               "p95_ms": round(sorted(dts)[int(len(dts) * 0.95)] * 1000, 2),
               "max_ms": round(max(dts) * 1000, 2)} if dts else {},
        "span_s": [frames[0][0], frames[-1][0]] if frames else None,
    }


def load_input_maps_clicks(path):
    """第一遍流式：clock_map（epoch↔perf 换算）+ L_down 点击时刻（perf 域）。"""
    deltas, clicks = [], []
    n_events = 0
    first_t = last_t = None
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            ev = rec.get("ev")
            if ev == "clock_map":
                deltas.append(float(rec["t_unix"]) - float(rec["t"]))
            elif ev == "m":
                n_events += 1
                t = float(rec["t"])
                first_t = t if first_t is None else first_t
                last_t = t
                if any(b == "L_down" for b in rec.get("btn", [])):
                    clicks.append(t)
    if not deltas:
        raise SystemExit("!! 输入日志缺 clock_map（无法换 epoch）")
    delta = sum(deltas) / len(deltas)
    drift = (max(deltas) - min(deltas)) if deltas else 0.0
    clicks.sort()
    clustered = []
    for t in clicks:
        if not clustered or t - clustered[-1] > CLICK_CLUSTER_S:
            clustered.append(t)
    return {
        "path": path, "delta": delta, "drift_s": drift, "n_events": n_events,
        "n_clicks_raw": len(clicks), "n_clicks_clustered": len(clustered),
        "clicks_perf": clustered,
        "span_perf": [first_t, last_t] if first_t is not None else None,
    }



def _score_at(death_t_src, click_epochs, off):
    """score(off) = 死亡时刻(t域+off→epoch) 前 ≤250ms 存在点击的死亡数。"""
    n = 0
    for d in death_t_src:
        de = d + off
        j = bisect.bisect_right(click_epochs, de) - 1
        if j >= 0 and 0.0 <= de - click_epochs[j] <= CLICK2DEATH_MAX:
            n += 1
    return n


def correlate(death_t_src, click_epochs, seed):
    """返回互相关回执。s = 源 t=0 的 epoch。"""
    grid = [seed + i * POOL_STEP
            for i in range(-int(POOL_HALF / POOL_STEP), int(POOL_HALF / POOL_STEP) + 1)]
    scores = [_score_at(death_t_src, click_epochs, s) for s in grid]
    best = max(range(len(grid)), key=lambda i: scores[i])
    b = scores[best]
    lo = best
    while lo > 0 and scores[lo - 1] >= b:
        lo -= 1
    hi = best
    while hi < len(grid) - 1 and scores[hi + 1] >= b:
        hi += 1
    rng = random.Random(20260831)
    base = [_score_at(death_t_src, click_epochs,
                      seed + rng.uniform(*BASELINE_RANGE_S)) for _ in range(BASELINE_N)]
    base_sorted = sorted(base)
    lat = []
    s = grid[best]
    for d in death_t_src:
        de = d + s
        j = bisect.bisect_right(click_epochs, de) - 1
        if j >= 0 and 0.0 <= de - click_epochs[j] <= CLICK2DEATH_MAX:
            lat.append((de - click_epochs[j]) * 1000.0)
    return {
        "s": round(s, 3), "score": b, "plateau_s": [round(grid[lo], 3), round(grid[hi], 3)],
        "baseline": {"n": BASELINE_N, "mean": round(statistics.mean(base), 2),
                     "p95": base_sorted[int(len(base) * 0.95)],
                     "max": max(base)},
        "n_deaths": len(death_t_src),
        "click_to_death_latency_ms": {
            "n": len(lat),
            "median": round(statistics.median(lat), 1) if lat else None,
            "p90": round(sorted(lat)[int(len(lat) * 0.9)], 1) if lat else None},
    }



def atomic_write_jsonl(path, rows):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def _per_round_aim_verdicts(aim_result):
    """session 级未过时的逐轮独立判据（tracking_aim 同门，n 门放宽到 PER_ROUND_MIN_N）。

    返回 round(str) → bool；调用方对全 False 仍走整体拒绝。"""
    verdicts = {}
    for pr in (aim_result or {}).get("per_round", []):
        verdicts[str(pr["round"])] = (
            pr["n"] >= PER_ROUND_MIN_N
            and pr["median_deg"] is not None
            and pr["median_deg"] <= AIM_MEDIAN_MAX_DEG
            and pr.get("share_lt_10deg") is not None
            and pr["share_lt_10deg"] >= AIM_SHARE10_MIN
        )
    return verdicts


def _aim_session_grade(aim_result):
    """[fix 2026-10-06] tracking_aim 会话级分级：全过 / 缓冲带降级 / 不过（None）。

    降级带与全过共享 n/share 门，仅 median 上限放宽到 AIM_MEDIAN_DEGRADED_MAX_DEG
    （标定见常量注）；降级以独立 grade 值 tracking_aim_degraded 入 manifest，
    非静默放行。逐轮判据不放宽（_per_round_aim_verdicts 保持全门槛）。"""
    if (aim_result["n"] < AIM_CHECK_MIN_N
            or aim_result["median_deg"] is None
            or aim_result["share_lt_10deg"] < AIM_SHARE10_MIN):
        return None
    if aim_result["median_deg"] <= AIM_MEDIAN_MAX_DEG:
        return "tracking_aim"
    if aim_result["median_deg"] <= AIM_MEDIAN_DEGRADED_MAX_DEG:
        return "tracking_aim_degraded"
    return None


def _click_geom_grade(check_result, click_semantics):
    """[fix 2026-10-19] click_geom 级分级：中位门（原判据）或下分位簇门。

    中位门一字不动（n≥5 且中位≤1° ⇒ click_geom）；簇门针对高射速+击杀即刷新
    场景的中位污染（标定见 CLICK_SHARE3_MIN 注）：<3° 占比达标 ⇒
    click_geom_cluster，与中位门 grade 在 manifest/stdout 区分，非静默放行。
    纯函数，便于直测。"""
    if not click_semantics or not isinstance(check_result, dict):
        return None
    if (check_result.get("n") or 0) < CLICK_CHECK_MIN_N:
        return None
    median = check_result.get("median_deg")
    if median is None:
        return None
    if median <= 1.0:
        return "click_geom"
    if (check_result.get("share_lt_3deg") or 0.0) >= CLICK_SHARE3_MIN:
        return "click_geom_cluster"
    return None


def _game_fingerprint(entry, cam, inp):
    """[fix 2026-10-06] 同源数据指纹：重洗（cleaner 重跑）不变、换局必变。

    分级验收的语义是「锚正确性」——两级回执都在 index t0_epoch 锚上评估——
    锚身份即录制件身份：源件名 + t0_epoch（target 通道 clock_map）+ 相机锚
    （camera 通道 clock_map；增量 finalize 的切窗冻结件无条件保留锚行，故与
    全量件同值）+ 输入 delta（同次开机内近似恒定，仅区分重启，弱守卫）。
    rounds/轮文件/死亡账目是切分段派生物，刻意不入指纹——入指纹则重洗本身
    会使复用失效（正是要修的缺陷）。"""
    return {
        "source": entry.get("source"),
        "t0_epoch": entry.get("t0_epoch"),
        "camera_epoch_anchor": round(cam["epoch"], 4),
        "input_delta_epoch_perf": round(inp["delta"], 3),
    }


def _fingerprint_match(prev, cur):
    if not isinstance(prev, dict):
        return False
    if (prev.get("source") != cur.get("source")
            or prev.get("t0_epoch") != cur.get("t0_epoch")
            or prev.get("camera_epoch_anchor") != cur.get("camera_epoch_anchor")):
        return False
    try:
        d_prev = float(prev.get("input_delta_epoch_perf"))
        d_cur = float(cur.get("input_delta_epoch_perf"))
    except (TypeError, ValueError):
        return False
    return abs(d_prev - d_cur) <= INPUT_DELTA_TOL_S


def _load_manifest_if_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            manifest = json.load(f)
        return manifest if isinstance(manifest, dict) else None
    except (OSError, ValueError):
        return None


def _prior_verdict_of(manifest, fp):
    """manifest 可复用条件：已 accepted、带 grade、指纹匹配。返回复用记录或 None。

    旧版 manifest（本次修复前）没有 game_fingerprint 键——四元身份字段在
    schema v1 里本就存在（source / alignment.t0_epoch_from_index /
    camera.epoch_anchor / input.delta_epoch_perf），据此合成，存量前科同样
    可复用，否则修复只对新写的 manifest 生效。"""
    aln = (manifest.get("alignment")
           if isinstance(manifest.get("alignment"), dict) else None)
    if aln is None or aln.get("accepted") is not True:
        return None
    grade = aln.get("accept_grade")
    if not isinstance(grade, str) or not grade:
        return None
    prev_fp = manifest.get("game_fingerprint")
    if not isinstance(prev_fp, dict):
        cam_sec = (manifest.get("camera")
                   if isinstance(manifest.get("camera"), dict) else {})
        inp_sec = (manifest.get("input")
                   if isinstance(manifest.get("input"), dict) else {})
        try:
            prev_fp = {
                "source": manifest.get("source"),
                "t0_epoch": aln.get("t0_epoch_from_index"),
                "camera_epoch_anchor": round(float(cam_sec.get("epoch_anchor")), 4),
                "input_delta_epoch_perf": round(float(inp_sec.get("delta_epoch_perf")), 3),
            }
        except (TypeError, ValueError):
            return None
    if not _fingerprint_match(prev_fp, fp):
        return None
    return {
        "prior_manifest": "",
        "prior_generated": manifest.get("generated"),
        "prior_grade": grade,
        "round_verdicts": (aln.get("round_verdicts")
                           if isinstance(aln.get("round_verdicts"), dict) else None),
    }


def _find_prior_accepted_manifest(round_dir, fp):
    """[fix 2026-10-06] 查同源已过验 manifest：本目录（重跑）→ 增量洗 cut-run 目录。

    生产拓扑：增量 finalize 落 cleaned/incr/cut-runNN-TS/<stem>/，退场全量
    finalize 落 cleaned/<stem>/——同一局从增量路径过验后，全量重洗的重跑须能
    找到该前科。本目录优先（最近同路径 verdict），cut-run 按 mtime 新→旧。"""
    name = os.path.basename(os.path.normpath(round_dir))
    cut_glob = os.path.join(os.path.dirname(round_dir), "incr", "cut-run*",
                            name, "merge_manifest.json")
    cands = [os.path.join(round_dir, "merge_manifest.json")]
    try:
        cands += sorted(glob.glob(cut_glob), key=os.path.getmtime, reverse=True)
    except OSError:
        pass
    for path in cands:
        manifest = _load_manifest_if_json(path)
        if manifest is None:
            continue
        hit = _prior_verdict_of(manifest, fp)
        if hit is not None:
            hit["prior_manifest"] = path
            return hit
    return None


def _reject_causes(check_result, aim_result, click_semantics, xcr, xcorr_dev_s,
                   round_verdicts, verdict_reuse, game_fp):
    """[fix 2026-10-09] 精确锚拒绝的机读 cause 码：全部小写下划线，进
    manifest.alignment.reject.causes 与 stdout 拒绝行。纯函数，便于直测。"""
    causes = []
    detail = {}
    if check_result is not None:
        n = check_result.get("n") or 0
        median = check_result.get("median_deg")
        if n < CLICK_CHECK_MIN_N:
            causes.append("click_geom_n_below_min")
            detail["check_n"] = n
        if median is None and n >= CLICK_CHECK_MIN_N:
            causes.append("click_geom_median_missing")
            detail["check_median_deg"] = None
        elif median is not None and median > 1.0:
            causes.append("click_geom_median_above_max")
            detail["check_median_deg"] = median
            share3 = check_result.get("share_lt_3deg")
            if share3 is not None:
                detail["check_share_lt_3deg"] = share3
    if not click_semantics:
        causes.append("click_semantics_low")
        lat = (xcr.get("click_to_death_latency_ms") or {}) if xcr else {}
        detail["click_semantics_paired"] = lat.get("n", 0)
    if aim_result is not None:
        n = aim_result.get("n") or 0
        median = aim_result.get("median_deg")
        share = aim_result.get("share_lt_10deg")
        if n < AIM_CHECK_MIN_N:
            causes.append("aim_n_below_min")
            detail["aim_n"] = n
        if median is None or median > AIM_MEDIAN_DEGRADED_MAX_DEG:
            causes.append("aim_median_above_band")
            detail["aim_median_deg"] = median
        if share is None or share < AIM_SHARE10_MIN:
            causes.append("aim_share_below_min")
            detail["aim_share_lt_10deg"] = share
    if round_verdicts is not None and not any(round_verdicts.values()):
        causes.append("per_round_all_failed")
    if verdict_reuse is None:
        causes.append("no_prior_verdict_reuse")
        if game_fp is not None:
            detail["game_fingerprint"] = game_fp
    detail["xcorr_dev_s"] = round(xcorr_dev_s, 3)
    return causes, detail


def _write_rejected_manifest(round_dir, idx_path, entry, args, cam, inp, *,
                             seed, s, method, xcr, causes, detail,
                             t0_epoch=None, check_result=None, aim_result=None,
                             game_fp=None):
    """[fix 2026-10-09] 拒绝也写 merge_manifest.json（alignment.accepted=false
    + reject{causes,detail} + 已算出的回执数字）。消费合同不变：worker 侧只读
    alignment.accepted；_prior_verdict_of 要求 accepted=true，拒绝件不会被
    verdict 复用命中。"""
    aln = {"method": method, "seed_epoch": round(seed, 3) if seed else None,
           "s_epoch_of_t0": s,
           "xcorr": xcr if xcr is not None else {},
           "accepted": False, "t0_epoch_from_index": t0_epoch,
           "reject": {"causes": list(causes), "detail": detail}}
    manifest = {
        "schema_version": "round_merge.v1",
        "generated": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "round_dir": round_dir, "rounds_index": os.path.abspath(idx_path),
        "rounds_index_mtime_ns": os.stat(idx_path).st_mtime_ns,
        "source": entry.get("source"),
        "camera": {"path": os.path.abspath(args.camera),
                   "epoch_anchor": cam["epoch"],
                   "n_cam": len(cam["frames"]), "n_null": cam["n_null"],
                   "n_extra_map": cam["n_extra_map"], "dt": cam["dt"],
                   "span_s": cam["span_s"],
                   **({"reflection": cam["reflection"]}
                      if cam.get("reflection") else {})},
        "input": {"path": os.path.abspath(args.input),
                  "delta_epoch_perf": round(inp["delta"], 6),
                  "drift_s": inp["drift_s"], "n_events": inp["n_events"],
                  "n_clicks_raw": inp["n_clicks_raw"],
                  "n_clicks_clustered": inp["n_clicks_clustered"],
                  "span_perf": inp["span_perf"]},
        "alignment": aln,
        **({"deaths_summary": ds}
           if (ds := entry.get("deaths_summary")) is not None else {}),
        **({"game_fingerprint": game_fp} if game_fp is not None else {}),
        "t_domain_note": ("sidecar 与轮文件同 t 域（源文件相对秒）；"
                          "epoch = s_epoch_of_t0 + t"),
        "rounds": [],
    }
    if check_result is not None:
        manifest["check"] = check_result
        manifest["aim_check"] = aim_result
    dst = os.path.join(round_dir, "merge_manifest.json")
    tmp = dst + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    os.replace(tmp, dst)
    print("[rejected] merge_manifest.json（accepted=false, causes=%s）→ %s"
          % (",".join(causes), round_dir))


def main():
    ap = argparse.ArgumentParser(description="相机/输入并入 cleaned 轮次（旁车）")
    ap.add_argument("--round-dir", required=True)
    ap.add_argument("--camera", required=True)
    ap.add_argument("--input", required=True)
    ap.add_argument("--year", type=int, default=time.localtime().tm_year,
                    help="文件名锚补年（默认当前年）")
    ap.add_argument("--check", action="store_true", help="击杀点击几何回执（角误差分布）")
    args = ap.parse_args()

    round_dir = os.path.abspath(args.round_dir)
    idx_path, _idx, entry = find_index_and_source(round_dir)
    rounds = sorted(entry.get("rounds", []), key=lambda r: r["t_start"])
    if not rounds:
        raise SystemExit("!! source 条目无 rounds")

    t0_epoch = entry.get("t0_epoch")

    cam = load_camera(args.camera)
    inp = load_input_maps_clicks(args.input)
    if not cam["frames"]:
        print("!! 相机通道零帧（冻结件无有效 cam 记录）—— fail-closed 拒绝写旁车 "
              "[cause=camera_zero_frames]")
        _write_rejected_manifest(round_dir, idx_path, entry, args, cam, inp,
                                 seed=None, s=None, method=None, xcr=None,
                                 causes=["camera_zero_frames"], detail={})
        return 2
    click_epochs = sorted(t + inp["delta"] for t in inp["clicks_perf"])

    m = re.match(r".*?(\d{4})_(\d{6})$", os.path.basename(round_dir))
    if not m:
        raise SystemExit("!! 轮目录名不带 MMDD_HHMMSS 且 index 无 t0_epoch，无法定粗锚")
    mmdd, hhmmss = m.group(1), m.group(2)
    seed = time.mktime((args.year, int(mmdd[:2]), int(mmdd[2:]),
                        int(hhmmss[:2]), int(hhmmss[2:4]), int(hhmmss[4:]),
                        0, 0, -1))

    deaths_t = [lv["t_end"]
                for r in entry.get("rounds", [])
                for tgt in r.get("targets", [])
                for lv in tgt.get("lives", [])
                if lv.get("death_event") is not False]
    xcr = correlate(deaths_t, click_epochs, seed)
    print("[align] 粗锚 seed=%.3f  互相关 s*=%.3f  plateau=[%.3f, %.3f]  "
          "score=%d/%d  基线 mean=%.1f p95=%d max=%d  click→death 中位=%sms" % (
              seed, xcr["s"], xcr["plateau_s"][0], xcr["plateau_s"][1],
              xcr["score"], xcr["n_deaths"], xcr["baseline"]["mean"],
              xcr["baseline"]["p95"], xcr["baseline"]["max"],
              xcr["click_to_death_latency_ms"]["median"]))

    accepted = xcr["score"] >= ACCEPT_RATIO * max(xcr["baseline"]["mean"], 1) \
        and (xcr["plateau_s"][1] - xcr["plateau_s"][0]) <= 0.050
    if t0_epoch is not None:
        s = float(t0_epoch)
        print("[align] 使用 index t0_epoch=%.3f（互相关仅诊断，偏差 %.3fs）"
              % (s, xcr["s"] - s))
        method = "index_t0_epoch+xcorr_verify"
    elif accepted:
        s = xcr["s"]
        method = "pooled_click_death_xcorr"
    else:
        print("!! 互相关不达峰（%d < %.1f×基线mean=%.1f 或平台过宽）且无 t0_epoch "
              "—— 拒绝写旁车 [cause=xcorr_below_peak_no_anchor]"
              % (xcr["score"], ACCEPT_RATIO, xcr["baseline"]["mean"]))
        _write_rejected_manifest(round_dir, idx_path, entry, args, cam, inp,
                                 seed=seed, s=None, method=None, xcr=xcr,
                                 causes=["xcorr_below_peak_no_anchor"], detail={})
        return 2

    cam_ts = [cam["epoch"] + t - s for (t, _p, _r, _f) in cam["frames"]]

    check_result = None
    aim_result = None
    accept_grade = None
    round_verdicts = None
    verdict_reuse = None
    game_fp = None
    if t0_epoch is not None:
        check_result, aim_result = _geometry_checks(
            round_dir, rounds, cam, cam_ts, clicks_src=[e - s for e in click_epochs],
            win_ms=200,
        )
        game_fp = _game_fingerprint(entry, cam, inp)
        xcorr_dev_s = abs(xcr["s"] - s)
        paired_deaths = xcr["click_to_death_latency_ms"]["n"] or 0
        total_deaths = xcr["n_deaths"] or 0
        click_semantics = (
            total_deaths > 0
            and paired_deaths / total_deaths >= CLICK_SEMANTICS_MIN_SHARE
        )
        click_grade = _click_geom_grade(check_result, click_semantics)
        aim_grade = _aim_session_grade(aim_result)
        if click_grade:
            accept_grade = click_grade
        elif aim_grade:
            accept_grade = aim_grade
        accepted = accept_grade is not None
        print("[align] 精确锚分级验收: click_geom(n=%d 中位=%s°, <3°占%.0f%%, "
              "xcorr偏差=%.0fms, 点击语义=%s)"
              "=%s | tracking_aim(n=%d 窗最小中位=%s°, <10°占%.0f%%)=%s"
              " => grade=%s accepted=%s"
              % (check_result["n"], check_result["median_deg"],
                 100.0 * (check_result.get("share_lt_3deg") or 0.0),
                 xcorr_dev_s * 1000.0, click_semantics, click_grade,
                 aim_result["n"], aim_result["median_deg"],
                 100.0 * (aim_result["share_lt_10deg"] or 0.0),
                 aim_grade is not None, accept_grade, accepted))
        if not accepted:
            verdicts = _per_round_aim_verdicts(aim_result)
            if any(verdicts.values()):
                accept_grade = "tracking_aim_per_round"
                accepted = True
                round_verdicts = verdicts
                print("[align] session 级未过 → 逐轮部分验收: %d/%d 轮过验 %s"
                      % (sum(1 for v in verdicts.values() if v), len(verdicts),
                         [k for k, v in verdicts.items() if v]))
        if not accepted:
            prior = _find_prior_accepted_manifest(round_dir, game_fp)
            if prior is not None and (aim_result["n"] > 0 or check_result["n"] > 0):
                accept_grade = prior["prior_grade"]
                round_verdicts = prior["round_verdicts"]
                accepted = True
                verdict_reuse = prior
                print("[align] 验收 verdict 复用: 同源数据已过验（grade=%s @ %s，"
                      "生成于 %s），重洗不翻案"
                      % (prior["prior_grade"], prior["prior_manifest"],
                         prior["prior_generated"]))
        if not accepted:
            causes, detail = _reject_causes(
                check_result, aim_result, click_semantics, xcr, xcorr_dev_s,
                round_verdicts, verdict_reuse, game_fp)
            print("!! 精确锚对齐验收未过（click 几何与 aim-at-death 双回执均不达标）"
                  "[causes=%s] —— 拒绝写旁车" % ",".join(causes))
            _write_rejected_manifest(round_dir, idx_path, entry, args, cam, inp,
                                     seed=seed, s=s, method=method, xcr=xcr,
                                     t0_epoch=t0_epoch, causes=causes,
                                     detail=detail, check_result=check_result,
                                     aim_result=aim_result, game_fp=game_fp)
            return 2

    ev_rows = []
    with open(args.input, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if rec.get("ev") != "m":
                continue
            ev_rows.append((float(rec["t"]) + inp["delta"] - s,
                            rec["dx"], rec["dy"], tuple(rec.get("btn", []))))
    ev_rows.sort(key=lambda r: r[0])
    ev_ts = [r[0] for r in ev_rows]

    manifest_rounds = []
    for i, r in enumerate(rounds):
        nn = r["round"]
        lo, hi = r["t_start"], r["t_end"]
        a = bisect.bisect_left(cam_ts, lo)
        b = bisect.bisect_right(cam_ts, hi)
        views = [{"t": round(cam_ts[j], 3), "pos": cam["frames"][j][1],
                  "rot": cam["frames"][j][2], "fov": cam["frames"][j][3]}
                 for j in range(a, b)]
        gaps = 0
        if len(views) >= 2:
            gaps = sum(1 for x, y in zip(views, views[1:])
                       if y["t"] - x["t"] > GAP_MS / 1000.0)
        a2 = bisect.bisect_left(ev_ts, lo)
        b2 = bisect.bisect_right(ev_ts, hi)
        irows = [{"t": round(t, 3), "dx": dx, "dy": dy, "btn": list(btn)}
                 for (t, dx, dy, btn) in ev_rows[a2:b2]]
        rejected = round_verdicts is not None and not round_verdicts.get(str(nn), False)
        if rejected:
            for stale in (os.path.join(round_dir, "views_%02d.jsonl" % nn),
                          os.path.join(round_dir, "inputs_%02d.jsonl" % nn)):
                if os.path.isfile(stale):
                    os.remove(stale)
        if views and not rejected:
            atomic_write_jsonl(os.path.join(round_dir, "views_%02d.jsonl" % nn), views)
        if irows and not rejected:
            atomic_write_jsonl(os.path.join(round_dir, "inputs_%02d.jsonl" % nn), irows)
        entry_out = {
            "round": nn, "file": r.get("file", "round_%02d.jsonl" % nn),
            "t_start": lo, "t_end": hi,
            "n_views": len(views), "view_gaps_gt_200ms": gaps,
            "n_inputs": len(irows)}
        if rejected:
            entry_out["alignment_rejected"] = True
        manifest_rounds.append(entry_out)
        print("  round %2d  [%7.1f, %7.1f]s  views=%-6d gaps>200ms=%-3d inputs=%-6d%s" % (
            nn, lo, hi, len(views), gaps, len(irows),
            "  [alignment_rejected]" if rejected else ""))

    aln = {"method": method, "seed_epoch": round(seed, 3),
           "s_epoch_of_t0": s, "xcorr": xcr, "accepted": accepted,
           "t0_epoch_from_index": t0_epoch}
    if t0_epoch is not None:
        aln["accept_grade"] = accept_grade
        aln["accept_rule"] = (
            "click_geom: click语义(死亡-点击配对率>=%.2f) and check.n>=%d and "
            "check.median_deg<=1.0 | click_geom_cluster[fix 2026-10-19]: "
            "同前但 check.share_lt_3deg>=%.2f(高射速+击杀即刷新场景中位被污染,"
            "下分位簇验锚) | tracking_aim: "
            "aim_check.n>=%d and aim_check.median_deg<=%.1f and "
            "aim_check.share_lt_10deg>=%.2f "
            "(死亡前200ms窗最小夹角; xcorr 峰在 click 稀疏局被场景动力学锁偏,"
            "仅诊断[fix 2026-10-09 摘出硬门],偏差随 manifest.xcorr/detail 留档)"
            % (CLICK_SEMANTICS_MIN_SHARE, CLICK_CHECK_MIN_N, CLICK_SHARE3_MIN,
               AIM_CHECK_MIN_N, AIM_MEDIAN_MAX_DEG, AIM_SHARE10_MIN))
        if round_verdicts is not None:
            aln["round_verdicts"] = round_verdicts
            aln["accept_rule"] += (
                " | per_round partial: session 级双挂时逐轮独立 fail-closed"
                "(轮级 n>=%d and median_deg<=%.1f and share_lt_10deg>=%.2f)，"
                "过验轮写旁车，脏轮 alignment_rejected 不写"
                % (PER_ROUND_MIN_N, AIM_MEDIAN_MAX_DEG, AIM_SHARE10_MIN))
        aln["accept_rule"] += (
            " | 缓冲带: %.1f°<median_deg<=%.1f° 且 share 达标 ⇒ 降级 "
            "tracking_aim_degraded 放行(非静默)，>%.1f° 仍拒"
            % (AIM_MEDIAN_MAX_DEG, AIM_MEDIAN_DEGRADED_MAX_DEG,
               AIM_MEDIAN_DEGRADED_MAX_DEG))
        if verdict_reuse is not None:
            aln["verdict_reuse"] = verdict_reuse
            aln["accept_rule"] += (
                " | verdict reuse: 游戏指纹(源件+t0_epoch+相机锚+输入delta)匹配"
                "的已过验 manifest，重洗重跑不翻案(grade 继承，见 verdict_reuse)")
    manifest = {
        "schema_version": "round_merge.v1",
        "generated": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "round_dir": round_dir, "rounds_index": os.path.abspath(idx_path),
        "rounds_index_mtime_ns": os.stat(idx_path).st_mtime_ns,
        "source": entry.get("source"),
        "camera": {"path": os.path.abspath(args.camera), "epoch_anchor": cam["epoch"],
                   "n_cam": len(cam["frames"]), "n_null": cam["n_null"],
                   "n_extra_map": cam["n_extra_map"], "dt": cam["dt"],
                   "span_s": cam["span_s"],
                   # [B 2026-10-04] 降级透传：camera_probe 常量回退在效时为
                   # "degraded"（0xe9c 为 08-30 旧 build 实测，3.9.10 未复测）；
                   # 旧相机文件无标记则不写键，schema 语义不变，验收阶梯不动。
                   **({"reflection": cam["reflection"]}
                      if cam.get("reflection") else {})},
        "input": {"path": os.path.abspath(args.input),
                  "delta_epoch_perf": round(inp["delta"], 6),
                  "drift_s": inp["drift_s"], "n_events": inp["n_events"],
                  "n_clicks_raw": inp["n_clicks_raw"],
                  "n_clicks_clustered": inp["n_clicks_clustered"],
                  "span_perf": inp["span_perf"]},
        "alignment": aln,
        **({"deaths_summary": src_entry_deaths}
           if (src_entry_deaths := entry.get("deaths_summary")) is not None else {}),
        **({"game_fingerprint": game_fp} if game_fp is not None else {}),
        "t_domain_note": ("sidecar 与轮文件同 t 域（源文件相对秒）；"
                          "epoch = s_epoch_of_t0 + t"),
        "rounds": manifest_rounds,
    }

    if check_result is not None:
        manifest["check"] = check_result
        manifest["aim_check"] = aim_result
    elif args.check:
        manifest["check"] = kill_click_check(round_dir, rounds, cam, cam_ts, s,
                                             click_epochs)

    dst = os.path.join(round_dir, "merge_manifest.json")
    tmp = dst + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    os.replace(tmp, dst)
    print("[done] %d 轮旁车 + merge_manifest.json → %s" % (len(rounds), round_dir))
    print("[note] rounds_index 若重洗（mtime 变化）本旁车即过期，需重跑本工具")
    return 0



def _aim_error_deg(target, pos, rot):
    dx, dy, dz = target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]
    if dx == dy == dz == 0:
        return None
    pitch, yaw = math.radians(rot[0]), math.radians(rot[1])
    cos_yaw, sin_yaw = math.cos(yaw), math.sin(yaw)
    cos_pitch, sin_pitch = math.cos(pitch), math.sin(pitch)
    horizontal = cos_yaw * dx + sin_yaw * dy
    right = cos_yaw * dy - sin_yaw * dx
    up = cos_pitch * dz - sin_pitch * horizontal
    forward = cos_pitch * horizontal + sin_pitch * dz
    return math.degrees(math.atan2(math.hypot(right, up), forward))


def _round_death_positions(round_dir, rounds):
    """Load each round once and share its last target positions at death."""
    for r in rounds:
        rf = os.path.join(round_dir, r.get("file", "round_%02d.jsonl" % r["round"]))
        if not os.path.isfile(rf):
            continue
        pos_by_addr = {}
        with open(rf, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if rec.get("ev") != "frame":
                    continue
                for e in rec.get("targets") or []:
                    pos_by_addr.setdefault(int(e[0]), []).append(
                        (float(rec["t"]), float(e[1]), float(e[2]), float(e[3])))
        deaths = []
        for tgt in r.get("targets", []):
            pts = pos_by_addr.get(tgt.get("addr"))
            if not pts:
                continue
            pts.sort()
            times = [p[0] for p in pts]
            for life in tgt.get("lives", []):
                k = bisect.bisect_right(times, life["t_end"]) - 1
                if k >= 0:
                    deaths.append((life, pts[k][1:]))
        yield r["round"], deaths


def _geometry_checks(round_dir, rounds, cam, cam_ts, *, clicks_src=None, win_ms=None):
    click_rounds, aim_rounds = [], []
    for number, deaths in _round_death_positions(round_dir, rounds):
        click_errors, aim_errors = [], []
        for life, position in deaths:
            end = life["t_end"]
            if clicks_src is not None and life.get("death_event") is not False:
                j = bisect.bisect_right(clicks_src, end) - 1
                if j >= 0 and end - clicks_src[j] <= CLICK2DEATH_MAX:
                    c = min(bisect.bisect_left(cam_ts, clicks_src[j]), len(cam_ts) - 1)
                    _, pos, rot, _ = cam["frames"][c]
                    error = _aim_error_deg(position, pos, rot)
                    if error is not None:
                        click_errors.append(error)
            if win_ms is not None:
                lo = bisect.bisect_left(cam_ts, end - win_ms / 1000.0)
                hi = bisect.bisect_right(cam_ts, end)
                best = None
                for c in range(lo, hi):
                    _, pos, rot, _ = cam["frames"][c]
                    error = _aim_error_deg(position, pos, rot)
                    if error is not None and (best is None or error < best):
                        best = error
                if best is not None:
                    aim_errors.append(best)
        if click_errors:
            click_rounds.append((number, click_errors))
        if aim_errors:
            aim_rounds.append((number, aim_errors))
    return (
        _click_report(click_rounds) if clicks_src is not None else None,
        _aim_report(aim_rounds, win_ms) if win_ms is not None else None,
    )


def kill_click_check(round_dir, rounds, cam, cam_ts, s, click_epochs):
    return _geometry_checks(
        round_dir, rounds, cam, cam_ts, clicks_src=[e - s for e in click_epochs],
    )[0]


def death_aim_check(round_dir, rounds, cam, cam_ts, win_ms=200):
    return _geometry_checks(round_dir, rounds, cam, cam_ts, win_ms=win_ms)[1]


def _click_report(round_errors):
    errs_all = []
    per_round = []
    for number, errs in round_errors:
        errs.sort()
        errs_all.extend(errs)
        per_round.append({
            "round": number, "n": len(errs),
            "median_deg": round(statistics.median(errs), 3),
            "p25_deg": round(errs[len(errs) // 4], 3),
            "p75_deg": round(errs[3 * len(errs) // 4], 3)})
    errs_all.sort()
    out = {
        "note": "击杀点击瞬间 准心→目标 角误差（几何+对齐总验收）",
        "n": len(errs_all),
        "median_deg": round(statistics.median(errs_all), 3) if errs_all else None,
        "p25_deg": round(errs_all[len(errs_all) // 4], 3) if errs_all else None,
        "p75_deg": round(errs_all[3 * len(errs_all) // 4], 3) if errs_all else None,
        "share_lt_1deg": round(sum(1 for e in errs_all if e < 1.0) / max(len(errs_all), 1), 3),
        "share_lt_3deg": round(sum(1 for e in errs_all if e < 3.0) / max(len(errs_all), 1), 3),
        "per_round": per_round,
    }
    print("[check] 击杀点击角误差: n=%d 中位=%s° p25=%s° p75=%s°  <1°占%.0f%%  <3°占%.0f%%" % (
        out["n"], out["median_deg"], out["p25_deg"], out["p75_deg"],
        100 * (out["share_lt_1deg"] or 0), 100 * (out["share_lt_3deg"] or 0)))
    return out


def _aim_report(round_errors, win_ms):
    errs_all = []
    per_round = []
    for number, errs in round_errors:
        errs.sort()
        errs_all.extend(errs)
        per_round.append({
            "round": number, "n": len(errs),
            "median_deg": round(statistics.median(errs), 3),
            "share_lt_5deg": round(sum(1 for e in errs if e < 5.0) / len(errs), 3),
            "share_lt_10deg": round(sum(1 for e in errs if e < 10.0) / len(errs), 3)})
    errs_all.sort()
    out = {
        "note": "死亡前 %dms 窗内 准星→垂死目标 最小夹角（跟枪兼容锚验收；锚错位⇒数量级恶化）"
                % win_ms,
        "window_ms": win_ms,
        "n": len(errs_all),
        "median_deg": round(statistics.median(errs_all), 3) if errs_all else None,
        "p25_deg": round(errs_all[len(errs_all) // 4], 3) if errs_all else None,
        "p75_deg": round(errs_all[3 * len(errs_all) // 4], 3) if errs_all else None,
        "share_lt_5deg": round(sum(1 for e in errs_all if e < 5.0) / max(len(errs_all), 1), 3),
        "share_lt_10deg": round(sum(1 for e in errs_all if e < 10.0) / max(len(errs_all), 1), 3),
        "per_round": per_round,
    }
    print("[aim_check] 死亡前%dms窗最小夹角: n=%d 中位=%s° p25=%s° p75=%s°  "
          "<5°占%.0f%%  <10°占%.0f%%"
          % (win_ms, out["n"], out["median_deg"], out["p25_deg"], out["p75_deg"],
             100 * (out["share_lt_5deg"] or 0), 100 * (out["share_lt_10deg"] or 0)))
    return out


if __name__ == "__main__":
    sys.exit(main())
