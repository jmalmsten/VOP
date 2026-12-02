"""
VOP Module:     display_modes.py
Description:    Projection monitor mode list (EDID, as probed by the kernel's
                KMS driver) plus the user's saved resolution choice.
"""
#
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
#     Source code for this application can be found at
#     https://github.com/jmalmsten/VOP
#
###########################################################################

import os
import re
import glob
import json

# Same base-dir derivation engine.py uses: this file lives in <repo>/modules/,
# so two dirname() calls land on the repo root. The saved choice sits next to
# current_job.json. It is deliberately not part of the job: the resolution is
# a property of the machine and its screen, not of whichever job is loaded.
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DISPLAY_MODE_FILE = os.path.join(BASE_DIR, "display_mode.json")

# Where the kernel exposes each display connector. On the Pi 4 the HDMI-0
# port is "HDMI-A-1" (card number varies with kernel, hence the glob).
DRM_CONNECTOR_GLOB = "/sys/class/drm/card*-HDMI-A-*"

# Mode names look like "1920x1080" or, for interlaced modes, "1920x1080i"
_MODE_RE = re.compile(r'^(\d+)x(\d+)(i?)$')


def size_of(name):
    """'1920x1080i' -> (1920, 1080). Returns None if the name is not a mode name."""
    m = _MODE_RE.match(str(name).strip().lower())
    return (int(m.group(1)), int(m.group(2))) if m else None


def parse_modes_text(text):    
    """
    Turns the contents of a connector's sysfs 'modes' file into a list of
    {'name', 'w', 'h', 'interlaced', 'native'} dicts.

    The file has one mode per line and repeats a resolution once per refresh
    rate the panel offers (1920x1080 might show up four times for 60/50/30/24
    Hz). pygame's set_mode() has no refresh-rate argument, so those repeats
    would all do the same thing; we keep the FIRST of each name only. The
    kernel sorts the list preferred-mode-first and then by descending
    resolution and refresh, so "first" is the best refresh for that size.

    Pure function (text in, list out) so it can be tested without a Pi.
    """
    modes, seen = [], set()
    for line in text.splitlines():
        name = line.strip().lower()
        m = _MODE_RE.match(name)
        if not m or name in seen:
            continue                # blank/garbage line, or a refresh-rate repeat
        seen.add(name)
        modes.append({
            'name': name,
            'w': int(m.group(1)),
            'h': int(m.group(2)),
            'interlaced': m.group(3) == 'i',
            'native': False,
        })
    
    # Native = the panel's preferred mode, which the kernel lists first. If
    # that were ever interlaced (it essentially never is) take the first
    # progressive one instead.
    native = next((x for x in modes if not x['interlaced']), modes[0] if modes else None)
    if native:
        native['native'] = True
    return modes

def list_connected_modes():
    """
    Reads the mode list of the first CONNECTED HDMI connector from sysfs.
    Needs no DRM master, so both the engine and the Flask server can call it
    at any time. Returns [] if nothing is connected or sysfs can't be read;
    callers treat an empty list as "fall back to the old behaviour".
    """
    # sorted() puts HDMI-A-1 (the Pi's HDMI-0) before HDMI-A-2.
    for conn in sorted(glob.glob(DRM_CONNECTOR_GLOB)):
        try:
            with open(os.path.join(conn, "status")) as f:
                if f.read().strip() != "connected":
                    continue
            with open(os.path.join(conn, "modes")) as f:
                modes = parse_modes_text(f.read())
        except OSError:
            continue
        if modes:
            return modes
    return []


def native_mode(modes):
    """The entry flagged native, or None for an empty list."""
    return next((m for m in modes if m['native']), None)


# ---------------------------------------------------------------------
# THE CONFIG FILE (display_mode.json)
# One small JSON file holds every machine-level display choice:
#     {"mode": "1280x720", "ssc": true, "ssc_source": "auto",
#      "ssc_x": 4.0, "ssc_y": 3.0}
# Reading goes through a tiny mtime cache because the engine's idle loop asks
# for the stretch factor every frame; a stat() per frame is free, re-parsing
# JSON 60 times a second is not.
# ---------------------------------------------------------------------
_cfg_cache = {'mtime': None, 'data': {}}


def _read_cfg():
    """The whole config dict ({} if the file is missing or unreadable."""
    try:
        mtime = os.stat(DISPLAY_MODE_FILE).st_mtime_ns
    except OSError:
        _cfg_cache.update(mtime=None, data={})
        return
    if mtime != _cfg_cache['mtime']:
        try:
            with open(DISPLAY_MODE_FILE, "r") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                data = {}
        except (OSError, ValueError):
            data = {}
        _cfg_cache.update(mtime=mtime, data=data)
    return dict(_cfg_cache['data'])


