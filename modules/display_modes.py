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
    rate the pannel offers (1920x1080 might show up four times for 60/50/30/24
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


def load_saved_name():
    """The saved mode name (e.g. '1280x720'), or None if nothing is saved/readable."""
    try:
        with open(DISPLAY_MODE_FILE, "r") as f:
            return str(json.load(f).get('mode', '')).strip().lower() or None
    except (OSError, ValueError, AttributeError):
        return None


def save_name(name):
    with open(DISPLAY_MODE_FILE, "w") as f:
        json.dump({'mode': str(name).strip().lower()}, f)


def clear_saved():
    """Forget the saved choice, so the next boot goes back to native."""
    try:
        os.remove(DISPLAY_MODE_FILE)
    except FileNotFoundError:
        pass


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