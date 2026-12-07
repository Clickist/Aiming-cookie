# -*- coding: utf-8 -*-
"""cleaner 窗口模式幽灵豁免验收单测。

[fix 2026-10-04] 按局增量切窗（epoch_window，窗口=[run_start-10s, run_end+5s]）下，
上一局仍在场/池化复用的慢速真目标会命中幽灵三联判据（首帧在场 ∧ 占比>95% ∧
速度<10 u/s）被整轨删除 → assign_rounds 拿到空目标 → 0 轮（用户报障根因，
"larger + slowed - challenge" 类场景实测 0 轮）。

本单测钉死：窗口模式下三联命中者追加真目标生命周期复核（D1a 多段/切段、
D1b 原点残留、D2 bbox 净跨度，任一命中即保留 fail-open）；全程模式行为不变
（同数据仍删除）；CDO 冻结体在窗口模式下仍正确删除。
"""
import json
import os

from telemetry_capture import cleaner

T0_EPOCH = 1760000000.0
DT = 0.02
ADDR = 0x7FF600000001
HEX = "0x7ff600000001"
WINDOW = (T0_EPOCH - 10.0, T0_EPOCH + 70.0)


def make_cfg(epoch_window):
    """与 cleaner.main() 的 cfg 同构（不过 argparse，直接喂 clean_file）。"""
    return {"jump_dist": cleaner.JUMP_DIST, "jump_speed": cleaner.JUMP_SPEED,
            "bound": cleaner.BOUND, "origin_eps": cleaner.ORIGIN_EPS,
            "min_life": cleaner.MIN_LIFE, "min_move": cleaner.MIN_MOVE,
            "min_samples": cleaner.MIN_SAMPLES, "birth_gap": cleaner.BIRTH_GAP,
            "dead_gap": cleaner.DEAD_GAP, "phantom_ratio": cleaner.PHANTOM_RATIO,
            "phantom_speed": cleaner.PHANTOM_SPEED,
            "phantom_span_keep": cleaner.PHANTOM_SPAN_KEEP,
            "respawn2_speed": cleaner.RESPAWN2_SPEED, "respawn2_dist": cleaner.RESPAWN2_DIST,
            "lane_cos": cleaner.LANE_COS, "ambient_static_speed": cleaner.AMBIENT_STATIC_SPEED,
            "respawn2_static_dist": cleaner.RESPAWN2_STATIC_DIST,
            "epoch_window": epoch_window}


