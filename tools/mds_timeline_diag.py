#!/usr/bin/env python3
"""
Check the MDS sub-key code in the interpolator without the engine or GPU.
Run from the repo root:  ./venv/bin/python tools/mds_timeline_diag.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from modules.interpolator import Timeline


def show(title, tl, frame):
    print(f"\n{title}  (frame {frame}, static={tl.mds_is_static(frame)})")
    for u in (0.0, 0.25, 0.5, 0.75, 1.0):
        st = tl.get_mds_state(float(frame), u)
        x, y = st['lp'][0], st['lp'][1]
        r, g, b = st['pg']
        print(f"  u={u:<5} pos=({x:6.3f},{y:6.3f})  pg=({r:.2f},{g:.2f},{b:.2f})")


# 1. What today's GUI sends: one Start and one Stop row.
old = {'smear_mode': 'MDS', 'mds_f1': '1',
       'mds_start_p1': '0,0,0', 'mds_stop_p1': '1,0,0',
       'mds_start_c1_hex': '#ff0000', 'mds_stop_c1_hex': '#0000ff'}
show("Old Start/Stop keys", Timeline(old), 1)

# 2. Three sub-keys on frame 1, two on frame 11.
new = {'smear_mode': 'MDS', 'mds_f1': '1', 'mds_f2': '11'}


def add(kf, n, pos, kind='line', weight=1, colour='#ffffff'):
    key = f'mds_sub{kf}_{n}_'
    new[key + 'p'] = pos
    new[key + 'type'] = kind
    new[key + 'w'] = weight
    new[key + 'c_hex'] = colour


add(1, 1, '0,0,0')
add(1, 2, '1,0,0')
add(1, 3, '1,1,0')
add(2, 1, '0,0,0')
add(2, 2, '0,1,0')
tl = Timeline(new)
show("Corner path", tl, 1)
show("Straight path", tl, 11)
show("Halfway blend", tl, 6)

# 3. Nothing moves: must report static=True.
still = {'smear_mode': 'MDS', 'mds_f1': '1'}
show("Still", Timeline(still), 1)