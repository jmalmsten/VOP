"""
VOP Module:     lut_builder.py
Description:    Pure-math builder for the loop-linearisation LUTs. Takes the
                step-wedge readings (what the camera saw for each 8-bit grey
                code the monitor was sent) and produces:

                  - a POST-capture LUT per channel: sensor value in the
                    TIFF -> corrected linear value (for .cube export and
                    previews)
                  - a PRE-display LUT per channel: 8-bit code you WANT to
                    show -> 8-bit code to actually send, so the loop itself
                    ends up following the target curve

                No hardware, no file reads, no engine state in here. That is
                on purpose: it can be tested on leDesktop with synthetic
                numbers (tools/lut_diag.py) long before the Pi measures
                anything.
"""
###########################################################################
#
#                                   VOP
#                       Copyright (C) 2025  jmalmsten
#
#     This program is free software: you can redistribute it and/or modify
#     it under the terms of the GNU Affero General Public License as
#     published by the Free Software Foundation, either version 3 of the
#     License, or (at your option) any later version.
#
#     This program is distributed in the hope that it will be useful, but
#     WITHOUT ANY WARRANTY; without even the implied warranty of
#     MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
#     Affero General Public License for more details.
#
#     You should have received a copy of the GNU Affero General Public
#     License along with this program.  If not, see
#     <http://www.gnu.org/licenses/>.
#
###########################################################################

import numpy as np

# The curve the LUTs aim for: linear = code ** TARGET_GAMMA.
# 2.4 matches how Resolve's CST treats "Rec.709 Gamma 2.4", so footage
# graded for a normal 2.4 display lands where the NLE expects it. It is a
# single constant on purpose: if 2.2 or sRGB turns out to suit the
# workflow better, this is the only line that changes.
TARGET_GAMMA = 2.4

# Tiny slope mixed into every measured curve so it is STRICTLY increasing.
# Inverting a curve needs that: a flat stretch (two grey steps that read
# the same because of sensor noise or black crush) would make the inverse
# ambiguous. 1e-6 is far below anything the 16-bit data can resolve.
_STRICT_EPS = 1e-6


def _monotone_cubic(x, y, xq):
    """
    Monotone cubic interpolation (Fritsch-Carlson), numpy only.

    Why not np.interp: linear interpolation between ~30 wedge points leaves
    visible kinks in the LUT, which turn into banding in smooth gradients.
    Why not a plain cubic spline: it overshoots and wiggles near the sharp
    toe of the curve, and a LUT that dips backwards is worse than a kink.
    Why not SciPy's PchipInterpolator: SciPy is not in requirements.txt and
    is a heavy install on the Pi. This does the same job in ~30 lines.

    x  : 1D strictly increasing sample positions
    y  : 1D values, non-decreasing
    xq : positions to evaluate at (any shape)
    """
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    xq = np.asarray(xq, dtype=np.float64)
    n = len(x)

    h = np.diff(x)              # segment widths
    d = np.diff(y) / h          # secant slope of each segment

    # Tangent at each point: average of the neighbouring secants, with the
    # end points just using their only neighbour.
    m = np.zeros(n)
    m[0] = d[0]
    m[-1] = d[-1]
    m[1:-1] = 0.5 * (d[:-1] + d[1:])

    # Fritsch-Carlson limiter: stop a tangent from being so steep that the
    # curve would overshoot and go non-monotone inside a segment.
    for k in range(n - 1):
        if d[k] == 0.0:
            m[k] = 0.0
            m[k + 1] = 0.0
        else:
            a = m[k] / d[k]
            b = m[k + 1] / d[k]
            s = a * a + b * b
            if s > 9.0:
                t = 3.0 / np.sqrt(s)
                m[k] = t * a * d[k]
                m[k + 1] = t * b * d[k]

    # Find which segment each query falls in, then evaluate the cubic
    # Hermite basis inside it.
    idx = np.clip(np.searchsorted(x, xq, side='right') - 1, 0, n - 2)
    t = (xq - x[idx]) / h[idx]
    t2 = t * t
    t3 = t2 * t
    h00 = 2 * t3 - 3 * t2 + 1
    h10 = t3 - 2 * t2 + t
    h01 = -2 * t3 + 3 * t2
    h11 = t3 - t2
    return (h00 * y[idx] + h10 * h[idx] * m[idx]
            + h01 * y[idx + 1] + h11 * h[idx] * m[idx + 1])


