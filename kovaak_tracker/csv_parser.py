"""Parser for KovaaK's Stats CSV files.

A KovaaK's stats file is a single CSV with three sections separated by blank
lines (and a weapon-config line that precedes the summary):

  1. Kill table          — one row per kill, fixed 13-column header
  2. Weapon config row   — per-weapon aggregates, ends the kill table
  3. Summary block       — ``Key:,Value`` pairs (kills, TTK, Challenge Start...)
  4. Input config block  — ``Key:,Value`` pairs (FOV, DPI, Sens, Resolution...)

The kill table and the two key/value blocks are separated by blank lines.
``Challenge Start`` lives in the summary block and is the wall-clock anchor used
to convert ``Timestamp`` (also wall-clock ``HH:MM:SS.mmm``) into scenario-relative
seconds.
"""

from __future__ import annotations

import codecs
import math
from dataclasses import dataclass, field
from datetime import datetime
from itertools import zip_longest
from pathlib import Path


KILL_HEADER = (
    "Kill #",
    "Timestamp",
    "Bot",
    "Weapon",
    "TTK",
    "Shots",
    "Hits",
    "Accuracy",
    "Damage Done",
    "Damage Possible",
    "Efficiency",
    "Cheated",
    "OverShots",
)


GAME_YAW: dict[str, float] = {
    "Source": 0.022,
    "CSGO": 0.022,
    "CS2": 0.022,
    "Quake": 0.022,
    "Quake Live": 0.022,
    "Reflex": 0.022,
    "Apex Legends": 0.022,
    "Valorant": 0.07,
    "Overwatch": 0.0066,
    "Overwatch 2": 0.0066,
    "Call of Duty": 0.0066,
    "COD": 0.0066,
    "Fortnite": 0.022,
}

_GAME_YAW_LOWER: dict[str, float] = {k.lower(): v for k, v in GAME_YAW.items()}


class _KillColumn(list):
    def tolist(self):
        return list(self)

    @property
    def iloc(self):
        return self

    def max(self):
        return max((v for v in self if v is not None and v == v), default=math.nan)

    def min(self):
        return min((v for v in self if v is not None and v == v), default=math.nan)


class _KillRowPositions:
    def __init__(self, table):
        self.table = table

    def __getitem__(self, key):
        if isinstance(key, tuple):
            row, col = key
            return self.table._rows[row][self.table.columns[col]]
        if isinstance(key, slice):
            return KillsTable(self.table._rows[key])
        return self.table._rows[key].copy()


class KillsTable:
    """The ordered kill records and column operations used by Stats consumers."""

    columns = (*KILL_HEADER, "Timestamp_dt", "time_s")

    def __init__(self, rows=()):
        self._rows = list(rows)

    @property
    def index(self):
        return range(len(self._rows))

    @property
    def empty(self):
        return not self._rows

    @property
    def iloc(self):
        return _KillRowPositions(self)

    def __len__(self):
        return len(self._rows)

    def __iter__(self):
        return iter(self.columns)

    def __getitem__(self, col):
        if col not in self.columns:
            raise KeyError(col)
        return _KillColumn(row[col] for row in self._rows)

    def iterrows(self):
        return ((i, row.copy()) for i, row in enumerate(self._rows))

    def to_dict(self, orient="dict"):
        if orient == "records":
            return [row.copy() for row in self._rows]
        if orient == "dict":
            return {col: dict(enumerate(self[col])) for col in self.columns}
        raise ValueError(f"unsupported kill table orientation: {orient}")

    def equals(self, other):
        if not isinstance(other, KillsTable) or len(self) != len(other):
            return False
        return all(
            a == b or (a != a and b != b)
            for left, right in zip(self._rows, other._rows)
            for a, b in zip(left.values(), right.values())
        )


def _kill_number(raw):
    if raw is None or "_" in raw:
        return math.nan
    try:
        return int(raw)
    except ValueError:
        try:
            return float(raw)
        except ValueError:
            return math.nan


def _kill_table(rows: list[list[str]], start: datetime) -> KillsTable:
    if rows and max(map(len, rows)) != len(KILL_HEADER):
        raise ValueError("Kill row width does not match the Stats header")
    records = []
    for cells in rows:
        row = dict(zip_longest(KILL_HEADER, cells))
        for col in ("Kill #", "Shots", "Hits", "Cheated", "OverShots"):
            value = _kill_number(row[col])
            if value != value:
                row[col] = None
            elif not -(2**63) <= value < 2**63 or int(value) != value:
                raise TypeError(f"{col} must contain signed 64-bit integers")
            else:
                row[col] = int(value)
        for col in ("Accuracy", "Damage Done", "Damage Possible", "Efficiency"):
            row[col] = _kill_number(row[col])
        row["TTK"] = _kill_number(row["TTK"].rstrip("s") if row["TTK"] else None)
        row["Timestamp_dt"] = _parse_wallclock(row["Timestamp"])
        records.append(row)

    times = _unwrap_relative_seconds([row["Timestamp_dt"] for row in records], start)
    for row, time_s in zip(records, times):
        row["time_s"] = time_s
    return KillsTable(records)


