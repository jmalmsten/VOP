"""
VOP Module:     mesh_utils.py
Description:    Wavefront .obj layers: loader, GPU upload and the draw
                routine for the four mesh modes (Naked Wireframe, Wireframe
                with Occlusion, Holdout Matte, Holdout Matte Inverted).
                Shared with the engine and tools/obj_preview.py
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

import numpy as np
import moderngl

# Mode keys as stored in the job file (<layer>_obj_mode) and as used below.
MESH_MODES = ['wire', 'occ', 'matte', 'matteinv']
MESH_MODE_NAMES = {
    'wire':         'Naked Wireframe',
    'occ':          'Wireframe with Occlusion',
    'matte':        'Holdout Matte',
    'matteinv':     'Holdout Matte inverted',
}

# ---------------------------------------------------------------------------
# 1. THE .OBJ LOADER
# ---------------------------------------------------------------------------
# Deliberately naive: only 'v' (position) and 'f' (face) lines are read.
# Normals, UVs, materials, groups, vertex colours and everything else are
# ignored. No GL in this section, so it can be unit-tested anywhere.

def load_obj(path):
    """
    Returns (verts, tris, edges):
        verts  (N, 3) float32  positions, centred and scaled to fit a
                               2 x 2 x 2 box (see below)
        tris   (T, 3) int32    fan-triangulated faces (used for fill)
        edges  (E, 2) int32    the AUTHORED face edges, each drawn once
    """
    raw = []        # raw positions, exactly as in the file
    faces = []      # each face = list of 0-based vertex indices

    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.split('#', 1)[0].strip()       # strip comments
            if not line:
                continue
            parts = line.split()
            tag = parts[0]

            if tag == 'v':
                # Some exporters append w or r g b after x y z. Take 3.
                raw.append([float(p) for p in parts[1:4]])

            elif tag == 'f':
                idx = []
                for tok in parts[1:]:
                    # A face corner may be "7", "7/2", "7//3" or "7/2/3".
                    # Only the part before the first slash matters here.
                    i = int(tok.split('/')[0])
                    # .obj counts from 1. A NEGATIVE index counts back from
                    # the vertices read so far (-1 = the last one).
                    idx.append(i - 1 if i > 0 else len(raw) + i)
                if len(idx) < 3:
                    continue                           # a line or point: skip
                for i in idx:
                    if i < 0 or i >= len(raw):
                        raise ValueError(f"{path}:{line_no}: face refers to "
                                         f"vertex {i + 1}, which does not exist")
                faces.append(idx)

    if not raw or not faces:
        raise ValueError(f"{path}: no vertices or no faces found")

    verts = np.array(raw, dtype=np.float32)

    # NORMALISE: centre the bounding box on the origin, then scale so the
    # LONGEST side is 2.0. That is the same footprint a 2D layer's quad has
    # at Mag 1.0 (its vertices run -1..+1). The longest side (not the
    # height) is used because a rotating mesh has no fixed "height".
    lo, hi = verts.min(axis=0), verts.max(axis=0)
    centre = (lo + hi) / 2.0
    longest = float((hi - lo).max())
    if longest <= 0.0:
        raise ValueError(f"{path}: all vertices are in the same place")
    verts = (verts - centre) * (2.0 / longest)

    # FILL TRIANGLES: fan from the first corner. Right for triangles and
    # for any CONVEX quad / n-gon. A concave n-gon would fill wrongly; that
    # is accepted for this naive renderer.
    tris = []
    for f in faces:
        for k in range(1, len(f) - 1):
            tris.append((f[0], f[k], f[k + 1]))
    tris = np.array(tris, dtype=np.int32)

    # WIRE EDGES: walk each face's outline. Key = (low index, high index) so
    # an edge shared by two faces (A->B in one, B->A in the other) is stored
    # once. A dict keeps first-seen order, so output is deterministic.
    seen = {}
    for f in faces:
        n = len(f)
        for k in range(n):
            a, b = f[k], f[(k + 1) % n]
            if a != b:
                seen.setdefault((min(a, b), max(a, b)), None)
    edges = np.array(list(seen.keys()), dtype=np.int32)

    return verts, tris, edges

# ---------------------------------------------------------------------------
# 2. VERTEX DATA BUILDERS (numpy only, no GL)
# ---------------------------------------------------------------------------

def build_fill_data(verts, tris):
    """Plain triangle soup: 3 corners x 3 floats per triangle."""
    return verts[tris.reshape(-1)].astype('f4').tobytes()


def build_line_data(verts, edges):
    """
    Turn every edge into a QUAD (two triangles = 6 vertices) so its width is
    ours to control. Per vertex: [A.xyz, B.xyz, side, end]
        A, B  the edge's two endpoints (same on all 6 vertices of the quad)
        end   0 = this corner sits at A, 1 = at B
        side  -1 / +1 = which side of the line this corner is pushed to
    The vertex shader does the actual widening, in screen pixels.
    """
    A = verts[edges[:, 0]]                      # (E, 3)
    B = verts[edges[:, 1]]                      # (E, 3)
    # (end, side) for the 6 corners of the two triangles:
    #   tri 1: A-, A+, B-      tri 2: B-, A+, B+
    corners = np.array([(0, -1), (0, 1), (1, -1),
                        (1, -1), (0, 1), (1, 1)], dtype='f4')
    out = np.empty((len(edges), 6, 8), dtype='f4')
    out[:, :, 0:3] = A[:, None, :]
    out[:, :, 3:6] = B[:, None, :]
    out[:, :, 6] = corners[None, :, 1]          # side
    out[:, :, 7] = corners[None, :, 0]          # end
    return out.tobytes()

# ---------------------------------------------------------------------------
# 3. SHADERS
# ---------------------------------------------------------------------------

# Wide lines. GLES only guarantees 1px lines, so each edge is a quad that the
# vertex shader widens in SCREEN space. Because the width is added after the
# perspective divide it stays the same number of pixels at any depth
# (a distant edge does not get thinner).
LINE_VERT = """
#version 300 es
in vec3 a_pos;
in vec3 b_pos;
in float side;
in float endsel;
uniform mat4 mvp;
uniform vec2 u_screen;      // render target size in pixels
uniform float u_width;      // line width in pixels
void main() {
    vec4 ca = mvp * vec4(a_pos, 1.0);
    vec4 cb = mvp * vec4(b_pos, 1.0);

    // An endpoint at or behind the near plane (w < near = 0.1) cannot be
    // projected to a sensible pixel position. Throw the whole quad off
    // screen instead of drawing garbage. Keep the model in front of the
    // camera and this never triggers.
    if (ca.w < 0.1 || cb.w < 0.1) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    // Both endpoints in pixel units, to get the line's direction ON SCREEN.
    vec2 sa = ca.xy / ca.w * 0.5 * u_screen;
    vec2 sb = cb.xy / cb.w * 0.5 * u_screen;
    vec2 d = sb - sa;
    float len = length(d);
    vec2 dir = (len > 0.0001) ? d / len : vec2(1.0, 0.0);
    vec2 nrm = vec2(-dir.y, dir.x);

    // This corner sits at A (endsel 0) or B (endsel 1).
    vec4 c = mix(ca, cb, endsel);

    // Push sideways by half the width, and past the end by half the width
    // (square caps) so two edges meeting at a corner leave no notch.
    float hw = 0.5 * u_width;
    vec2 off_px = nrm * side * hw + dir * (endsel * 2.0 - 1.0) * hw;

    // Pixels -> NDC -> clip space (x w, because the GPU divides by w later).
    c.xy += off_px / (0.5 * u_screen) * c.w;
    gl_Position = c;
}
"""

# Filled faces (depth pass of the occlusion mode, and the matte).
FILL_VERT = """
#version 300 es
in vec3 a_pos;
uniform mat4 mvp;
void main() {
    gl_Position = mvp * vec4(a_pos, 1.0);
}
"""

# The fill is pushed slightly AWAY from the camera so the wire edges, which
# lie exactly on the faces, win the depth test instead of z-fighting.
# moderngl has no glPolygonOffset, so it is done by hand here, in two parts:
#   slope bias  - proportional to how steeply the face tilts (fwidth(z) is
#                 the depth change per pixel). A thick line's flanks sit
#                 pixels away from the edge's centre line, so on a tilted
#                 face they would otherwise land BEHIND the face and vanish.
#   const bias  - a tiny flat offset on top, for faces seen head-on.
# Writing gl_FragDepth turns off early depth rejection for this pass only;
# the meshes are small, so that costs next to nothing.
FILL_FRAG = """
#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_slope_bias;     // multiplier on the face's depth slope
uniform float u_const_bias;     // flat offset, in 0..1 window-depth units
out vec4 f_color;
void main() {
    float z = gl_FragCoord.z;
    gl_FragDepth = z + u_slope_bias * fwidth(z) + u_const_bias;
    f_color = vec4(u_color, 1.0);
}
"""

# One flat colour for everything. Colour is PG / CG's job later in the chain.
FLAT_FRAG = """
#version 300 es
precision mediump float;
uniform vec3 u_color;
out vec4 f_color;
void main() {
    f_color = vec4(u_color, 1.0);
}
"""

# ---------------------------------------------------------------------------
# 1. THE .OBJ LOADER
# ---------------------------------------------------------------------------
# Deliberately naive: only 'v' (position) and 'f' (face) lines are read.
# Normals, UVs, materials, groups, vertex colours and everything else are
# ignored. No GL in this section, so it can be unit-tested anywhere.

def load_obj(path):
    """
    Returns (verts, tris, edges):
        verts  (N, 3) float32  positions, centred and scaled to fit a
                               2 x 2 x 2 box (see below)
        tris   (T, 3) int32    fan-triangulated faces (used for fill)
        edges  (E, 2) int32    the AUTHORED face edges, each drawn once
    """
    raw = []        # raw positions, exactly as in the file
    faces = []      # each face = list of 0-based vertex indices

    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.split('#', 1)[0].strip()       # strip comments
            if not line:
                continue
            parts = line.split()
            tag = parts[0]

            if tag == 'v':
                # Some exporters append w or r g b after x y z. Take 3.
                raw.append([float(p) for p in parts[1:4]])

            elif tag == 'f':
                idx = []
                for tok in parts[1:]:
                    # A face corner may be "7", "7/2", "7//3" or "7/2/3".
                    # Only the part before the first slash matters here.
                    i = int(tok.split('/')[0])
                    # .obj counts from 1. A NEGATIVE index counts back from
                    # the vertices read so far (-1 = the last one).
                    idx.append(i - 1 if i > 0 else len(raw) + i)
                if len(idx) < 3:
                    continue                           # a line or point: skip
                for i in idx:
                    if i < 0 or i >= len(raw):
                        raise ValueError(f"{path}:{line_no}: face refers to "
                                         f"vertex {i + 1}, which does not exist")
                faces.append(idx)

    if not raw or not faces:
        raise ValueError(f"{path}: no vertices or no faces found")

    verts = np.array(raw, dtype=np.float32)

    # NORMALISE: centre the bounding box on the origin, then scale so the
    # LONGEST side is 2.0. That is the same footprint a 2D layer's quad has
    # at Mag 1.0 (its vertices run -1..+1). The longest side (not the
    # height) is used because a rotating mesh has no fixed "height".
    lo, hi = verts.min(axis=0), verts.max(axis=0)
    centre = (lo + hi) / 2.0
    longest = float((hi - lo).max())
    if longest <= 0.0:
        raise ValueError(f"{path}: all vertices are in the same place")
    verts = (verts - centre) * (2.0 / longest)

    # FILL TRIANGLES: fan from the first corner. Right for triangles and
    # for any CONVEX quad / n-gon. A concave n-gon would fill wrongly; that
    # is accepted for this naive renderer.
    tris = []
    for f in faces:
        for k in range(1, len(f) - 1):
            tris.append((f[0], f[k], f[k + 1]))
    tris = np.array(tris, dtype=np.int32)

    # WIRE EDGES: walk each face's outline. Key = (low index, high index) so
    # an edge shared by two faces (A->B in one, B->A in the other) is stored
    # once. A dict keeps first-seen order, so output is deterministic.
    seen = {}
    for f in faces:
        n = len(f)
        for k in range(n):
            a, b = f[k], f[(k + 1) % n]
            if a != b:
                seen.setdefault((min(a, b), max(a, b)), None)
    edges = np.array(list(seen.keys()), dtype=np.int32)

    return verts, tris, edges

    # ---------------------------------------------------------------------------
# 2. VERTEX DATA BUILDERS (numpy only, no GL)
# ---------------------------------------------------------------------------

def build_fill_data(verts, tris):
    """Plain triangle soup: 3 corners x 3 floats per triangle."""
    return verts[tris.reshape(-1)].astype('f4').tobytes()


def build_line_data(verts, edges):
    """
    Turn every edge into a QUAD (two triangles = 6 vertices) so its width is
    ours to control. Per vertex: [A.xyz, B.xyz, side, end]
        A, B  the edge's two endpoints (same on all 6 vertices of the quad)
        end   0 = this corner sits at A, 1 = at B
        side  -1 / +1 = which side of the line this corner is pushed to
    The vertex shader does the actual widening, in screen pixels.
    """
    A = verts[edges[:, 0]]                      # (E, 3)
    B = verts[edges[:, 1]]                      # (E, 3)
    # (end, side) for the 6 corners of the two triangles:
    #   tri 1: A-, A+, B-      tri 2: B-, A+, B+
    corners = np.array([(0, -1), (0, 1), (1, -1),
                        (1, -1), (0, 1), (1, 1)], dtype='f4')
    out = np.empty((len(edges), 6, 8), dtype='f4')
    out[:, :, 0:3] = A[:, None, :]
    out[:, :, 3:6] = B[:, None, :]
    out[:, :, 6] = corners[None, :, 1]          # side
    out[:, :, 7] = corners[None, :, 0]          # end
    return out.tobytes()

# ---------------------------------------------------------------------------
# 3. SHADERS
# ---------------------------------------------------------------------------

# Wide lines. GLES only guarantees 1px lines, so each edge is a quad that the
# vertex shader widens in SCREEN space. Because the width is added after the
# perspective divide it stays the same number of pixels at any depth
# (a distant edge does not get thinner).
LINE_VERT = """
#version 300 es
in vec3 a_pos;
in vec3 b_pos;
in float side;
in float endsel;
uniform mat4 mvp;
uniform vec2 u_screen;      // render target size in pixels
uniform float u_width;      // line width in pixels
void main() {
    vec4 ca = mvp * vec4(a_pos, 1.0);
    vec4 cb = mvp * vec4(b_pos, 1.0);

    // An endpoint at or behind the near plane (w < near = 0.1) cannot be
    // projected to a sensible pixel position. Throw the whole quad off
    // screen instead of drawing garbage. Keep the model in front of the
    // camera and this never triggers.
    if (ca.w < 0.1 || cb.w < 0.1) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    // Both endpoints in pixel units, to get the line's direction ON SCREEN.
    vec2 sa = ca.xy / ca.w * 0.5 * u_screen;
    vec2 sb = cb.xy / cb.w * 0.5 * u_screen;
    vec2 d = sb - sa;
    float len = length(d);
    vec2 dir = (len > 0.0001) ? d / len : vec2(1.0, 0.0);
    vec2 nrm = vec2(-dir.y, dir.x);

    // This corner sits at A (endsel 0) or B (endsel 1).
    vec4 c = mix(ca, cb, endsel);

    // Push sideways by half the width, and past the end by half the width
    // (square caps) so two edges meeting at a corner leave no notch.
    float hw = 0.5 * u_width;
    vec2 off_px = nrm * side * hw + dir * (endsel * 2.0 - 1.0) * hw;

    // Pixels -> NDC -> clip space (x w, because the GPU divides by w later).
    c.xy += off_px / (0.5 * u_screen) * c.w;
    gl_Position = c;
}
"""

# Filled faces (depth pass of the occlusion mode, and the matte).
FILL_VERT = """
#version 300 es
in vec3 a_pos;
uniform mat4 mvp;
void main() {
    gl_Position = mvp * vec4(a_pos, 1.0);
}
"""

# The fill is pushed slightly AWAY from the camera so the wire edges, which
# lie exactly on the faces, win the depth test instead of z-fighting.
# moderngl has no glPolygonOffset, so it is done by hand here, in two parts:
#   slope bias  - proportional to how steeply the face tilts (fwidth(z) is
#                 the depth change per pixel). A thick line's flanks sit
#                 pixels away from the edge's centre line, so on a tilted
#                 face they would otherwise land BEHIND the face and vanish.
#   const bias  - a tiny flat offset on top, for faces seen head-on.
# Writing gl_FragDepth turns off early depth rejection for this pass only;
# the meshes are small, so that costs next to nothing.
FILL_FRAG = """
#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_slope_bias;     // multiplier on the face's depth slope
uniform float u_const_bias;     // flat offset, in 0..1 window-depth units
out vec4 f_color;
void main() {
    float z = gl_FragCoord.z;
    gl_FragDepth = z + u_slope_bias * fwidth(z) + u_const_bias;
    f_color = vec4(u_color, 1.0);
}
"""

# One flat colour for everything. Colour is PG / CG's job later in the chain.
FLAT_FRAG = """
#version 300 es
precision mediump float;
uniform vec3 u_color;
out vec4 f_color;
void main() {
    f_color = vec4(u_color, 1.0);
}
"""

# ---------------------------------------------------------------------------
# 1. THE .OBJ LOADER
# ---------------------------------------------------------------------------
# Deliberately naive: only 'v' (position) and 'f' (face) lines are read.
# Normals, UVs, materials, groups, vertex colours and everything else are
# ignored. No GL in this section, so it can be unit-tested anywhere.

def load_obj(path):
    """
    Returns (verts, tris, edges):
        verts  (N, 3) float32  positions, centred and scaled to fit a
                               2 x 2 x 2 box (see below)
        tris   (T, 3) int32    fan-triangulated faces (used for fill)
        edges  (E, 2) int32    the AUTHORED face edges, each drawn once
    """
    raw = []        # raw positions, exactly as in the file
    faces = []      # each face = list of 0-based vertex indices

    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.split('#', 1)[0].strip()       # strip comments
            if not line:
                continue
            parts = line.split()
            tag = parts[0]

            if tag == 'v':
                # Some exporters append w or r g b after x y z. Take 3.
                raw.append([float(p) for p in parts[1:4]])

            elif tag == 'f':
                idx = []
                for tok in parts[1:]:
                    # A face corner may be "7", "7/2", "7//3" or "7/2/3".
                    # Only the part before the first slash matters here.
                    i = int(tok.split('/')[0])
                    # .obj counts from 1. A NEGATIVE index counts back from
                    # the vertices read so far (-1 = the last one).
                    idx.append(i - 1 if i > 0 else len(raw) + i)
                if len(idx) < 3:
                    continue                           # a line or point: skip
                for i in idx:
                    if i < 0 or i >= len(raw):
                        raise ValueError(f"{path}:{line_no}: face refers to "
                                         f"vertex {i + 1}, which does not exist")
                faces.append(idx)

    if not raw or not faces:
        raise ValueError(f"{path}: no vertices or no faces found")

    verts = np.array(raw, dtype=np.float32)

    # NORMALISE: centre the bounding box on the origin, then scale so the
    # LONGEST side is 2.0. That is the same footprint a 2D layer's quad has
    # at Mag 1.0 (its vertices run -1..+1). The longest side (not the
    # height) is used because a rotating mesh has no fixed "height".
    lo, hi = verts.min(axis=0), verts.max(axis=0)
    centre = (lo + hi) / 2.0
    longest = float((hi - lo).max())
    if longest <= 0.0:
        raise ValueError(f"{path}: all vertices are in the same place")
    verts = (verts - centre) * (2.0 / longest)

    # FILL TRIANGLES: fan from the first corner. Right for triangles and
    # for any CONVEX quad / n-gon. A concave n-gon would fill wrongly; that
    # is accepted for this naive renderer.
    tris = []
    for f in faces:
        for k in range(1, len(f) - 1):
            tris.append((f[0], f[k], f[k + 1]))
    tris = np.array(tris, dtype=np.int32)

    # WIRE EDGES: walk each face's outline. Key = (low index, high index) so
    # an edge shared by two faces (A->B in one, B->A in the other) is stored
    # once. A dict keeps first-seen order, so output is deterministic.
    seen = {}
    for f in faces:
        n = len(f)
        for k in range(n):
            a, b = f[k], f[(k + 1) % n]
            if a != b:
                seen.setdefault((min(a, b), max(a, b)), None)
    edges = np.array(list(seen.keys()), dtype=np.int32)

    return verts, tris, edges

    # ---------------------------------------------------------------------------
# 2. VERTEX DATA BUILDERS (numpy only, no GL)
# ---------------------------------------------------------------------------

def build_fill_data(verts, tris):
    """Plain triangle soup: 3 corners x 3 floats per triangle."""
    return verts[tris.reshape(-1)].astype('f4').tobytes()


def build_line_data(verts, edges):
    """
    Turn every edge into a QUAD (two triangles = 6 vertices) so its width is
    ours to control. Per vertex: [A.xyz, B.xyz, side, end]
        A, B  the edge's two endpoints (same on all 6 vertices of the quad)
        end   0 = this corner sits at A, 1 = at B
        side  -1 / +1 = which side of the line this corner is pushed to
    The vertex shader does the actual widening, in screen pixels.
    """
    A = verts[edges[:, 0]]                      # (E, 3)
    B = verts[edges[:, 1]]                      # (E, 3)
    # (end, side) for the 6 corners of the two triangles:
    #   tri 1: A-, A+, B-      tri 2: B-, A+, B+
    corners = np.array([(0, -1), (0, 1), (1, -1),
                        (1, -1), (0, 1), (1, 1)], dtype='f4')
    out = np.empty((len(edges), 6, 8), dtype='f4')
    out[:, :, 0:3] = A[:, None, :]
    out[:, :, 3:6] = B[:, None, :]
    out[:, :, 6] = corners[None, :, 1]          # side
    out[:, :, 7] = corners[None, :, 0]          # end
    return out.tobytes()

# ---------------------------------------------------------------------------
# 3. SHADERS
# ---------------------------------------------------------------------------

# Wide lines. GLES only guarantees 1px lines, so each edge is a quad that the
# vertex shader widens in SCREEN space. Because the width is added after the
# perspective divide it stays the same number of pixels at any depth
# (a distant edge does not get thinner).
LINE_VERT = """
#version 300 es
in vec3 a_pos;
in vec3 b_pos;
in float side;
in float endsel;
uniform mat4 mvp;
uniform vec2 u_screen;      // render target size in pixels
uniform float u_width;      // line width in pixels
void main() {
    vec4 ca = mvp * vec4(a_pos, 1.0);
    vec4 cb = mvp * vec4(b_pos, 1.0);

    // An endpoint at or behind the near plane (w < near = 0.1) cannot be
    // projected to a sensible pixel position. Throw the whole quad off
    // screen instead of drawing garbage. Keep the model in front of the
    // camera and this never triggers.
    if (ca.w < 0.1 || cb.w < 0.1) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    // Both endpoints in pixel units, to get the line's direction ON SCREEN.
    vec2 sa = ca.xy / ca.w * 0.5 * u_screen;
    vec2 sb = cb.xy / cb.w * 0.5 * u_screen;
    vec2 d = sb - sa;
    float len = length(d);
    vec2 dir = (len > 0.0001) ? d / len : vec2(1.0, 0.0);
    vec2 nrm = vec2(-dir.y, dir.x);

    // This corner sits at A (endsel 0) or B (endsel 1).
    vec4 c = mix(ca, cb, endsel);

    // Push sideways by half the width, and past the end by half the width
    // (square caps) so two edges meeting at a corner leave no notch.
    float hw = 0.5 * u_width;
    vec2 off_px = nrm * side * hw + dir * (endsel * 2.0 - 1.0) * hw;

    // Pixels -> NDC -> clip space (x w, because the GPU divides by w later).
    c.xy += off_px / (0.5 * u_screen) * c.w;
    gl_Position = c;
}
"""

# Filled faces (depth pass of the occlusion mode, and the matte).
FILL_VERT = """
#version 300 es
in vec3 a_pos;
uniform mat4 mvp;
void main() {
    gl_Position = mvp * vec4(a_pos, 1.0);
}
"""

# The fill is pushed slightly AWAY from the camera so the wire edges, which
# lie exactly on the faces, win the depth test instead of z-fighting.
# moderngl has no glPolygonOffset, so it is done by hand here, in two parts:
#   slope bias  - proportional to how steeply the face tilts (fwidth(z) is
#                 the depth change per pixel). A thick line's flanks sit
#                 pixels away from the edge's centre line, so on a tilted
#                 face they would otherwise land BEHIND the face and vanish.
#   const bias  - a tiny flat offset on top, for faces seen head-on.
# Writing gl_FragDepth turns off early depth rejection for this pass only;
# the meshes are small, so that costs next to nothing.
FILL_FRAG = """
#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_slope_bias;     // multiplier on the face's depth slope
uniform float u_const_bias;     // flat offset, in 0..1 window-depth units
out vec4 f_color;
void main() {
    float z = gl_FragCoord.z;
    gl_FragDepth = z + u_slope_bias * fwidth(z) + u_const_bias;
    f_color = vec4(u_color, 1.0);
}
"""

# One flat colour for everything. Colour is PG / CG's job later in the chain.
FLAT_FRAG = """
#version 300 es
precision mediump float;
uniform vec3 u_color;
out vec4 f_color;
void main() {
    f_color = vec4(u_color, 1.0);
}
"""

# ---------------------------------------------------------------------------
# 4. GPU SIDE
# ---------------------------------------------------------------------------

def create_target(ctx, size, nearest=False):
    """
    Colour texture + DEPTH RENDERBUFFER + framebuffer, all at 'size'.
    Returns (tex, depth_rb, fbo). The depth buffer is what makes the 
    occlusion mode possible. 'nearest' keeps hard pixels if the texture is
    ever stretched to a larger target.
    """
    tex = ctx.texture(size, 4)
    if nearest:
        tex.filter = (moderngl.NEAREST, moderngl.NEAREST)
    depth_rb = ctx.depth_renderbuffer(size)
    fbo = ctx.framebuffer(color_attachments=[tex], depth_attachment=depth_rb)
    return tex, depth_rb, fbo


class MeshGPU:
    """One loaded mesh's GPU buffers. Made by MeshRenderer.upload()."""
    def __init__(self, bufs, fill_vao, line_vao):
        self._bufs    = bufs
        self.fill_vao = fill_vao
        self.line_vao = line_vao

    def release(self):
        self.fill_vao.release()
        self.line_vao.release()
        for b in self._bufs:
            b.release()


