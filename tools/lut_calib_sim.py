"""
tools/lut_calib_sim.py - offline end-to-end test of modules/lut_calibrator.py.

Runs the REAL measurement routine against a simulated monitor + camera, so
the logic (exposure ladder, black handling, closed loop, refusals) can be
checked on the desktop with no Pi. The simulated loop has:
  - a different panel response per channel, plus panel black glow
  - crosstalk between channels (camera red also sees panel green)
  - dark current and glow that grow with exposure, plus a fixed offset
  - shot + read noise, sensor clipping at 1.0, shutter-time quantisation

Run from the repo root with the project venv:
    ./venv/bin/python tools/lut_calib_sim.py
"""
import os
import sys

import numpy as np

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "modules"))
import lut_builder as lb
import lut_calibrator as lc


class FakeLoop:
    def __init__(self, seed=3, white_gain=1.0, max_shutter_s=None,
                 fail_every=0):
        self.rng = np.random.default_rng(seed)
        self.panel_gamma = np.array([2.05, 2.15, 2.30])
        self.panel_floor = 0.002          # fraction of white leaking at code 0
        self.xtalk = np.array([[1.00, 0.04, 0.01],
                               [0.05, 1.00, 0.05],
                               [0.01, 0.06, 1.00]])
        self.rowsum = self.xtalk.sum(axis=1)
        self.k = np.array([0.94, 0.90, 0.86]) * white_gain   # raw per second at white
        self.offset = np.array([0.004, 0.0035, 0.0045])
        self.dark = np.array([2.0e-4, 3.0e-4, 2.5e-4])       # raw per second
        self.max_shutter_s = max_shutter_s
        self.fail_every = fail_every
        self.calls = 0

    def _light(self, send):
        c = np.asarray(send, dtype=float) / 255.0
        return self.panel_floor + (1 - self.panel_floor) * c ** self.panel_gamma

    def noiseless(self, send, t):
        t_eff = t if self.max_shutter_s is None else min(t, self.max_shutter_s)
        t_eff = round(t_eff * 1e6 / 20.0) * 20e-6          # line-time quantisation
        seen = (self.xtalk @ self._light(send)) / self.rowsum
        return self.offset + self.dark * t_eff + self.k * t_eff * seen, seen

    def capture(self, send, t):
        self.calls += 1
        if self.fail_every and self.calls % self.fail_every == 0:
            raise lc.CaptureFailed("simulated camera busy")
        raw, _ = self.noiseless(send, t)
        sig = np.maximum(raw - self.offset, 0)
        raw = raw + self.rng.normal(0, 1e-4 + 2.1e-4 * np.sqrt(sig))
        return np.clip(raw, 0.0, 1.0)


def run(name, loop, t_peak=1.0, **kw):
    print(f"\n=== {name} ===")
    lines = []
    res = lc.run_calibration(loop.capture, t_peak, lines.append, **kw)
    for ln in lines:
        if "deviation" in ln or "WARNING" in ln or "stalled" in ln or "Start" in ln:
            print("  " + ln)
    if not res['ok']:
        print(f"  REFUSED: {res['reason']} - {res['message']}")
        return res, loop
    print(f"  passes={res['passes']} best_pass={res['best_pass']} "
          f"converged={res['converged']} ({res['reason']}) captures={res['captures']}")
    print(f"  deviation history (L*): {[round(d, 3) for d in res['deviation_history']]}")
    print(f"  reciprocity max {res['reciprocity_max'] * 100:.2f}% | "
          f"drift {res['drift_max'] * 100:.2f}% | floor-limited steps {res['floor_limited_steps']} | "
          f"rungs used {res['rungs_used']}")
    return res, loop


def truth_checks(res, loop, t_peak=1.0):
    """Judge the result against the simulator's noiseless ground truth."""
    codes = np.array(res['codes'], dtype=float)
    size = res['pre'].shape[1]
    grid = np.linspace(0, 1, size)
    table = lc.codes_to_send(res['codes'], res['pre'])

    # 1. Noiseless loop WITH the final pre-LUT, judged like the routine judges.
    rd = np.array([loop.noiseless(table[int(c)], t_peak)[0] for c in codes])
    dev, wc, wch = lc.deviation_lstar(codes, rd, lb.TARGET_GAMMA)
    print(f"  TRUTH: loop with final pre-LUT deviates {dev:.3f} L* "
          f"(routine reported {res['final_deviation']:.3f})")

    # 2. Noiseless raw loop vs the post_open LUT (no pre-LUT).
    rd0 = np.array([loop.noiseless((int(c),) * 3, t_peak)[0] for c in codes])
    err = 0.0
    for ch in range(3):
        out = np.interp(rd0[:, ch], grid, res['post_open'][ch])
        err = max(err, np.max(np.abs(out - (codes / 255.0) ** lb.TARGET_GAMMA)))
    print(f"  TRUTH: post_open LUT max abs error on the wedge: {err:.5f} (linear, white=1)")

    # 3. Exposure independence: shoot code 40 at 4 s, put it back on the
    #    t_peak scale (as the NLE-side gain would) and run the same LUT.
    raw4, _ = loop.noiseless((40, 40, 40), 4.0)
    b4, _ = loop.noiseless((0, 0, 0), 4.0)
    b1, _ = loop.noiseless((0, 0, 0), 1.0)
    eq = b1 + (raw4 - b4) / 4.0
    want = (40 / 255.0) ** lb.TARGET_GAMMA
    got = [float(np.interp(eq[ch], grid, res['post_open'][ch])) for ch in range(3)]
    print(f"  TRUTH: code 40 shot at 4 s through post_open: "
          f"{[round(g, 5) for g in got]} (wanted {want:.5f})")


if __name__ == "__main__":
    loop = FakeLoop()
    res, loop = run("nominal", loop)
    if res['ok']:
        truth_checks(res, loop)

    run("camera caps exposures at 6 s (silently)", FakeLoop(max_shutter_s=6.0))
    run("white clips the sensor", FakeLoop(white_gain=1.25))
    res, loop = run("every 9th capture fails (retry path)", FakeLoop(fail_every=9))
    run("no long exposures allowed (max 1 s)", FakeLoop(), max_exposure_s=1.0)