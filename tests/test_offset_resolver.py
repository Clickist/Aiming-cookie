# -*- coding: utf-8 -*-
"""offset_resolver 四级分辨率链单测（纯逻辑，不碰进程内存）。"""
import json
import struct
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from telemetry_capture import offset_resolver as orr


GOOD_ENTRY = {
    "label": "test",
    "rva_guobjectarray": "0x56666F8",
    "rva_slot_target": "0x531BD58",
    "rva_slot_scene": "0x53D4E18",
    "rva_blocks_expect": "0x5639290",
}
GOOD_DIGEST = "ab" * 32


@pytest.fixture()
def isolated_env(tmp_path, monkeypatch):
    """把四级链全部指向 tmp：包内表/缓存/云（关）。"""
    bundled = tmp_path / "offsets.json"
    bundled.write_text("{\n}", encoding="utf-8")
    cache = tmp_path / "offsets.local.json"
    monkeypatch.setenv("AIMING_COOKIE_OFFSETS_BUNDLED", str(bundled))
    monkeypatch.setenv("AIMING_COOKIE_OFFSETS_CACHE", str(cache))
    monkeypatch.delenv("AIMING_COOKIE_OFFSETS_URL", raising=False)
    monkeypatch.setattr(orr, "DEFAULT_CLOUD_URL", "")
    return type("Env", (), {"bundled": str(bundled), "cache": str(cache),
                            "digest": GOOD_DIGEST, "entry": GOOD_ENTRY})()


def _write_table(path, digest, entry):
    with open(path, "w", encoding="utf-8") as f:
        json.dump({digest: entry}, f)


class TestStructural:
    def test_valid(self):
        assert orr.entry_structural_ok(GOOD_ENTRY)

    def test_slots_optional(self):
        e = {"rva_guobjectarray": "0x10", "rva_slot_target": None}
        assert orr.entry_structural_ok(e)

    def test_missing_guoa(self):
        assert not orr.entry_structural_ok({"label": "x"})

    def test_bad_hex(self):
        assert not orr.entry_structural_ok({"rva_guobjectarray": "xyz"})

    def test_bad_slot_hex(self):
        assert not orr.entry_structural_ok(
            {"rva_guobjectarray": "0x10", "rva_slot_target": "zz"})


class TestLoadTable:
    def test_missing_file(self, tmp_path):
        assert orr.load_table(tmp_path / "nope.json") is None

    def test_corrupt_json(self, tmp_path):
        p = tmp_path / "bad.json"
        p.write_text("{not json", encoding="utf-8")
        assert orr.load_table(p) is None

    def test_skips_meta_and_nondicts(self, tmp_path):
        p = tmp_path / "t.json"
        p.write_text(json.dumps({"_format": "x", "k": "v", "a": {"b": 1}}), encoding="utf-8")
        assert orr.load_table(p) == {"a": {"b": 1}}


