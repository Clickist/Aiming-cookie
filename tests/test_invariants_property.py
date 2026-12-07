"""Deterministic telemetry invariants. The pytest case ID is the reproducing seed."""

import json
import math
import random
from datetime import datetime, timedelta, timezone
from itertools import accumulate, combinations

import pytest

from kovaak_tracker.csv_parser import _unwrap_relative_seconds
from kovaak_tracker.input_fusion import fuse_press_edges
from kovaak_tracker.telemetry_signals import _is_in_view_frustum, project_world_to_viewport
from kovaak_tracker.time_alignment import TimeAlignmentError, resolve_time_window
from telemetry_capture.cleaner import _regroup_lives
from telemetry_capture.merge_channels import _aim_error_deg, death_aim_check, kill_click_check


@pytest.fixture(params=range(2026120700, 2026120940), ids=lambda seed: f"seed-{seed}")
def rng(request):
    return random.Random(request.param)


def _rotate(local, pitch, yaw):
    forward, right, up = local
    p, y = map(math.radians, (pitch, yaw))
    flat = forward * math.cos(p) - up * math.sin(p)
    return (flat * math.cos(y) - right * math.sin(y),
            flat * math.sin(y) + right * math.cos(y),
            forward * math.sin(p) + up * math.cos(p))


def test_camera_geometry(rng, tmp_path):
    pitch, yaw = rng.uniform(-80, 80), rng.uniform(-180, 180)
    pos = tuple(rng.uniform(-8000, 8000) for _ in range(3))
    depth = rng.uniform(10, 4000)
    right, up = (depth * rng.uniform(-2, 2) for _ in range(2))
    radius, fov = rng.uniform(5, 100), rng.uniform(60, 140)
    local = (depth, right, up)
    ray = _rotate(local, pitch, yaw)
    target = tuple(a + b for a, b in zip(pos, ray))
    camera = dict(target=target, camera_pos=pos, rot=(pitch, yaw, 0),
                  horizontal_fov_deg=fov, target_radius_cm=radius)
    focal = 960 / math.tan(math.radians(fov / 2))
    angular_radius = math.atan2(radius, math.hypot(*local))
    expected = (960 + focal * right / depth, 540 - focal * up / depth, focal * angular_radius)
    pixels = project_world_to_viewport(**camera)
    assert pixels == pytest.approx(expected, abs=1e-8), camera
    level = dict(camera, target=local, camera_pos=(0, 0, 0), rot=(0, 0, 0))
    assert project_world_to_viewport(**level) == pytest.approx(pixels, abs=1e-8), camera
    dyaw = math.atan2(local[1], local[0])
    assert pixels[0] == pytest.approx(960 + focal * math.tan(dyaw)), camera
    assert all(map(math.isfinite, pixels)), camera
    visible = (abs(dyaw) <= math.radians(fov / 2) + angular_radius
               and abs(math.atan2(up, depth)) <= math.atan(540 / focal) + angular_radius)
    assert _is_in_view_frustum(**camera) == visible, camera

    # A larger radius can admit the disk, but cannot make a rear or grazing
    # center safely projectable. Fixed axes exercise arbitrarily small depths.
    for unsafe_depth in (-depth, 0, depth * 1e-15):
        unsafe = dict(level, target=(unsafe_depth, depth, up), target_radius_cm=depth * 1000)
        assert not _is_in_view_frustum(**unsafe), unsafe
        with pytest.raises(ValueError):
            project_world_to_viewport(**unsafe)

    # Compare both orientations of a spherical angle, including obtuse angles.
    other_pitch, other_yaw = rng.uniform(-89, 89), rng.uniform(-180, 180)
    a = _rotate((1, 0, 0), pitch, yaw)
    b = _rotate((1, 0, 0), other_pitch, other_yaw)
    expected_angle = math.degrees(math.acos(max(-1, min(1, sum(x*y for x, y in zip(a, b))))))
    angle = _aim_error_deg(b, (0, 0, 0), (pitch, yaw))
    reverse = _aim_error_deg(a, (0, 0, 0), (other_pitch, other_yaw))
    assert angle == pytest.approx(expected_angle, abs=1e-9), (a, b)
    assert reverse == pytest.approx(angle, abs=1e-9), (a, b)

    # Both public merge checks round their geometric receipts to millidegrees.
    frame = {"ev": "frame", "t": 1.0, "targets": [[1, *b]]}
    (tmp_path / "round_01.jsonl").write_text(json.dumps(frame), encoding="utf-8")
    rounds = [{"round": 1, "targets": [{"addr": 1, "lives": [{"t_end": 1.0}]}]}]
    cam = {"frames": [(1.0, (0, 0, 0), (pitch, yaw, 0), fov)]}
    click = kill_click_check(tmp_path, rounds, cam, [1.0], 0, [1.0])
    death = death_aim_check(tmp_path, rounds, cam, [1.0])
    for receipt in (click, death):
        assert receipt["n"] == 1 and receipt["median_deg"] == round(expected_angle, 3), (a, b)


