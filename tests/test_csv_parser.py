"""Tests for csv_parser cm/360 calculation (per-game yaw table).

验证 cm/360 = 914.4 / (yaw × Horiz_Sens × DPI) 在各 game yaw 下算对,
以及未知 game / 缺字段 / "cm/360" scale 的 fallback 行为。

信源:Gemini grounding search 2026-07-05(Valorant yaw=0.07 经用户真实 CSV 验证 51.03)。
"""
from __future__ import annotations

import codecs
from pathlib import Path

import pandas as pd
import pytest

from kovaak_tracker.csv_parser import KovaaKStats, parse_stats_bytes, parse_stats_csv


def _make_stats(config: dict[str, str]) -> KovaaKStats:
    """Construct minimal KovaaKStats for property testing (no real CSV needed)."""
    return KovaaKStats(
        kills=pd.DataFrame(),
        summary={},
        config=config,
        file_name="test",
    )


@pytest.mark.parametrize(("encoding", "bom"), [
    ("utf-8", b""),
    ("utf-8", codecs.BOM_UTF8),
    ("utf-16-le", codecs.BOM_UTF16_LE),
    ("utf-16-be", codecs.BOM_UTF16_BE),
])
def test_parse_stats_bytes_matches_file_parser(encoding, bom):
    source = Path(
        "examples/1wall 6targets small - Challenge - 2026.06.23-23.44.51 Stats.csv"
    )
    from_file = parse_stats_csv(source)
    text = source.read_text(encoding="utf-8-sig")
    from_bytes = parse_stats_bytes(bom + text.encode(encoding), file_name=source.name)

    assert from_bytes.summary == from_file.summary
    assert from_bytes.config == from_file.config
    assert from_bytes.file_name == from_file.file_name
    assert from_bytes.kills.equals(from_file.kills)
    assert from_bytes.weapon_aggregates == from_file.weapon_aggregates


def test_truncated_utf16_stats_rejects_partial_code_unit():
    source = Path("examples/1wall 6targets small - Challenge - 2026.06.23-23.44.51 Stats.csv")
    data = codecs.BOM_UTF16_LE + source.read_text(encoding="utf-8-sig").encode("utf-16-le")
    with pytest.raises(ValueError, match="UTF-16"):
        parse_stats_bytes(data[:-1])


def test_stats_preserve_millisecond_start_unwrap_midnight_and_parse_weapon_aggregates():
    parsed = parse_stats_bytes(
        b"\n".join(
            [
                b"Kill #,Timestamp,Bot,Weapon,TTK,Shots,Hits,Accuracy,Damage Done,Damage Possible,Efficiency,Cheated,OverShots",
                b"1,23:59:59.797,target,BB Gun,0.001000s,1,1,1.0,1.0,1.0,1.0,0,0",
                b"2,00:00:00.047,target,BB Gun,0.001000s,1,0,0.0,0.0,1.0,0.0,0,0",
                b"Weapon,Shots,Hits,Damage Done,Damage Possible,,Sens Scale,Horiz Sens",
                b"BB Gun,2,1,1.0,2.0,,Source,1.0",
                b"",
                b"Challenge Start:,23:59:59.797",
                b"Scenario:,midnight fixture",
                b"",
            ]
        ),
        file_name="midnight Stats.csv",
    )

    assert parsed.challenge_start.microsecond == 797_000
    assert parsed.kills["time_s"].tolist() == [0.0, 0.25]
    assert parsed.weapon_aggregates == (
        {
            "Weapon": "BB Gun",
            "Shots": 2,
            "Hits": 1,
            "Damage Done": 1.0,
            "Damage Possible": 2.0,
        },
    )
    assert parsed.field_presence == {
        "summary": ("Challenge Start", "Scenario"),
        "config": (),
        "weapon_aggregates": (
            "Weapon",
            "Shots",
            "Hits",
            "Damage Done",
            "Damage Possible",
        ),
    }




def test_cm_per_360_valorant():
    """Valorant yaw=0.07: DPI 1600 × Horiz 0.16 → 51.03 cm/360。

    用户真实 CSV 验证(memory user-aim-config 已更新 51)。
    """
    s = _make_stats({"Sens Scale": "Valorant", "DPI": "1600", "Horiz Sens": "0.16"})
    assert s.sens_scale == "Valorant"
    assert s.yaw == 0.07
    assert abs(s.cm_per_360 - 51.03) < 0.01