def write_jsonl(path, frames):
    """frames: [(t_rel, [[addr,x,y,z],...]), ...] → target_poll2 产物形 JSONL（含 clock_map 锚）。"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps({"ev": "clock_map", "t": T0_EPOCH}) + "\n")
        for t, targets in frames:
            f.write(json.dumps({"ev": "frame", "t": t, "targets": targets}) + "\n")


def clean_tmp(tmp_path, frames, epoch_window=WINDOW, name="synth"):
    path = str(tmp_path / (name + ".jsonl"))
    write_jsonl(path, frames)
    outdir = str(tmp_path / "out")
    return cleaner.clean_file(path, outdir, make_cfg(epoch_window))


def pooled_slow_frames(duration=60.0, speed=6.0, jump_every=8.0):
    """池化慢速真目标：全程在场、6 u/s 滑行（<幽灵速度上限 10）、每 8s 换道重生跳
    （一帧 424 u / 21213 u/s → 主阈值切段）。
    旧行为（无复核）：幽灵三联判据整轨删除 → 0 轮，即报障场景的最小复现。"""
    frames = []
    x, y = 500.0, 500.0
    next_jump = jump_every
    for i in range(int(round(duration / DT)) + 1):
        frames.append((round(i * DT, 6), [[ADDR, x, y, 100.0]]))
        if (i + 1) * DT >= next_jump - 1e-9:
            x, y = x + 300.0, y - 300.0
            next_jump += jump_every
        else:
            x += speed * DT
    return frames


def test_window_keeps_slow_pooled_target_with_respawns(tmp_path):
    src = clean_tmp(tmp_path, pooled_slow_frames())
    assert src["n_rounds"] >= 1
    assert src["rounds"][0]["targets"][0]["addr"] == ADDR
    assert src["rounds"][0]["targets"][0]["phantom_ambiguous"] is True
    with open(os.path.join(str(tmp_path), "out", "synth", "round_01.jsonl"),
              encoding="utf-8") as f:
        first = json.loads(f.readline())
    assert any(e[0] == ADDR for e in first["targets"])
    assert src["discarded"]["phantom_tracks"] == {}
    gate = src["discarded"]["phantom_gate"]
    assert gate["mode"] == "window" and gate["rule_version"] == 2
    info = gate["kept_ambiguous"][HEX]
    assert "D1a" in info["reason"] and info["n_lives"] > 1


def test_window_still_deletes_frozen_cdo(tmp_path):
    frames = [(round(i * DT, 6), [[ADDR, 100.0, 200.0, 50.0]])
              for i in range(int(round(60.0 / DT)) + 1)]
    src = clean_tmp(tmp_path, frames, name="cdo")
    assert HEX in src["discarded"]["phantom_tracks"]
    assert src["discarded"]["phantom_tracks"][HEX]["speed_ups"] == 0.0
    assert src["discarded"]["phantom_gate"]["kept_ambiguous"] == {}
    assert src["n_rounds"] == 0


def test_window_keeps_slow_drifter_without_deaths(tmp_path):
    frames = [(round(i * DT, 6), [[ADDR, 500.0 + 4.0 * i * DT, 500.0, 100.0]])
              for i in range(int(round(60.0 / DT)) + 1)]
    src = clean_tmp(tmp_path, frames, name="drift")
    info = src["discarded"]["phantom_gate"]["kept_ambiguous"][HEX]
    assert info["reason"] == "D2" and info["n_lives"] == 1 and info["bbox_span"] >= 50.0
    assert src["discarded"]["phantom_tracks"] == {}
    assert src["n_rounds"] == 1
    assert src["rounds"][0]["targets"][0]["phantom_ambiguous"] is True


def test_window_keeps_target_with_origin_residue(tmp_path):
    frames = [(0.0, [[ADDR, 500.0, 500.0, 100.0]]),
              (0.02, [[ADDR, 500.12, 500.0, 100.0]])]
    for k in range(5):
        frames.append((round(0.04 + k * DT, 6), [[ADDR, 0.0, 0.0, 0.0]]))
    for i in range(7, int(round(60.0 / DT)) + 1):
        t = round(i * DT, 6)
        x = 800.0 + 4.0 * min(t - 0.14, 5.0)
        frames.append((t, [[ADDR, x, 500.0, 100.0]]))
    src = clean_tmp(tmp_path, frames, name="residue")
    info = src["discarded"]["phantom_gate"]["kept_ambiguous"][HEX]
    assert info["reason"] == "D1b" and info["origin_points"] == 5 and info["n_lives"] == 1
    assert src["discarded"]["phantom_tracks"] == {}
    assert src["n_rounds"] == 1


def test_full_session_mode_unchanged(tmp_path):
    src = clean_tmp(tmp_path, pooled_slow_frames(), epoch_window=None, name="full")
    assert HEX in src["discarded"]["phantom_tracks"]
    assert src["discarded"]["phantom_gate"]["mode"] == "full"
    assert src["discarded"]["phantom_gate"]["kept_ambiguous"] == {}
    assert src["n_rounds"] == 0


def test_windowed_normal_multitarget_regression(tmp_path):
    a, b, c = 0x7FF60000000A, 0x7FF60000000B, 0x7FF60000000C
    spans = [(a, 1.0, 6.0, (500.0, 500.0, 100.0), (300.0, 0.0, 0.0)),
             (b, 1.5, 5.5, (1000.0, 2000.0, 100.0), (0.0, 300.0, 0.0)),
             (c, 20.0, 25.0, (2000.0, 500.0, 100.0), (300.0, 0.0, 0.0))]
    frames = []
    for i in range(int(round(30.0 / DT)) + 1):
        t = round(i * DT, 6)
        targets = [[ad, p[0] + v[0] * (t - b0), p[1] + v[1] * (t - b0), p[2] + v[2] * (t - b0)]
                   for ad, b0, d0, p, v in spans if b0 <= t <= d0]
        frames.append((t, targets))
    src = clean_tmp(tmp_path, frames, name="multi")
    assert src["n_rounds"] == 2
    assert src["rounds"][0]["n_targets"] == 2 and src["rounds"][1]["n_targets"] == 1
    assert src["discarded"]["phantom_tracks"] == {}
    assert src["discarded"]["phantom_gate"]["kept_ambiguous"] == {}
    for r in src["rounds"]:
        for tm in r["targets"]:
            assert "phantom_ambiguous" not in tm


def test_empty_frames_h1_fingerprint(tmp_path):
    frames = [(round(i * DT, 6), []) for i in range(int(round(10.0 / DT)) + 1)]
    src = clean_tmp(tmp_path, frames, name="empty")
    assert src["frames_total"] == 501
    assert src["frames_with_targets"] == 0
    assert src["first_frame_target_count"] == 0
    assert src["n_rounds"] == 0



def test_regroup_lives_matches_naive_reference():
    """bisect 切片输出必须与逐边界全量列表推导逐点一致（含死亡端点追加、
    局末存活 tail、unpaired 计数、空边界间隙不产空生命）。"""
    import random

    rng = random.Random(20261011)
    for _round in range(64):
        t = 100.0
        segs = []
        for _seg in range(rng.randint(1, 4)):
            n = rng.randint(0, 12)
            seg = []
            for _p in range(n):
                t = round(t + rng.uniform(0.01, 0.05), 4)
                seg.append((t, rng.uniform(-5, 5), rng.uniform(-5, 5)))
            if seg:
                segs.append(seg)
        bounds = sorted({
            round(rng.uniform(100.0, t + 1.0), 3) for _ in range(rng.randint(0, 6))
        })
        got_lives, got_unpaired = cleaner._regroup_lives(
            [list(seg) for seg in segs], bounds, pair_after=0.05,
        )

        segs_sorted = sorted(segs, key=lambda s: s[0][0] if s else 0.0)
        segs_sorted = [seg for seg in segs_sorted if seg]
        paired = []
        seg_i = 0
        for d in bounds:
            while seg_i < len(segs_sorted) and \
                    segs_sorted[seg_i][-1][0] + 0.05 < d:
                seg_i += 1
            if seg_i < len(segs_sorted) and segs_sorted[seg_i][0][0] <= d:
                paired.append(d)
        ref_lives = []
        prev_d = None
        for d in paired:
            pts = [p for seg in segs_sorted for p in seg
                   if (prev_d is None or p[0] > prev_d) and p[0] <= d]
            if pts:
                if d > pts[-1][0]:
                    pts.append((d,) + pts[-1][1:])
                ref_lives.append(pts)
            prev_d = d
        if paired:
            tail = [p for seg in segs_sorted for p in seg if p[0] > prev_d]
        else:
            tail = [p for seg in segs_sorted for p in seg]
        if tail:
            ref_lives.append(tail)

        assert got_unpaired == len(bounds) - len(paired)
        assert got_lives == ref_lives, (
            f"round={_round} bounds={bounds} segs={segs}"
        )