def test_csv_kill_clock(rng):
    midnight = datetime(2026, 1, 1)
    start = midnight + timedelta(milliseconds=rng.choice([0, -rng.randint(1, 5000),
                                                         rng.randint(0, 86_390_000)]))
    offsets = [-rng.randint(1, 5), 0]
    for t in accumulate(rng.randint(5, 2500) for _ in range(rng.randint(5, 40))):
        offsets.extend([t, t - rng.randint(0, 4)])
    stamps = [start + timedelta(milliseconds=i) for i in offsets]
    actual = _unwrap_relative_seconds(stamps, start)
    expected = [ms / 1000 for ms in accumulate(offsets, max, initial=0)][1:]
    assert actual == pytest.approx(expected), (start, offsets)

    # A genuine, large forward interval within the same day is still positive.
    hours = rng.randint(13, 20)
    assert _unwrap_relative_seconds([midnight + timedelta(hours=hours)], midnight) == [hours * 3600]


def test_mapped_stats_clock(rng):
    tz = timezone(timedelta(minutes=15 * rng.randint(-48, 56)))
    day = datetime(rng.randint(2020, 2030), 1, 1, tzinfo=tz) + timedelta(days=rng.randrange(366))
    perf = day + timedelta(milliseconds=rng.choice([0, rng.randint(-1999, 1999),
                                                   rng.randrange(86_400_000)]))
    perf_ms = round(perf.timestamp() * 1000)
    header = {"challenge_start_utc": perf_ms, "challenge_profile": {"time_limit": 60}}
    mapping = {"version": "stats_local_to_utc.v1",
               "utc_offset_minutes": int(tz.utcoffset(None).total_seconds() // 60)}
    for skew in (-2000, 2000, rng.randint(-1999, 1999), -2001, 2001):
        stamp = (perf + timedelta(milliseconds=skew)).strftime("%H:%M:%S.%f")
        args = dict(stats_challenge_start=stamp, stats_local_to_utc_mapping=mapping)
        if abs(skew) <= 2000:
            window = resolve_time_window(header, **args)
            assert window.start_ms == perf_ms + skew, (perf, stamp, mapping)
        else:
            with pytest.raises(TimeAlignmentError, match="anchor_conflict"):
                resolve_time_window(header, **args)


def _best_edges(trace, telemetry, tolerance):
    # Exhaust all ordered subsets at the highest feasible cardinality.
    for count in range(min(len(trace), len(telemetry)), -1, -1):
        best = None
        for left in combinations(range(len(trace)), count):
            for right in combinations(range(len(telemetry)), count):
                distances = [abs(trace[i] - telemetry[j]) for i, j in zip(left, right)]
                if all(d <= tolerance for d in distances):
                    score = (sum(distances), left, right)
                    if best is None or score < best:
                        best = score
        if best is not None:
            return [(trace[i], telemetry[j]) for i, j in zip(best[1], best[2])]


def test_ordered_press_fusion(rng):
    trace, telemetry = (sorted(rng.choices(range(25), k=rng.randrange(8))) for _ in range(2))
    tolerance = rng.randint(0, 9)
    fused = fuse_press_edges(trace, telemetry, tolerance_ms=tolerance)
    actual = [(e["time_ms"] + e["residual_ms"], e["time_ms"]) for e in fused["edges"] if e["matched"]]
    case = (trace, telemetry, tolerance)
    assert actual == _best_edges(trace, telemetry, tolerance), case
    distances = [abs(t - u) for t, u in actual]
    assert all(d <= tolerance for d in distances), case
    validation = fused["validation"]
    assert validation["residual_max_ms"] == max(distances, default=None), case
    assert validation["matched"] == len(actual), case
    assert validation["trace_only"] == len(trace) - len(actual), case
    assert validation["telemetry_only"] == len(telemetry) - len(actual), case

    unused = trace.copy()
    for time in telemetry:
        candidates = [t for t in unused if abs(t - time) <= tolerance]
        if candidates:
            unused.remove(min(candidates, key=lambda t: abs(t - time)))
    assert len(actual) >= len(trace) - len(unused), case


def test_life_boundaries(rng):
    expected = []
    segments = []
    boundaries = []
    start = rng.randint(0, 100)
    for number in range(rng.randint(2, 6)):
        size = 1 if number == 0 else rng.randint(1, 10)
        obs = [(start + t, rng.random(), rng.random(), rng.random()) for t in range(size)]
        death = obs[-1][0] + (0.5 if number == 0 else rng.choice([0, 0.25, 0.5]))
        boundaries.append(death)
        life = obs.copy()
        if death > obs[-1][0]:
            life.append((death, *obs[-1][1:]))
        expected.append(life)
        # Interleaved and internally unordered source segments.
        parts = [obs[::2], obs[1::2]]
        for part in parts:
            if part:
                rng.shuffle(part)
                segments.append(part)
        start += size + 5
    if rng.choice([False, True]):
        tail = [(start, 1, 2, 3)]
        segments.append(tail)
        expected.append(tail)
    rng.shuffle(segments)
    boundaries.extend([boundaries[0], start + 10])
    rng.shuffle(boundaries)
    actual, unpaired = _regroup_lives(segments, boundaries, pair_after=2)
    assert (actual, unpaired) == (expected, 1), (segments, boundaries)
    assert actual[0][-1][0] > actual[0][0][0], (segments, boundaries)
    for life in actual:
        times = [p[0] for p in life]
        assert times and times == sorted(times), (segments, boundaries)