def build_luts(codes, readings, size=1024, target_gamma=TARGET_GAMMA):
    """
    Build the post-capture and pre-display LUTs from step-wedge readings.

    Args:
        codes    : 1D sequence of the 8-bit grey codes that were shown,
                   ascending. Must start at 0 (black) and end at 255
                   (white). They do not need to be evenly spaced - denser
                   in the shadows is better.
        readings : array (len(codes), 3). What the camera measured for each
                   code, per channel R, G, B, as sensor-scale values in
                   0..1 (raw 16-bit value / 65535). This is the same scale
                   the TIFFs on disk use, which is why the post LUT can be
                   applied to them directly.
        size     : number of points in each output LUT.
        target_gamma : exponent of the curve the loop should follow.

    Returns a dict:
        'post'      : array (3, size). Input axis = sensor value 0..1 (as in
                      the TIFF), output = corrected linear, white at 1.0.
        'pre'       : array (3, size). Input axis = wanted code / 255,
                      output = code / 255 to actually send to the monitor.
        'deviation' : per-channel max |measured loop - target| before any
                      correction, on the normalised 0..1 scale. A single
                      "how far off was the raw loop" number for the GUI.
        'black', 'white' : per-channel sensor values at code 0 / code 255.
                      These anchor the LUT and belong in calibration.json.
    """
    codes = np.asarray(codes, dtype=np.float64)
    readings = np.asarray(readings, dtype=np.float64)

    # Fail loudly on bad input: a silently wrong LUT is much harder to
    # notice later than an exception during calibration.
    if readings.ndim != 2 or readings.shape[1] != 3 \
            or readings.shape[0] != codes.shape[0]:
        raise ValueError("readings must have shape (len(codes), 3)")
    if codes.shape[0] < 4:
        raise ValueError("need at least 4 wedge steps to build a curve")
    if codes[0] != 0 or codes[-1] != 255 or np.any(np.diff(codes) <= 0):
        raise ValueError("codes must be ascending, from 0 to 255")

    x = codes / 255.0                       # code axis, 0..1
    grid = np.linspace(0.0, 1.0, size)      # shared axis for every output

    post = np.zeros((3, size))
    pre = np.zeros((3, size))
    deviation, black, white = [], [], []

    for ch in range(3):
        r = readings[:, ch]
        b = float(r[0])
        w = float(r[-1])
        span = w - b
        if span <= 1e-4:
            raise ValueError(f"channel {ch}: no usable signal between "
                             f"black and white readings")

        # Normalise to 0..1 (black -> 0, white -> 1), clip noise outside
        # that, and force the curve to never go backwards. Noise in the
        # darkest steps is the usual reason it would.
        yn = np.clip((r - b) / span, 0.0, 1.0)
        yn = np.maximum.accumulate(yn)
        yn = yn * (1.0 - _STRICT_EPS) + x * _STRICT_EPS   # strictly rising

        # How far the raw loop sits from the target, for the readout.
        loop_curve = _monotone_cubic(x, yn, grid)
        deviation.append(float(np.max(np.abs(loop_curve
                                             - grid ** target_gamma))))

        # POST-capture LUT. For each sensor value: undo the loop (find the
        # code that produced it), then decode that code with the target
        # curve. The input axis is the raw TIFF scale, so black/white
        # normalisation is baked in and the LUT works on the files as-is.
        y_for_grid = np.clip((grid - b) / span, 0.0, 1.0)
        code_of_y = np.clip(_monotone_cubic(yn, x, y_for_grid), 0.0, 1.0)
        post[ch] = code_of_y ** target_gamma

        # PRE-display LUT. For each code we WANT to show: work out the
        # light the target curve says it should produce, then find the
        # code the monitor needs to be sent to really produce that light.
        wanted_light = grid ** target_gamma
        pre[ch] = np.clip(_monotone_cubic(yn, x, wanted_light), 0.0, 1.0)

        black.append(b)
        white.append(w)

    return {'post': post, 'pre': pre, 'deviation': deviation,
            'black': black, 'white': white}


def cube_1d_text(lut, title="VOP loop linearisation"):
    """
    A (3, size) LUT as the text of an Adobe/Resolve .cube 1D LUT.

    The .cube 1D format is plain text: a small header, then one line of
    "R G B" per entry, input running from DOMAIN_MIN to DOMAIN_MAX.

    Returned as a string (rather than written straight to a file) so the web
    route can hand it to the browser as a download without a temp file.
    """
    lut     = np.asarray(lut, dtype=np.float64)
    size    = lut.shape[1]
    lines   = [f'TITLE "{title}"',
               f"LUT_1D_SIZE {size}",
               "DOMAIN_MIN 0.0 0.0 0.0",
               "DOMAIN_MAX 1.0 1.0 1.0"]
    for i in range(size):
        lines.append(f"{lut[0, i]:.6f} {lut[1, i]:.6f} {lut[2, i]:.6f}")
    return "\n".join(lines) + "\n"


def write_cube_1d(path, lut, title="VOP loop linearisation"):
    """Write a (3, size) LUT to a .cube file. See cube_1d_text."""
    with open(path, "w") as f:
        f.write(cube_1d_text(lut, title))