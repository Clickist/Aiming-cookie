import numpy as np
import pytest
from scipy import signal

from kovaak_tracker.tracking_analysis import _coherence, _periodogram


@pytest.mark.parametrize(("length", "segment"), [(1, 1), (31, 7), (64, 16), (129, 31), (512, 64), (1001, 63)])
@pytest.mark.parametrize("seed", [0, 17, 392])
def test_spectra_match_scipy(length, segment, seed):
    rng = np.random.default_rng(seed)
    fs = rng.uniform(25, 240)
    t = np.arange(length) / fs
    x = rng.normal(size=length) + 2 * np.cos(2 * np.pi * 4 * t) + 13
    y = 0.3 * np.roll(x, 3) + rng.normal(size=length)
    with np.errstate(invalid="ignore", divide="ignore"):
        for actual, expected in (
            (_periodogram(x, fs=fs), signal.periodogram(x, fs=fs)),
            (_coherence(x, y, fs=fs, nperseg=segment), signal.coherence(x, y, fs=fs, nperseg=segment)),
        ):
            np.testing.assert_array_equal(actual[0], expected[0])
            np.testing.assert_allclose(actual[1], expected[1], rtol=0, atol=1e-10)

@pytest.mark.parametrize("frequency", [3.27, 7.321])
def test_coherence_of_time_shifted_sine(frequency):
    fs = 64
    x = np.sin(2 * np.pi * frequency * np.arange(512) / fs)
    y = np.roll(x, 3)
    _, actual = _coherence(x, y, fs=fs, nperseg=64)
    _, expected = signal.coherence(x, y, fs=fs, nperseg=64)
    np.testing.assert_allclose(actual, expected, rtol=0, atol=1e-10)


def test_coherence_of_bin_centered_tone_at_the_tracking_peak():
    fs = 64
    x = np.sin(2 * np.pi * 2 * np.arange(512) / fs)
    y = np.roll(x, 3)
    _, actual = _coherence(x, y, fs=fs, nperseg=64)
    _, expected = signal.coherence(x, y, fs=fs, nperseg=64)
    assert abs(actual[2] - expected[2]) < 1e-10


def test_coherence_formula_at_roundoff_only_bins(monkeypatch):
    """Compare every bin with SciPy's Welch estimator using the same FFT arithmetic."""
    from scipy import fft

    fs = 64
    t = np.arange(512) / fs
    x = np.sin(t * 2 * 2 * np.pi)
    y = np.roll(x, 3)
    _, actual = _coherence(x, y, fs=fs, nperseg=64)
    # Away from the tone, coherence divides roundoff-sized spectral estimates.
    monkeypatch.setattr(fft, "rfft", np.fft.rfft)
    _, expected = signal.coherence(x, y, fs=fs, nperseg=64)
    np.testing.assert_allclose(actual, expected, rtol=0, atol=1e-10)
