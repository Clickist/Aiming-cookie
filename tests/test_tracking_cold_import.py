from __future__ import annotations

import subprocess
import sys
from pathlib import Path


def test_desktop_analysis_without_optional_science_packages():
    root = Path(__file__).resolve().parents[1]
    script = '''
import importlib.abc
import runpy
import sys

class RejectOptionalPackages(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] in {'scipy', 'pandas', 'plotly'}:
            raise AssertionError(f'unexpected runtime dependency: {fullname}')

sys.meta_path.insert(0, RejectOptionalPackages())
fixture = runpy.run_path('tests/test_tracking_analysis.py')
payload = fixture['_payload']()
payload['player_motion_status'] = 'unavailable_fixed_viewport_center'
result = fixture['analyze_continuous_tracking_v1'](payload)
assert result['metrics']['continuous_tracking.time_in_radius_ratio']['value'] == 1.0
assert result['metrics']['continuous_tracking.target_relative_error_px']['availability'] == 'available'
assert result['metrics']['continuous_tracking.coherence']['availability'] == 'unavailable'
periodic = fixture['_periodic_payload'](lag_ms=100, gain=0.8)
metrics = fixture['analyze_continuous_tracking_v1'](periodic)['metrics']
assert metrics['continuous_tracking.coherence']['value'] > 0.95
assert metrics['continuous_tracking.sparc']['availability'] == 'available'

from pathlib import Path
from kovaak_tracker.csv_parser import parse_stats_csv
stats = parse_stats_csv(next(Path('data').glob('1wall 6targets small*Stats.csv')))
assert len(stats.kills) == int(stats.summary['Kills'])
from kovaak_tracker.coach.report import build_report
summary = runpy.run_path('tests/coach/test_report.py')['_summary']()
report = build_report(summary, include_figures=False)
assert report.diagnosis and report.figures == {} and not report.notes
assert not {'pandas', 'scipy', 'plotly'}.intersection(sys.modules)
'''
    result = subprocess.run(
        [sys.executable, '-B', '-c', script],
        cwd=root,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stdout + result.stderr
