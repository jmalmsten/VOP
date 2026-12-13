"""
VOP Module:     lut_calibrator.py
Description:    Measurement orchestration for the loop-linearisation LUTs.

                Drives a grey step wedge through the projection-monitor ->
                camera loop, converts every reading onto one common 
                "t_peak white = 1.0" scale, and hands the result to
                lut_builder.build_luts(). Repeats with the pre-display
                correction applied until the loop follows the target curve
                (or stops improving).

                The camera and monitor are NOT touched in here. Everything
                hardware-shaped arrives as one callback:

                    capture(send_rgb, exposure_s) -> (r, g, b) patch means

                where send_rgb is the 8-bit code per channel to put on the
                screen and the return value is the camera's centre-patch mean
                per channel on the raw 0..1 sensor scale. The engine supplies
                a real one: tools/lut_calib_sim.py supplies a simulated loop.
                That split is what lets the whole routine be tested on the desktop.

                === How shadows get accurate readings ===
                A fixed exposure leaves the dark steps near the noise floor.
                So each step gets its own exposure, picked from a ladder of
                powers of two around t_peak:

                    exposure = t_peak * 2 ** rung      (rung 0 = t_peak)
                
                A sensor integrates light linearly in time (reciprocity), so
                a reading taken at rung r is put back on the t_peak scale by
                removing that exposure's black level and dividing by 2** r:

                    equivalent = black_at_t_peak
                               + (raw - black_at_rung) / 2 ** r

                Powers of two keep the ratio exact and mean only a handful of
                distinct exposures need a black measurement.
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

import math
import time


import numpy as np


import lut_builder as lb


# The grey codes shown, ascending, 0 and 255 included. Denser in the shadows
# where the loop bends the most. Code 0 is never captured as a wedge step -
# it is the black measurement, taken once per exposure rung used.
WEDGE_CODES = (0, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 80,
               96, 112, 128, 144, 160, 176, 192, 208, 224, 240, 248, 255)

# Entries per LUT. Interpolated from the ~24 measured points, so raising it
# costs nothing in measurement time.
LUT_SIZE = 1024

# The exposure window each step aims for, as a fraction of sensor full scale,
# judged on the brightest channel. Low enough to stay clear of clipping, high
# enough that the reading sits well above the noise. The window is wider than
# a factor of two on purpose: a reading just under WIN_LOW doubles to under
# WIN_HIGH, and one just over WIN_HIGH halves to over WIN_LOW, so the
# retake logic can never ping-pong between two rungs.
WIN_LOW  = 0.30
WIN_MID  = 0.55
WIN_HIGH = 0.85

# A white reading above this means the sensor clipped at the white anchor,
# which would pin the whole LUT to the wrong white. The routine refuses to
# build from that.
WHITE_CLIP = 0.985

# Per step: how many times the exposure may be re-picked before the reading
# is accepted as it is.
MAX_RETAKES = 4

# A Capture that fails (camera busy, missing file) is retried this many times
# before the whole routine gives up.
CAPTURE_RETRIES = 2

# Reciprocity cross-check. Whenever a step is re-shot at another exposure the
# two readings must agree once scaled. Comparisons are skipped when either
# reading is clipped or the signal is too small to be meaningful.
RECIP_MIN_SIGNAL        = 0.01
RECIP_CLIP              = 0.97
RECIP_MIN_RAW_SIGNAL    = 0.03


class CaptureFailed(Exception):
    """Raised by a capture callback when one capture did not produce a reading."""

def lstar(y):
    """
    CIE lightness of a linear light value (white = 1.0).

    Used only to judge errors, a plain linear difference is dominated by the
    highlights, where the numbers are big, and hides a shadow that is off by
    half its own brightness. L* is roughly "how different does this look",
    so one threshold fits the whole tonal range.
    """
    y = np.clip(np.asarray(y, dtype=np.float64), 0.0, None)
    return np.where(y > 0.008856, 116.0 * np.cbrt(y) - 16.0, 903.3 * y)


def deviation_lstar(codes, readings, target_gamma):
    """
    How far a measured loop sits from the target curve, in L* units.

    codes       : the wanted grey codes, ascending, 0..255
    readings    : array (len(codes), 3) of equivalent readings (see module doc)

    black and white come from the readings themselves (first and last row),
    so this judges the SHAPE of the loop, not its absolute brightness.

    Returns (max deviation, code of the worst step, channel index of it).
    """
    codes   = np.asarray(codes,    dtype=np.float64)
    r       = np.asarray(readings, dtype=np.float64)  
    span    = np.maximum(r[-1] - r[0], 1e-9)
    y       = np.clip((r - r[0]) / span, 0.0, None)
    target  = (codes / 255.0) ** target_gamma
    err     = np.abs(lstar(y) - lstar(target)[:, None])
    i, ch   = np.unravel_index(int(np.argmax(err)), err.shape)
    return float(err[i, ch]), int(codes[i]), int(ch)


def compose_pre(prev, corr):
    """
    Chain two pre-display LUTs: the result sends prev( corr(w) ).

    Why: each verification pass measures the loop WITH the current pre-LUT
    already applied, so the LUT the builder derives from it is only the
    leftover correction. Applying that on top of the existing one is
    composition, not replacement.

    prev, corr : arrays (3, size), inputs and outputs both 0..1.
    """

    grid = np.linspace(0.0, 1.0, prev.shape[1])
    out  = np.empty_like(prev)
    for ch in range(3):
        out[ch] = np.interp(corr[ch], grid, prev[ch])
    return out


def codes_to_send(codes, pre):
    """
    For each wanted grey code, the 8-bit (r, g, b) triple to actually put on 
    the screen through the pre-display LUT.

    Rounded to integers here, exactly as the framebuffer will round them, so
    what is measured includes the 8-bit quantisation. Pretending the panel
    could take fractional codes would make the verification dishonest.
    """

    grid  = np.linspace(0.0, 1.0, pre.shape[1])
    table = {}
    for c in codes:
        table[c] = tuple(
            int(min(255, max(0, round(255.0 * float(np.interp(c /255.0, grid, pre[ch]))))))
            for ch in range(3)
        )
    return table


class _Measurer:
    """Wraps the capture callback: retries, counting, exposure ladder."""

    def __init__(self, capture, t_peak, rung_max, log):
        self.capture            = capture
        self.t_peak             = t_peak
        self.rung_max           = rung_max
        self.log                = log
        self.captures           = 0
        self.capture_seconds    = 0.0 # wall time, only used for the ETA.

    def exposure(self, rung):
        return self.t_peak * (2.0 ** rung)
    
    def grab(self, send, rung):
        """One capture at a rung, retried on failure. Returns a (3,) array."""
        for attempt in range(1, CAPTURE_RETRIES + 2):
            t0 = time.monotonic()
            try:
                raw = np.asarray(self.capture(send, self.exposure(rung)),
                                 dtype=np.float64)
            except CaptureFailed as e:
                self.log(f"LUT | capture failed ({e}), attempt {attempt}")
                continue
            if raw.shape != (3,):
                raise ValueError("capture callback must return 3 channel values")
            self.captures += 1
            self.capture_seconds += time.monotonic() - t0
            return raw
        raise CaptureFailed("capture kept failing")

    def measure_step(self, send, rung):
        """
        Shoot one grey step, re-picking the exposure until the brightest
        channel lands in the window. Linearity makes this a calculation, not
        a search: the reading is simply scaled by the exposure ratio.

        Returns every attempt as [(rung, raw), ...]; the last one is the 
        reading to use. The earlier ones are kept because they are free
        reciprocity cross-checks.
        """

        attempts = []
        for _ in range(MAX_RETAKES + 1):
            raw = self.grab(send, rung)
            attempts.append((rung, raw))
            m   = float(raw.max())
            if WIN_LOW <= m <= WIN_HIGH:
                break
            # How many doublings would put the brightest channel at WIN_MID.
            # max(m, 1e-4) keeps a pitch-black reading from becoming log(0).
            shift       = round(math.log2(WIN_MID / max(m, 1e-4)))
            new_rung    = int(min(max(rung + shift, 0), self.rung_max))
            if new_rung == rung:
                break   # already at a ladder limit; accept what we have
            rung = new_rung
        return attempts


def _run_pass(m, codes, send_table, label, progress):
    """
    One full sweep of the wedgge, brightest step first.

    Going down from white means the exposure only ever needs to grow, so each
    step starts from the previous step's rung and usually needs no retake.

    Returns a dict with the equivalent readings (len(codes), 3) and the
    diagnostics. Or {'abort': reason} when the result cannot be trusted.
    """

    steps   = [c for c in sorted(codes, reverse=True) if c != 0]
    n       = len(steps)
    results = {}
    rung    = 0

    def _eta(remaining_captures):
        per = m.capture_seconds / max(m.captures, 1)
        return int(per * remaining_captures)

    for k, c in enumerate(steps): 
        if progress:
            progress(f"{label} code{c} ", k, n + 1, _eta(n - k + 5))
        attempts    = m.measure_step(send_table[c], rung)
        results[c]  = attempts
        rung        = attempts[-1][0]
        r_used, raw = attempts[-1]
        m.log(f"LUT | {label} code {c:3d} send={send_table[c]} "
              f"rung {r_used} ({m.exposure(r_used):.3f}s) "
              f"max={raw.max():.3f}"
              f"{' retakes=' + str(len(attempts) - 1) if len(attempts) > 1 else ''}")
    
    # A black reading for every exposure the wedge used. Black grows with
    # exposure (dark current, panel glow) so it has to be measured at each.
    rungs   = sorted({r for att in results.values() for r, _ in att} | {0})
    blacks  = {}
    for i, r in enumerate(rungs):
        if progress:
            progress(f"{label} black @ {m.exposure(r):.2f}s", n, n + 1, _eta(len(rungs) - i + 1))
        blacks[r] = m.grab((0, 0, 0), r)
    b0 = blacks[0]

    def to_equivalent(raw, r):
        return b0 + (raw - blacks[r]) / (2.0 ** r)
    
    readings = np.zeros((len(codes), 3))
    for i, c in enumerate(codes):
        if c == 0:
            readings[i] = b0
        else:
            r, raw      = results[c][-1]
            readings[i] = to_equivalent(raw, r)
    
    # Reciprocity cross-check from steps that were re-shot at a another exposure.
    recip = []
    for c, att in results.items():
        if len(att) < 2:
            continue
        (ra, rawa), (rb, rawb) = att[0], att[-1]
        if rawa.max() > RECIP_CLIP or rawb.max() > RECIP_CLIP:
            continue
        if (rawa - blacks[ra]).max() < RECIP_MIN_RAW_SIGNAL:
            continue
        sa = to_equivalent(rawa, ra) - b0
        sb = to_equivalent(rawb, rb) - b0
        ch = int(np.argmax(sb))
        if sb[ch] < RECIP_MIN_SIGNAL:
            continue
        recip.append(abs(sa[ch] - sb[ch]) /sb[ch])
    
    # White again at the end: a monitor still warming up, or a drifting
    # sensor, shows up as the white having moved during the pass.
    white_rung, white_raw = results[255][-1]
    if progress:
        progress(f"{label} drift check", n, n +1, _eta(1))
    white2 = m.grab(send_table[255], white_rung)
    s1 = to_equivalent(white_raw, white_rung) - b0
    s2 = to_equivalent(white2, white_rung) - b0
    ok = s1 > RECIP_MIN_SIGNAL
    drift = float (np.max(np.abs(s2[ok] /s1[ok] - 1.0))) if ok.any() else 0.0


    # Refuse results that would anchor the LUT wrongly.
    white_eq = readings[-1]
    if white_rung == 0 and white_raw.max() > WHITE_CLIP:
        return {'abort': 'white_clipped',
                'message': f"white reads {white_raw.max():.3f} at t_peak (sensor clipping). "
                        f"Re-run AWB and ACB, or lower the ACB target then try again."}
    if np.any(white_eq - b0 < 0.05):
        return {'abort': 'no_signal',
                'message': "white and black read almost the same on at least one channel. "
                        "Check the lens cap, the monitor and the focus."}
    
    floor_limited = sum(
        1 for att in results.values()
        if att[-1][0] == m.rung_max and att[-1][1].max() < WIN_LOW
    )
    return {
        'readings':         readings,
        'rungs':            {c: results[c][-1][0] for c in results},
        'blacks':           {r: blacks[r] for r in rungs},
        'recip_max':        float(max(recip)) if recip else 0.0,
        'recip_pairs':      len(recip),
        'drift':            drift,
        'floor_limited':    floor_limited,
    }


def run_calibration(capture, t_peak, log, progress=None, max_passes=4,
                    target_dl=1.0, max_exposure_s=30.0,
                    target_gamma=lb.TARGET_GAMMA, codes=WEDGE_CODES):
    """
    Measure the loop and build the LUTs.

    Pass 1 sends the wedge untouched: the raw loop. From it the builder makes
    the first pre-display LUT and the post-capture LUT. Every later pass sends
    the wedge THROUGH the current pre-LUT and measures how close the loop now 
    is to the target; if it is not close enough the leftover is folded into
    the pre-LUT and the next pass checks again.

    Stops on: deviation <= target_dl (converged), improvement stalling (the
    8-bit output cannot do better), or max_passes. Whatever happens, the
    returned pre-LUT is the best one that was actually MEASURED, never an
    untested refinement.

    capture             : callback, see the module doc
    t_peak              : seconds, from ACB
    log                 : callable taking one string
    progress            : optional callable(msg, current, total, eta_seconds)
    max_exposure_s      : longest exposure the ladder may use; sets how deep the
                          shadows can be pushed (and how long a pass takes)
    
    Returns a dict. 'ok' is False with 'reason' and 'message' when the run
    was refused; otherwise it carries the LUTs ('pre', 'post_open', 
    'post_closed', each (3, LUT_SIZE)) and diagnostics.
    """
    codes = tuple(codes)
    if t_peak <= 0:
        return {'ok': False, 'reason': 'no_t_peak',
                'message': "no valid t_peak - run ACB first"}
    
    rung_max = 0
    if max_exposure_s > t_peak:
        rung_max = int(math.floor(math.log2(max_exposure_s /t_peak)))
    m = _Measurer(capture, t_peak, rung_max, log)

    log(f"LUT | Start | t_peak={t_peak:.4f}s ladder 0..{rung_max} "
        f"(longest {m.exposure(rung_max):.2f}s) "
        f"target={target_dl:.2f} L* max_passes={max_passes} gamma={target_gamma}")
    
    grid        = np.linspace(0.0, 1.0, LUT_SIZE)
    pre         = np.tile(grid, (3, 1))  # start from "send exactly what is wanted"
    history     = []
    best        = None
    post_open   = None
    converged   = False
    reason      = "max_passes"
    # Worst values seen over ALL passes: a drift or a reciprocity failure in
    # an early pass is still a reason to distrust the shadow end.
    worst = {'recip': 0.0, 'drift': 0.0, 'floor_limited': 0}

    for pass_no in range(1, max_passes + 1):
        label   = f"p{pass_no}/{max_passes}"
        table   = codes_to_send(codes, pre)
        res     = _run_pass(m, codes, table, label, progress)
        if 'abort' in res:
            return {'ok': False, 'reason': res['abort'], 'message': res['message']}
        worst['recip']          = max(worst['recip'], res['recip_max'])
        worst['drift']          = max(worst['drift'], res['drift'])
        worst['floor_limited']  = res['floor_limited']
        worst['rungs']          = res['rungs']

        dev, worst_code, worst_ch = deviation_lstar(codes, res['readings'], target_gamma)
        history.append(dev)
        built = lb.build_luts(codes, res['readings'], LUT_SIZE, target_gamma)
        log(f"LUT | {label} deviation {dev:.3f} L* (worst: code {worst_code} "
            f"ch {'RGB'[worst_ch]}) | reciprocity {res['recip_max'] * 100:.2f}% "
            f"({res['recip_pairs']} pairs) | drift {res['drift'] * 100:.2f}%")
        if pass_no == 1 and float(res['readings'][-1].max()) < 0.80:
            # Not fatal: the LUT is still built correctly, it just describes
            # a loop whose white sits low on the sensor at t_peak. But it
            # almost always means the monitor settings changed since ACB.
            log(f"LUT | WARNING: white reads only {float(res['readings'][-1].max()):.2f} "
                f"at t_peak - t_peak looks stale. Re-run ACB for a LUT "
                f"that matches how jobs are exposed")
        if res['drift'] > 0.03:
            log("LUT | WARNING: white drifted more than 3% during this pass - "
                "let the monitor warm up and run again")
        if res['recip_max'] > 0.03:
            log("LUT | WARNING: readings at different exposures disagree by more than 3% - "
                "the shadow end of the LUT is not trustworthy (exposure limit or sensor?)")
        
        if pass_no == 1:
            # The open-loop result. this is the LUT for the loop as it is today,
            # with no pre-display correction in the engine.
            post_open = built['post']
        if best is None or dev < best['dev']:
            best = {'dev': dev, 'pre': pre.copy(), 'post_closed': built['post'],
                    'pass': pass_no, 'readings': res['readings'],
                    'worst_code': worst_code, 'worst_ch': worst_ch}
        
        if pass_no >= 2 and dev <= target_dl:
            converged, reason = True, "target_reached"
            break
        if pass_no>= 3 and dev > 0.9 * history[-2]:
            reason = "stalled"
            log("LUT | improvement stalled - the 8-bit output has reached its limit")
            break
        if pass_no < max_passes:
            pre = compose_pre(pre, built['pre'])
    
    return _result(m, history, best, post_open, worst, converged, reason,
                   rung_max, target_gamma, codes)

def _result(m, history, best, post_open, worst, converged, reason,
            rung_max, target_gamma, codes):
    r = best['readings']
    return {
        'ok':                       True,
        'converged':                converged,
        'reason':                   reason,  
        'passes':                   len(history),
        'best_pass':                best['pass'],
        'deviation_history':        history,
        'raw_deviation':            history[0],
        'final_deviation':          best['dev'],
        'worst_code':               best['worst_code'],
        'worst_channel':            'RGB'[best['worst_ch']],
        'pre':                      best['pre'],
        'post_open':                post_open,
        'post_closed':              best['post_closed'],
        'black':                    [float(v) for v in r[0]],
        'white':                    [float(v) for v in r[-1]],
        'reciprocity_max':          worst['recip'],
        'drift_max':                worst['drift'],
        'floor_limited_steps':      worst['floor_limited'],
        'captures':                 m.captures,
        'rung_max':                 rung_max,
        'rungs_used':               sorted(set(worst['rungs'].values())),
        'target_gamma':             target_gamma,
        'codes':                    list(codes),
        'readings_best':            r.tolist(),
    }