@dataclass(frozen=True)
class KovaaKStats:
    """One parsed KovaaK's stats CSV file."""

    kills: KillsTable
    summary: dict[str, str]
    config: dict[str, str]
    file_name: str
    weapon_aggregates: tuple[dict[str, object], ...] = ()
    field_presence: dict[str, tuple[str, ...]] = field(default_factory=dict)

    @property
    def challenge_start(self) -> datetime:
        """Scenario start as wall-clock datetime (the alignment anchor)."""
        return _parse_wallclock(self._require_challenge_start())

    @property
    def scenario(self) -> str:
        return self.summary["Scenario"]

    def _require_challenge_start(self) -> str:
        """[rb P1-2 2026-10-11] summary 被截断（磁盘满/同步中断）时按合同抛
        ValueError 而非裸 KeyError——调用方（worker 按注释「坏 CSV→先抛
        ValueError」设计）按 ValueError 分类为输入问题，漏接会错标 retryable。
        """
        value = self.summary.get("Challenge Start")
        if not value:
            raise ValueError(
                "KovaaK Stats CSV summary block is missing 'Challenge Start' "
                "(file may be truncated)"
            )
        return value

    @property
    def dpi(self) -> int | None:
        try:
            return int(float(self.config["DPI"]))
        except (KeyError, ValueError):
            return None

    @property
    def fov(self) -> float | None:
        try:
            return float(self.config["FOV"])
        except (KeyError, ValueError):
            return None

    @property
    def horiz_sens(self) -> float | None:
        try:
            return float(self.config["Horiz Sens"])
        except (KeyError, ValueError):
            return None

    @property
    def vert_sens(self) -> float | None:
        try:
            return float(self.config["Vert Sens"])
        except (KeyError, ValueError):
            return None

    @property
    def resolution(self) -> str:
        return self.config["Resolution"]

    @property
    def sens_scale(self) -> str:
        """KovaaK's Sens Scale 字段(游戏名,决定 yaw 用于 cm/360 计算)。"""
        return self.config.get("Sens Scale", "")

    @property
    def yaw(self) -> float | None:
        """该 session 的 game yaw(度/count),基于 Sens Scale。未知 game → None。"""
        return _GAME_YAW_LOWER.get(self.sens_scale.lower())

    @property
    def cm_per_360(self) -> float | None:
        """从 DPI + Horiz Sens + yaw 算 cm/360。

        - Sens Scale = "cm/360" 时,Horiz Sens 直接是 cm/360 物理值(KovaaK's 特殊 scale)
        - 已知 yaw 的 game:cm/360 = 914.4 / (DPI × Horiz_Sens × yaw)
        - 未知 game / 缺 DPI / 缺 Horiz Sens → None(用户需手填)
        """
        scale = self.sens_scale
        if scale.lower() == "cm/360":
            try:
                return float(self.config["Horiz Sens"])
            except (KeyError, ValueError):
                return None
        yaw = _GAME_YAW_LOWER.get(scale.lower())
        if yaw is None:
            return None
        try:
            return round(914.4 / (self.dpi * self.horiz_sens * yaw), 2)
        except (KeyError, ValueError, TypeError, ZeroDivisionError):
            return None


def parse_stats_csv(csv_path: str | Path) -> KovaaKStats:
    """Parse a KovaaK's stats CSV into kills table + summary + config.

    Raises ``ValueError`` if the kill-table header does not match the expected
    schema (guards against unrelated CSVs being handed in), or if the summary
    block is truncated and ``Challenge Start`` is missing (same ValueError
    contract — a bare KeyError would be misclassified as an internal error).
    """
    csv_path = Path(csv_path)
    return parse_stats_bytes(csv_path.read_bytes(), file_name=csv_path.name)