class TestResolutionChain:
    def test_bundled_hit(self, isolated_env):
        _write_table(isolated_env.bundled, isolated_env.digest, isolated_env.entry)
        d, ent, src = orr.resolve("/any/exe", digest=isolated_env.digest)
        assert src == "bundled" and ent["rva_guobjectarray"] == "0x56666F8"

    def test_cache_fallback(self, isolated_env):
        _write_table(isolated_env.cache, isolated_env.digest, isolated_env.entry)
        d, ent, src = orr.resolve("/any/exe", digest=isolated_env.digest)
        assert src == "cache"

    def test_bundled_bad_entry_falls_through(self, isolated_env):
        _write_table(isolated_env.bundled, isolated_env.digest,
                     {"rva_guobjectarray": "not-hex"})
        with pytest.raises(RuntimeError, match="RUNBOOK"):
            orr.resolve("/any/exe", digest=isolated_env.digest)

    def test_cloud_hit(self, isolated_env, monkeypatch):
        monkeypatch.setenv("AIMING_COOKIE_OFFSETS_URL", "https://example.test")
        monkeypatch.setattr(orr, "cloud_fetch",
                            lambda digest, base: dict(isolated_env.entry))
        d, ent, src = orr.resolve("/any/exe", digest=isolated_env.digest)
        assert src == "cloud"

    def test_auto_locates_and_caches(self, isolated_env, monkeypatch):
        seen = {}

        def fake_locate(p, exe_path):
            seen["called"] = True
            return {"label": "auto", "rva_guobjectarray": "0x1234",
                    "rva_slot_target": None, "rva_slot_scene": None,
                    "rva_blocks_expect": None}

        monkeypatch.setattr(orr, "locate_guoa", fake_locate)
        d, ent, src = orr.resolve("/any/exe", digest=isolated_env.digest, proc=object())
        assert src == "auto" and seen["called"]
        cached = json.load(open(isolated_env.cache, encoding="utf-8"))
        assert cached[isolated_env.digest]["rva_guobjectarray"] == "0x1234"

    def test_auto_needs_proc(self, isolated_env):
        with pytest.raises(RuntimeError, match="自适应定位失败"):
            orr.resolve("/any/exe", digest=isolated_env.digest, proc=None)

    def test_calibration_rejection_rescans_without_using_tables(self, isolated_env, monkeypatch):
        for path in (isolated_env.bundled, isolated_env.cache):
            _write_table(path, GOOD_DIGEST, GOOD_ENTRY)
        monkeypatch.setenv("AIMING_COOKIE_OFFSETS_URL", "https://example.test")
        monkeypatch.setattr(orr, "cloud_fetch", lambda *_: pytest.fail("unexpected cloud fetch"))
        new = dict(GOOD_ENTRY, rva_guobjectarray="0x1234")
        monkeypatch.setattr(orr, "locate_guoa", lambda *_: new)
        _, entry, source = orr.resolve("game.exe", GOOD_DIGEST, object(), rescan=True)
        assert (entry, source) == (new, "auto")
        assert orr.load_table(isolated_env.cache)[GOOD_DIGEST] == new

    def test_cloud_error_degrades(self, isolated_env, monkeypatch):
        monkeypatch.setenv("AIMING_COOKIE_OFFSETS_URL", "https://example.test")
        monkeypatch.setattr(orr, "cloud_fetch", lambda digest, base: None)
        with pytest.raises(RuntimeError):
            orr.resolve("/any/exe", digest=isolated_env.digest, proc=None)


class TestGuoaProbeBounds:
    """垃圾内存候选可令 nume - c*per_chunk < 0；探针必须钳到 0 而非负数读。"""

    def test_negative_take_does_not_reach_read(self):
        class FakeProc:
            base = 0

            def u64(self, addr):
                assert addr == 0x40000000, "read beyond the only populated chunk"
                return 0x50000000

            def i32(self, addr):
                return 1

            def read(self, addr, length):
                if length < 0:
                    raise AssertionError("negative read length=%d" % length)
                if addr == 0x1010:
                    return struct.pack("<Q8x4i", 0x40000000, 1000, 1, 100, 100)
                if addr == 0x50000000:
                    return struct.pack("<Q16x", 0x60000000)
                return b"\x00" * length

        class FakeNames:
            @staticmethod
            def read_class_name(p, blocks_rt, idx):
                return None

        assert orr._guoa_probe_ok(FakeProc(), 0x1000, 0, FakeNames) is False


@pytest.fixture
def object_memory():
    class Proc:
        base = 0

        def __init__(self):
            self.data = bytearray(0x10000)

        def read(self, addr, size):
            if addr <= 0 or addr + size > len(self.data):
                return None
            return bytes(self.data[addr:addr + size])

        def u64(self, addr):
            raw = self.read(addr, 8)
            return struct.unpack("<Q", raw)[0] if raw else None

        def i32(self, addr):
            raw = self.read(addr, 4)
            return struct.unpack("<i", raw)[0] if raw else None

    return Proc()


