#!/usr/bin/env python3
"""
Draw SmearPath test shapes to an SVG, without touching the engine or GPU.
Run from the repo root:  ./venv/bin/python tools/smear_path_diag.py
Dots are equal steps in TIME: tight dots = slow = brighter.
"""
import os
import sys
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from modules.smear_path import SmearPath

SIZE = 300          # pixel size of one test cell
COLS = 3


def xyz(flat):
    """Turn (x, y) pairs into vec3 with z = 0."""
    return [(x, y, 0.0) for x, y in flat]


def path(flat, types, weights=None):
    pts = xyz(flat)
    n = len(pts)
    if isinstance(types, str):
        types = [types] * n
    return SmearPath(pts, types, weights or [1.0] * n)


def dots(p, shade=0):
    return [(p.at(u), shade) for u in np.linspace(0.0, 1.0, 120)]


# Triangle corners. The first one is repeated to close the shape.
TRI = [(0, .8), (-.7, -.4), (.7, -.4), (0, .8)]

cases = [
    ('Line triangle', dots(path(TRI, 'line'))),
    ('Smooth, 3 corners', dots(path(TRI, 'smooth'))),
    ('Arc circle', dots(path(TRI, 'arc'))),
    ('D', dots(path([(-.4, -.7), (-.4, .7), (.4, 0), (-.4, -.7)],
                    ['line', 'arc', 'arc', 'line']))),
    ('R', dots(path([(-.4, -.7), (-.4, .7), (.3, .35), (-.4, 0), (.4, -.7)],
                    ['line', 'arc', 'arc', 'line', 'line']))),
    ('Pen up (two bars)', dots(path(
        [(-.6, .4), (.6, .4), (-.6, -.4), (.6, -.4)],
        'line', [1, 0, 1, 1]))),
]

# Morph: a 12 sub-key star blended into a 2 sub-key line, matched by time.
star_pts = []
for k in range(11):
    r = .8 if k % 2 == 0 else .35
    a = 2 * np.pi * k / 10
    star_pts.append((r * np.sin(a), r * np.cos(a)))
star_pts.append(star_pts[0])          # 12th sub-key: a dwell on the start
star = path(star_pts, 'line', [1] * 10 + [0, 1])
flat = path([(-.8, -.8), (.8, -.8)], 'line')
morph = []
for step, mix in enumerate((0.0, .25, .5, .75, 1.0)):
    for u in np.linspace(0.0, 1.0, 120):
        morph.append(((1 - mix) * star.at(u) + mix * flat.at(u), step))
cases.append(('Morph 12 to 2', morph))

COLOURS = ['#ffffff', '#ffcc00', '#ff6600', '#00ccff', '#66ff66']
rows = (len(cases) + COLS - 1) // COLS
out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{SIZE*COLS}" '
       f'height="{SIZE*rows}">', '<rect width="100%" height="100%" fill="#111"/>']
for i, (name, points) in enumerate(cases):
    cx = (i % COLS) * SIZE + SIZE / 2
    cy = (i // COLS) * SIZE + SIZE / 2
    out.append(f'<text x="{cx - SIZE/2 + 8}" y="{cy - SIZE/2 + 18}" '
               f'fill="#888" font-family="monospace">{name}</text>')
    for p, shade in points:
        # SVG's Y axis points down, so flip it.
        out.append(f'<circle cx="{cx + p[0]*SIZE*.4:.1f}" '
                   f'cy="{cy - p[1]*SIZE*.4:.1f}" r="2" '
                   f'fill="{COLOURS[shade]}"/>')
out.append('</svg>')

with open('smear_path_diag.svg', 'w') as f:
    f.write('\n'.join(out))
print('Wrote smear_path_diag.svg')

# A couple of numeric checks, so a typo does not hide in a pretty picture.
circle = path(TRI, 'arc')
centre = np.array([0.0, (.8**2 - .7**2 - .4**2) / (2 * 1.2), 0.0])
radii = [np.linalg.norm(circle.at(u) - centre) for u in np.linspace(0, 1, 50)]
print(f'circle radius {min(radii):.4f} .. {max(radii):.4f}  (should match)')
two = path([(0, 0), (1, 0)], 'smooth')
print('2 sub-keys, halfway x =', round(float(two.at(.5)[0]), 4), '(should be 0.5)')