def _write_cfg(cfg):
    """Writes the whole dict, or removes the file when nothing is left in it."""
    if not cfg:
        try:
            os.remove(DISPLAY_MODE_FILE)
        except FileNotFoundError:
            pass
        return
    # Write-then-rename so the engine can never read a half-written file.
    tmp = DISPLAY_MODE_FIL_E + ".tmp"
    with open(tmp, "w") as f:
        json.dump(cfg, f)
    os.replace(tmp, DISPLAY_MODE_FILE)


def load_saved_name():
    """The saved mode name (e.g. '1280x720'), or None if nothing is saved/readable."""
    return str(_read_cfg().get('mode', '')).strip().lower() or None


def save_name(name):
    cfg = _read_cfg()
    cfg['mode'] = str(name).strip().lower()     # keep the SSC keys untouched
    _write_cfg(cfg)


def clear_saved():
    """Forget the saved MODE, so the next boot oges back to native.
    The SSC settings are about the screen, not the mode, so they stay."""
    cfg = _read_cfg()
    cfg.pop('mode', None)
    _write_cfg(cfg)


# ---------------------------------------------------------------------
# SCREEN STRETCH CORRECTION (SSC)
# When a panel is driven at a non-native mode (640x480 on a 3:2 panel) it
# usually scales the picture to fill the screen, so the pixels stop being
# square. The screen shape is what the camera actually sees, so SSC tells every
# aspect calculation to use the SCREEN aspect instead of the mode's aspect.
#   factor = screen_aspect / mode_aspect     (1.0 = no stretch)
# ---------------------------------------------------------------------
def load_ssc():
    """SSC settings with defaults filled in:
    {'enabled': bool, 'source': 'auto'|'custom', 'x': float, 'y': float}"""
    cfg = _read_cfg()
    def _pos(v, default):
        try:
            v = float(v)
            return v if v > 0 else default
        except (TypeError, ValueError):
            return default
    source = cfg.get('ssc_source', 'auto')
    return {
        'enabled': bool(cfg.get('ssc', 'auto', False)),
        'source': source if source in ('auto', 'custom') else 'auto',
        'x': _pos(cfg.get('ssc_x'), 4.0),
        'y': _pos(cfg.get('ssc_y'), 3.0),
    }


def save_ssc(enabled, source, x, y):
    """Stores the SSC settings next to the saved mode. Raises ValueError on a custom ratio that is not a positive number, so junk never reaches the disk."""
    if source not in ('auto', 'custom'):
        raise ValueError("source must be 'auto' or 'custom'")
    x, y = float(x), float(y)
    if not (x > 0 and y > 0) or x != x or y != y or x > 1e6 or y > 1e6:
        raise ValueError("custom aspect needs two positive numbers")
    cfg = _read_cfg()
    cfg.update(ssc=bool(enabled), ssc_source= source, ssc_x=x, ssc_y=y)
    _write_cfg(cfg)

def screen_size(mode_w, mode_h, native_wh):
    """
    The shape of the visible screen as a (w, h) pair, in the units of the mode.
    Height stays equal to the mode height; width is adjusted so w/h equals the
    screen aspect. With SSC off this returns (mode_w, mode_h) unchanged, which
    is why every caller can use it unconditionally.

    native_wh is the EDID-native (w, h) used by the 'auto' source; if it is
    None (no mode list) auto falls back to "no correction".
    """
    ssc= load_ssc()
    if not ssc['enabled']:
        return int(mode_w), int(mode_h)
    if ssc ['source'] == 'custom':
        screen_ar = ssc['x'] / ssc['y']
    elif native_wh and native_wh[1] > 0:
        screen_ar = native_wh[0] /float(native_wh[1])
    else:
        return int(mode_w), int(mode_h)
    return max(1, int(round(mode_h * screen_ar))), int(mode_h)

def stretch_factor(mode_w, mode_h, native_wh):
    """screen_aspect / mode_aspect (1.0 when SSC is off or already native)."""
    sw, sh = screen_size(mode_w, mode_h, native_wh)
    return (sw /float(sh)) / (mode_w / float(mode_))

def choose_boot_mode(modes):
    """Picks the mode the engine should open at boot. Returns (w, h, reason).
    The user's saved choice wins if this panel still offers it (a swapped
    monitor may not); otherwise native.
    """
    nat = native_mode(modes)
    saved = load_saved_name()
    if saved:
        for m in modes:
            if m['name'] == saved:
                return m['w'], m['h'], f"saved choice '{saved}'"
        return nat['w'], nat['h'], f"saved '{saved}' is not offered by this panel - using native"
    return nat['w'], nat['h'], "native (nothing saved)"