def test_cm_per_360_source_engine():
    """CSGO/Source yaw=0.022: DPI 800 × Horiz 1.0 → 51.95 cm/360。

    社区共识:CSGO 1.0 sens @ 800 DPI ≈ 52 cm/360。
    """
    s = _make_stats({"Sens Scale": "Source", "DPI": "800", "Horiz Sens": "1.0"})
    assert s.yaw == 0.022
    assert abs(s.cm_per_360 - 51.95) < 0.01


def test_cm_per_360_overwatch():
    """Overwatch yaw=0.0066: 不同 game 不同 yaw(验证 yaw 表区分 game)。"""
    s = _make_stats({"Sens Scale": "Overwatch", "DPI": "1600", "Horiz Sens": "5.0"})
    assert s.yaw == 0.0066
    assert abs(s.cm_per_360 - 17.32) < 0.01




def test_cm_per_360_unknown_game_returns_none():
    """未知 game(如 R6 XFactorAiming)→ yaw=None, cm/360=None(用户需手填)。

    保守策略:不用错公式猜,让用户填。
    """
    s = _make_stats({"Sens Scale": "Rainbow Six Siege", "DPI": "1600", "Horiz Sens": "0.16"})
    assert s.yaw is None
    assert s.cm_per_360 is None


def test_cm_per_360_scale_is_cm360_uses_horiz_directly():
    """KovaaK's 'cm/360' scale: Horiz Sens 直接是 cm/360 物理值(最可靠来源)。

    用户在 KovaaK's 选 'cm/360' scale 时,Horiz Sens 就是实测 cm/360。
    """
    s = _make_stats({"Sens Scale": "cm/360", "Horiz Sens": "48.0"})
    assert s.cm_per_360 == 48.0


def test_cm_per_360_missing_dpi_returns_none():
    """缺 DPI 字段 → 无法算 → None(不崩)。"""
    s = _make_stats({"Sens Scale": "Valorant", "Horiz Sens": "0.16"})
    assert s.cm_per_360 is None


def test_cm_per_360_missing_horiz_sens_returns_none():
    """缺 Horiz Sens → 无法算 → None(不崩)。"""
    s = _make_stats({"Sens Scale": "Valorant", "DPI": "1600"})
    assert s.cm_per_360 is None


def test_cm_per_360_empty_config_returns_none():
    """空 config → sens_scale='' 不在表里 → None(不崩)。"""
    s = _make_stats({})
    assert s.sens_scale == ""
    assert s.yaw is None
    assert s.cm_per_360 is None



_VALID_KILL_HEADER = ",".join([
    "Kill #", "Timestamp", "Bot", "Weapon", "TTK", "Shots", "Hits",
    "Accuracy", "Damage Done", "Damage Possible", "Efficiency", "Cheated",
    "OverShots",
])


def _valid_csv_bytes(summary_lines: list[str]) -> bytes:
    lines = [
        _VALID_KILL_HEADER,
        "1,12:00:00.100,Bot,Weapon,0.5s,2,1,50%,100,200,50%,0,1",
        "",
        "Weapon,Shots,Hits,Damage Done,Damage Possible",
        "Pistol,2,1,100,200",
        "",
        *summary_lines,
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")


def test_truncated_summary_raises_value_error_not_keyerror():
    """磁盘满/同步中断截掉 summary 块：裸 KeyError 会被 worker 按
    internal_unknown/retryable 错分类，合同是坏 CSV → ValueError。"""
    data = _valid_csv_bytes(["Kills:,1", "TTK:,0.5"])
    with pytest.raises(ValueError, match="Challenge Start"):
        parse_stats_bytes(data, file_name="truncated.csv")


def test_empty_summary_raises_value_error_not_keyerror():
    data = _valid_csv_bytes([])
    with pytest.raises(ValueError, match="Challenge Start"):
        parse_stats_bytes(data, file_name="empty-summary.csv")


def test_challenge_start_property_raises_value_error_for_missing_key():
    stats = _make_stats({})
    with pytest.raises(ValueError, match="Challenge Start"):
        stats.challenge_start  # noqa: B018 (property raises)


def test_kill_table_matches_official_rows_and_supports_positional_access():
    csv = Path("examples/1wall 6targets small - Challenge - 2026.06.23-23.44.51 Stats.csv")
    stats = parse_stats_csv(csv)
    kills = stats.kills
    assert len(kills.index) == int(stats.summary["Kills"]) == 114
    assert not kills.empty and "time_s" in kills and "Shots" in kills.columns
    assert kills.iloc[0]["time_s"] == kills["time_s"].min()
    assert kills.iloc[-1, -1] == kills["time_s"].max()
    assert kills["Shots"].tolist() == [row["Shots"] for _, row in kills.iterrows()]
    assert kills.iloc[:1].to_dict("records") == [kills.iloc[0]]
