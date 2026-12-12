"""
tools/lut_diag.py - offline check of modules/lut_builder.py.

Fakes a loop with a known gamma/black/white per channel, runs the builder,
then checks that both LUTs really bend the fake loop onto the target curve.
Run from the repo root with the project venv:
    ./venv/bin/python tools/lut_diag.py
"""
import os
import sys

import numpy as np

# modules/ files import each other with bare names, so put that folder on
# the path the same way the engine does.
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "modules"))
import lut_builder as lb

# Wedge codes: denser in the shadows, where the loop curves the most.
codes = np.array([0, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 80, 96, 112, 128,
                  144, 160, 176, 192, 208, 224, 240, 248, 255], dtype=float)
x = codes / 255.0

# The fake loop: per-channel gamma, black level and white level. Different
# per channel on purpose, so a mixed-up channel index would show as error.
gam = np.array([1.80, 1.85, 1.95])
blk = np.array([0.004, 0.003, 0.005])
wht = np.array([0.95, 0.93, 0.90])
clean = blk + (wht - blk) * (x[:, None] ** gam)

# Add sensor-ish noise for the build, but keep 'clean' to judge against.
rng = np.random.default_rng(1)
noisy = clean + rng.normal(0.0, 0.0005, clean.shape)

res = lb.build_luts(codes, noisy)
size = res['post'].shape[1]
grid = np.linspace(0.0, 1.0, size)
target = lb.TARGET_GAMMA

print("raw loop deviation from target (per channel):",
      [f"{d:.4f}" for d in res['deviation']])

for ch, name in enumerate("RGB"):
    span = wht[ch] - blk[ch]

    # POST check: feed the clean readings through the post LUT. Every one
    # should come out as (code/255) ** target.
    out = np.interp(clean[:, ch], grid, res['post'][ch])
    err_post = np.max(np.abs(out - x ** target))

    # PRE check: send the corrected codes through the fake loop. The
    # normalised light should match (wanted code/255) ** target.
    sent = np.interp(x, grid, res['pre'][ch])
    light = (blk[ch] + span * (sent ** gam[ch]) - blk[ch]) / span
    err_pre = np.max(np.abs(light - x ** target))

    print(f"{name}: post max error {err_post:.5f} | pre max error {err_pre:.5f}")

out_path = os.path.join(REPO, "lut_diag_test.cube")
lb.write_cube_1d(out_path, res['post'])
print("wrote", out_path)