@pytest.mark.parametrize("subarray", [0, 0x10])
@pytest.mark.parametrize("stride", [0x18, 0x20])
def test_probe_enumeration_and_index_lookup_share_layout(
        monkeypatch, object_memory, subarray, stride):
    if sys.platform != "win32":
        pytest.skip("tp1 uses Win32 process APIs")
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "telemetry_capture"))
    import tp1

    p = object_memory
    monkeypatch.setattr(tp1, "RVA_GUOBJECTARRAY", 0x100)
    header = 0x100 + subarray
    struct.pack_into("<Q8x4i", p.data, header, 0x200, 128, 70, 2, 2)
    struct.pack_into("<2Q", p.data, 0x200, 0x1000, 0x2000)
    objects = [0x4000 + i * 0x40 for i in range(70)]
    for i, obj in enumerate(objects):
        chunk = 0x1000 if i < 64 else 0x2000
        struct.pack_into("<Q", p.data, chunk + i % 64 * stride, obj)
        struct.pack_into("<i", p.data, obj + 0x18, i + 1)
    names = SimpleNamespace(read_class_name=lambda _p, _blocks, idx: 0 < idx <= 70)
    assert orr._guoa_probe_ok(p, 0x100, 0, names)
    items, count = tp1.parse_object_array(p)
    assert count == 70 and list(items()) == objects
    assert tp1.current_object_array(p).header == header
    assert tp1.chunk_layout(p) == (0x200, 64, stride, 70)
    addr = tp1.make_item_addr(p)
    assert [p.u64(addr(i)) for i in range(count)] == objects

    # Enough valid names for the old probe, too few readable objects for tp1.
    for i in range(30, 64):
        struct.pack_into("<Q", p.data, 0x1000 + i * stride, 0)
    assert not orr._guoa_probe_ok(p, 0x100, 0, names)
    with pytest.raises(RuntimeError, match="布局未匹配"):
        tp1.parse_object_array(p)


def test_bad_live_cache_falls_through_and_is_replaced(isolated_env, monkeypatch, object_memory):
    bad = dict(GOOD_ENTRY, rva_guobjectarray="0x100", rva_blocks_expect=None)
    _write_table(isolated_env.cache, GOOD_DIGEST, bad)
    monkeypatch.setattr(orr, "locate_guoa", lambda *_: GOOD_ENTRY)
    _, entry, source = orr.resolve("game.exe", GOOD_DIGEST, object_memory)
    assert (entry, source) == (GOOD_ENTRY, "auto")
    assert orr.load_table(isolated_env.cache)[GOOD_DIGEST] == GOOD_ENTRY


@pytest.mark.parametrize("pids,layout_failure", [([11, 22], False), ([11, 11], True)])
def test_wait_reattaches_after_pid_change_or_layout_failure(monkeypatch, pids, layout_failure):
    if sys.platform != "win32":
        pytest.skip("target_poll2 uses Win32 process APIs")
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "telemetry_capture"))
    import target_poll2 as poll

    attached = []
    live = iter(pids)

    def attach(pid, *, rescan):
        attached.append((pid, rescan))
        return SimpleNamespace(pid=pid, base=0)

    def parse(_):
        if layout_failure and len(attached) == 1:
            raise poll.ObjectArrayLayoutError("bad layout")
        return iter, 0

    monkeypatch.setattr(poll.t, "find_pid", lambda: next(live))
    monkeypatch.setattr(poll.t, "Proc", attach)
    monkeypatch.setattr(poll.t, "parse_object_array", parse)
    monkeypatch.setattr(poll, "calibrate", lambda *_: len(attached) == 2)
    monkeypatch.setattr(poll.time, "sleep", lambda _: None)
    monkeypatch.setattr(sys, "argv", ["target_poll2", "--wait"])
    poll.main()
    assert attached == [(pids[0], False), (pids[1], layout_failure)]


class TestCacheWrite:
    def test_save_merges_and_drops_bad(self, isolated_env):
        _write_table(isolated_env.cache, "cd" * 32, {"rva_guobjectarray": "zz"})
        orr.save_cache_entry(isolated_env.cache, isolated_env.digest,
                             dict(GOOD_ENTRY, rva_guobjectarray="0xABCD"))
        table = json.load(open(isolated_env.cache, encoding="utf-8"))
        assert table[isolated_env.digest]["rva_guobjectarray"] == "0xABCD"
        assert "cd" * 32 not in table


class TestCloudFetch:
    def test_structural_gate(self, isolated_env, monkeypatch):
        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return json.dumps({"label": "cloud", "rva_guobjectarray": "nothex"}).encode()

        monkeypatch.setenv("AIMING_COOKIE_OFFSETS_URL", "https://example.test")
        monkeypatch.setattr("urllib.request.urlopen", lambda *a, **k: Resp())
        assert orr.cloud_fetch(isolated_env.digest, "https://example.test") is None