class MeshRenderer:
    """
    The shader programs (made once, shared by every mesh) and the draw
    routine. It draws into whatever framebuffer you hand it, so the engine
    can aim it at a bipack FBO and the preview at its own target.
    """
    def __init__(self, ctx):
        self.ctx = ctx
        self.line_prog = ctx.program(vertex_shader=LINE_VERT,
                                     fragment_shader=FLAT_FRAG)
        self.fill_prog = ctx.program(vertex_shader=FILL_VERT,
                                     fragment_shader=FILL_FRAG)
    
    def upload(self, verts, tris, edges):
        """numpy arrays from load_obj() -> a MeshGPU."""
        ctx = self.ctx
        fill_buf = ctx.buffer(build_fill_data(verts, tris))
        line_buf = ctx.buffer(build_line_data(verts, edges))
        fill_vao = ctx.vertex_array(self.fill_prog,
                                    [(fill_buf, '3f', 'a_opos')])
        line_vao = ctx.vertex_array(
            self.line_prog,
            [(line_buf, '3f 3f 1f 1f', 'a_pos', 'b_pos', 'side', 'endsel')])
        return MeshGPU([fill_buf, line_buf], fill_vao, line_vao)
    
    def draw(self, mesh, mode, mvp, fbo, width_px, z_bias):
        """
        Clear 'fbo' (colour AND depth) and draw 'mesh' into it.
            mvp         bytes from vop_math.get_frustum_fit_matrix()
            width_px    line width in pixels of this framebuffer
            z_bias      flat depth bias for the occlusion mode (0..1 depth)
        Leaves GL flags switched off, so callers can enable what they need.
        """
        ctx = self.ctx
        fbo.use()

        # The inverted matte is white everywhere except inside the model.
        inverted = (mode == 'matteinv')
        bg = 1.0 if inverted else 0.0
        fg = 0.0 if inverted else 1.0
        fbo.clear(bg, bg, bg, 1.0)      # Colour AND depth (depth = far)
        fg_col = np.array([fg, fg, fg], dtype='f4')

        if mode in ('matte', 'matteinv'):
            # Inside /outside only: fill every face, ignore depth. Back
            # faces are drawn too (culling is off), so winding order of the
            # imported mesh does not matter.
            ctx.enable_only(moderngl.NOTHING)
            self.fill_prog['mvp'].write(mvp)
            self.fill_prog['u_slope_bias'].value = 0.0
            self.fill_prog['u_const_bias'].value = 0.0
            self.fill_prog['u_color'].write(fg_col)
            mesh.fill_vao.render(moderngl.TRIANGLES)
            return
        
        self.line_prog['mvp'].write(mvp)
        self.line_prog['u_screen'].value = (float(fbo.width), float(fbo.height))
        self.line_prog['u_width'].value = float(width_px)
        self.line_prog['u_color'].write(fg_col)

        if mode == 'occ':
            ctx.enable_only(moderngl.DEPTH_TEST)
            # PASS 1: the faces, painted in the BACKGROUNMDM colour (black).
            # They fill the depth buffer, and being black-on-black they are 
            # invisible. (Masking colour writes is the textbook way, but
            # moderngl's color_mask did not behave in my test, so this 
            # avoids needing any special GL state.)
            self.fill_prog['mvp'].write(mvp)
            # Half the line width, plus one pixel of margin, is how far
            # a line's flank can sit fromt he edge's centre line.
            self.fill_prog['u_slope_bias'].value = 0.5 * float(width_px) + 1.0
            self.fill_prog['u_const_bias'].value = float(z_bias)
            self.fill_prog['u_color'].write(np.zeros(3, dtype='f4'))
            mesh.fill_vao.render(moderngl.TRIANGLES)
            # PASS2: the edges, depth-tested against those faces.
            mesh.line_vao.render(moderngl.TRIANGLES)
            ctx.enable_only(moderngl.NOTHING)
        else:
            # 'wire': see-through. No depth test at all.
            ctx.enable_only(moderngl.NOTHING)
            mesh.line_vao.render(moderngl.TRIANGLES)
            