def parse_stats_bytes(data: bytes, *, file_name: str = "<memory>") -> KovaaKStats:
    """Parse the exact Stats bytes already accepted by a source fingerprint."""
    encoding = "utf-16" if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else "utf-8-sig"
    try:
        lines = data.decode(encoding).splitlines()
    except UnicodeDecodeError as exc:
        raise ValueError(f"KovaaK Stats CSV is not valid {exc.encoding.upper()}") from exc

    if not lines or lines[0].strip() != ",".join(KILL_HEADER):
        found = lines[0] if lines else "<empty>"
        raise ValueError(
            f"Unexpected KovaaK's stats header: {found!r}. "
            f"Expected {','.join(KILL_HEADER)}."
        )

    kill_rows: list[list[str]] = []
    weapon_header_idx = len(lines)
    for idx in range(1, len(lines)):
        line = lines[idx]
        if line.strip() == "":
            continue
        cells = line.split(",")
        if cells and cells[0] == "Weapon":
            weapon_header_idx = idx
            break
        kill_rows.append(cells)

    weapon_aggregates: list[dict[str, object]] = []
    summary_start_idx = weapon_header_idx + 1
    if weapon_header_idx < len(lines):
        weapon_header = [cell.strip() for cell in lines[weapon_header_idx].split(",")]
        required_weapon_fields = (
            "Weapon",
            "Shots",
            "Hits",
            "Damage Done",
            "Damage Possible",
        )
        if tuple(weapon_header[:5]) != required_weapon_fields:
            raise ValueError("Unexpected KovaaK's weapon aggregate header")
        row_idx = weapon_header_idx + 1
        while row_idx < len(lines) and lines[row_idx].strip():
            cells = lines[row_idx].split(",")
            if not cells or not cells[0].strip():
                break
            weapon_aggregates.append(_parse_weapon_aggregate(cells))
            row_idx += 1
        while row_idx < len(lines) and not lines[row_idx].strip():
            row_idx += 1
        summary_start_idx = row_idx

    summary, config = _parse_kv_blocks(lines, summary_start_idx - 1)
    if not summary.get("Challenge Start"):
        raise ValueError(
            "KovaaK Stats CSV summary block is missing 'Challenge Start' "
            "(file may be truncated)"
        )

    kills = _kill_table(kill_rows, _parse_wallclock(summary["Challenge Start"]))

    return KovaaKStats(
        kills=kills,
        summary=summary,
        config=config,
        file_name=file_name,
        weapon_aggregates=tuple(weapon_aggregates),
        field_presence={
            "summary": tuple(summary),
            "config": tuple(config),
            "weapon_aggregates": (
                "Weapon",
                "Shots",
                "Hits",
                "Damage Done",
                "Damage Possible",
            ) if weapon_aggregates else (),
        },
    )


def _parse_weapon_aggregate(cells: list[str]) -> dict[str, object]:
    fields = ("Weapon", "Shots", "Hits", "Damage Done", "Damage Possible")
    aggregate: dict[str, object] = {}
    aggregate["Weapon"] = cells[0].strip()
    for index, field_name in enumerate(fields[1:], start=1):
        raw = cells[index].strip() if index < len(cells) else ""
        if raw == "":
            aggregate[field_name] = None
        elif field_name in {"Shots", "Hits"}:
            try:
                aggregate[field_name] = int(raw)
            except ValueError as exc:
                raise ValueError(f"invalid weapon aggregate {field_name}: {raw!r}") from exc
        else:
            try:
                aggregate[field_name] = float(raw)
            except ValueError as exc:
                raise ValueError(f"invalid weapon aggregate {field_name}: {raw!r}") from exc
    return aggregate


def _unwrap_relative_seconds(
    timestamps: list[datetime], challenge_start: datetime
) -> list[float]:
    day_us = 86_400_000_000
    last_clock_us = _time_of_day_microseconds(challenge_start)
    elapsed_us = 0
    latest_us = 0
    result: list[float] = []
    for timestamp in timestamps:
        clock_us = _time_of_day_microseconds(timestamp)
        step_us = clock_us - last_clock_us
        if step_us < -day_us // 2:
            step_us += day_us
        elif step_us >= day_us - 1_000_000:
            # Subsecond disorder across midnight looks like an almost 24-hour advance.
            step_us -= day_us
        elapsed_us += step_us
        latest_us = max(latest_us, elapsed_us)
        result.append(latest_us / 1_000_000)
        last_clock_us = clock_us
    return result


def _time_of_day_microseconds(value: datetime) -> int:
    return (
        ((value.hour * 60 + value.minute) * 60 + value.second) * 1_000_000
        + value.microsecond
    )


def _parse_kv_blocks(lines: list[str], start_idx: int) -> tuple[dict[str, str], dict[str, str]]:
    """Parse the two ``Key:,Value`` blocks after the weapon-config row.

    The first block is the challenge summary, the second (after a blank line) is
    the input/game config. A row is ``Key:,Value`` — i.e. the first cell is the
    key, the second cell is the value, the comma sits between them.
    """
    blocks: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for line in lines[start_idx + 1:]:
        if line.strip() == "":
            if current is not None:
                blocks.append(current)
                current = None
            continue
        if current is None:
            current = {}
        cells = line.split(",", 1)
        if len(cells) != 2:
            continue
        key, value = cells[0].strip(), cells[1].strip()
        if key.endswith(":"):
            key = key[:-1].strip()
        if key:
            current[key] = value
    if current is not None:
        blocks.append(current)

    summary = blocks[0] if blocks else {}
    config = blocks[1] if len(blocks) > 1 else {}
    return summary, config


def _parse_wallclock(ts: str) -> datetime:
    """Parse a KovaaK's wall-clock timestamp ``HH:MM:SS.mmm``.

    KovaaK's logs time-of-day with milliseconds and no date. We anchor to a
    fixed epoch date because only *deltas* between timestamps are used for
    alignment — the absolute date is irrelevant.
    """
    return datetime.strptime(ts, "%H:%M:%S.%f")


__all__ = ["KillsTable", "KovaaKStats", "parse_stats_bytes", "parse_stats_csv", "KILL_HEADER"]
