"""
Path math for MDS smear sub-keys.

One SmearPath is the whole list of sub-keys inside ONE main keyframe, for ONE 
spatial  track (e.g. the PM position). Ask it where it is at u = 0.0 .. 1.0 of 
the exposure.

Pure numpy, no engine or GPU imports, so it can be tested on any machine and
the interpolator can import it without circular imports.
"""
import numpy as np

# How finely each segment is measured for constant speed.
LENGTH_STEPS = 64
# Arc: below this sine of the angle, three points count as "in a line".
# Without it, nearly straight points give an enormous circle.
ARC_MIN_SINE = 0.02
# Distances below this count as "the same spot"
SAME_SPOT = 1e-6


def _same(a, b):
    return np.linalg.norm(b - a) < SAME_SPOT


def _line(p1, p2):
    # Returns a function of s (0..1) along the straight segment.
    return lambda s: p1 + (p2 -p1) * s


def _arc(p1, p2, p3):
    """
    Part of the circle through p1, p2, p3 that runs from p1 to p2 WITHOUT
    passing p3. returns None if no sensible circle exists. 
    """
    a = p2 - p1
    b = p3 - p1
    n = np.cross(a, b)                      # normal of the circle's plane
    size = np.linalg.norm(a) * np.linalg.norm(b)
    if size < SAME_SPOT ** 2 or np.linalg.norm(n) < ARC_MIN_SINE * size:
        return None
    # Circumcentre of a triangle in 3D.
    centre = p1 + (np.dot(a, a) * np.cross(b, n) +
                   np.dot(b, b) * np.cross(n, a)) / (2.0 * np.dot(n, n))
    x = p1 - centre                         #  "0 degrees" axis, length = radius
    y = np.cross(n / np.linalg.norm(n), x)  # "90 degrees" axis, same length
    end = p2 - centre
    # Turning positively around n visits p1, p2, p3 in that order, 
    # So this angle never sweeps past p3.
    angle = np.arctan2(np.dot(end, y), np.dot(end, x)) %  (2.0 * np.pi)
    return lambda s: centre + x * np.cos(angle * s) + y * np.sin(angle * s)


def _velocity(prev, here, nxt):
    """Centripedal Catmull-rom velocity at 'here'. Centripetal spacing
    (square root of distance) avoids little loops between uneven points."""
    d0 = np.sqrt(np.linalg.norm(here - prev))
    d1 = np.sqrt(np.linalg.norm(nxt  - here))
    return (here - prev) / d0 - (nxt - prev) / (d0 + d1) + (nxt - here) / d1


def _smooth(p0, p1, p2, p3):
    """
    Curve from p1 to p2. p0 / p3 are the outer neighbours, or None where the
    curve should not flow on (path end, or the neighbour is not Smooth).
    """
    d = np.sqrt(np.linalg.norm(p2 - p1))
    chord = p2 - p1
    m1 = m2 = None
    if p0 is  not None and not _same(p0, p1):
        m1 = _velocity(p0, p1, p2) * d
    if p3 is not None and not _same(p2, p3):
        m2 = _velocity(p1, p2, p3) * d
    # A free end gets the tangent that lets the curve relax naturally.
    if m1 is None and m2 is None:
        return _line(p1, p2)
    if m1 is None:
        m1 = 1.5 * chord - 0.5 * m2
    if m2 is None:
        m2 = 1.5 * chord - 0.5 * m1
    
    def curve (s):
        s2, s3 = s * s, s * s * s
        return ((2*s3 - 3*s2 + 1) * p1 + (s3 - 2*s2 + s) * m1 +
                (-2*s3 + 3*s2) * p2 + (s3 - s2) * m2)
    return curve

class SmearPath: 
    def __init__(self, points, types, weights, allow_arc=True):
        """
        points  : one vec3 per sub-key (at least 2)
        types   : 'line' | 'smooth' | 'arc' per sub key
        weights : time share per sub-key, 0 = pen-up jump
        types[i] and weights[i] describe the segment LEAVING sub-key i, so
        the values on the last sub-key are ignored.
        allow_arc=False is for rotation, where a circle means nothing.
        """
        self.pts = [np.asarray(p, dtype='f8') for p in points]
        if len(self.pts) < 2:
            raise ValueError("A smear needs at least 2 sub-keys.")
        count = len(self.pts) - 1           # number of segments
        self.types = list(types[:count])
        if not allow_arc:
            self.types = ['smooth' if t == 'arc' else t for t in self.types]
        w = np.asarray(weights[:count], dtype= 'f8')
        if np.any(w < 0) or w.sum() <= 0:
            raise ValueError("Smear weights must be 0 or more, and not all 0.")
        # ends[i] = the u value where segment i finishes
        self.ends   = np.cumsum(w) / w.sum()
        self.starts = np.concatenate(([0.0], self.ends[:-1]))
        # Closed shape: the last sub-key sits on the first one.
        self.closed = count >= 3 and _same(self.pts[0], self.pts[-1])
        self.curves = [self._build(i) for i in range(count)]
        self.tables = [self._measure(c) for c in self.curves]
    
    def _neighbour(self, i, step):
        """Segment index before(-1) or after (+1) segment i, or None."""
        j = i + step
        count = len(self.pts) - 1
        if self.closed:
            return j % count
        return j if 0 <= j < count else None

    def _build(self, i):
        p1, p2 = self.pts[i], self.pts[i + 1]
        kind   = self.types[i]
        before, after = self._neighbour(i, -1), self._neighbour(i, 1)
        if _same(p1, p2):
            return _line(p1, p2)               # a dwell: stays put
        if kind == 'smooth':
            p0 = p3 = None
            if before is not None and self.types[before] == 'smooth':
                p0 = self.pts[before]
            if after is not None and self.types[after]   == 'smooth':
                p3 = self.pts[after + 1]
            return _smooth(p0, p1, p2, p3)
        if kind == 'arc':
            # Third point: a neighbouring Arc first, so that a run of arcs
            # share one circle, otherwise the next, then the previous point.
            thirds = []
            if after is not None and self.types[after]   == 'arc':
                thirds.append(self.pts[after + 1])
            if before is not None and self.types[before] == 'arc':
                thirds.append(self.pts[before])
            if after is not None:
                thirds.append(self.pts[after + 1])
            if before is not None:
                thirds. append(self.pts[before])
            for p3 in thirds:
                curve = _arc(p1, p2, p3)
                if curve is not None:
                    return curve
        return _line(p1, p2)


    def _measure(self, curve):
        """Table of (distance travelled, s) used to move at constant speed."""
        s    = np.linspace(0.0, 1.0, LENGTH_STEPS + 1)
        xyz  = np.array([curve(v) for v in s])
        dist = np.concatenate(([0.0], np.cumsum(
            np.linalg.norm(np.diff(xyz, axis=0), axis=1))))
        return dist, s
    

    def locate(self, u):
        """(segment index, 0..1 progress through it) at exposuretime u.
        Zero-weight segments are never returned: that is the pen-up jump.
        The colour fade will use this too."""
        u    = min(max(float(u), 0.0), 1.0)
        live = np.nonzero(self.ends > self.starts)[0]
        i    = next((k for k in live if u < self.ends[k]), live[-1])
        frac = (u - self.starts[i]) / (self.ends[i] - self.starts[i])
        return int(i), min(float(frac), 1.0)

    
    def at(self, u):
        i, frac = self.locate(u)
        dist, s = self.tables[i]
        if dist[-1] > SAME_SPOT:
            # Convert "fraction of the distance" into the curve's own s.
            frac = np.interp(frac * dist[-1], dist, s)
        return self.curves[i](frac)
