#!/usr/bin/env python3
"""
VOP Diagnostic Tool:    obj_preview.py
Description:            Standalone harness for a future .obj layer type.
                        Loads ONE .obj file and draws it as a wireframe
                        (naked or with hidden-line occlusion) or as a
                        white / inverted holdout matte. Nothing here touches
                        the engine; it only borrows vop_math's matrix builder
                        so the mesh moves exactly like a 2D layer would.

    Window (leDesktop or the Pi with a monitor attached):
        ./venv/bin/python tools/obj_preview.py tools/obj_samples/cube.obj
        keys: 1-4 mode | UP/DOWN line width | LEFT/RIGHT depth bias
              SPACE pause spin | ESC or Q quit

    Over SSH, no display needed (EGL, renders to PNG):
        ./venv/bin/python tools/obj_preview.py tools/obj_samples/cube.obj \
            --headless --all-modes --save /tmp/objtest

    On the Pi with the vop service stopped, real KMSDRM fullscreen:
        sudo systemctl stop vop
        ./venv/bin/python tools/obj_preview.py tools/obj_samples/cube.obj --kms
        sudo systemctl start vop
"""
# (paste the AGPL licence comment block here)

import argparse
import math
import os
import select
import sys
import termios
import time
import tty

# Same trick as the other tools/ scripts: make ../modules importable.
HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(REPO_ROOT, 'modules'))

import numpy as np
import moderngl

# The engine's REAL matrix builder (perspective, master/local transforms,
# rotation order). Using it means a mesh obeys the same Mag / position /
# rotation keyframes as an image layer.
import vop_math as vmath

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

# Only used to show the offscreen image on a real window / display.
BLIT_VERT = """
#version 300 es
in vec2 in_vert;
out vec2 v_tex;
void main() {
    gl_Position = vec4(in_vert, 0.0, 1.0);
    v_tex = in_vert * 0.5 + 0.5;
}
"""

BLIT_FRAG = """
#version 300 es
precision mediump float;
uniform sampler2D TexUnit;
in vec2 v_tex;
out vec4 f_color;
void main() {
    f_color = vec4(texture(TexUnit, v_tex).rgb, 1.0);
}
"""

# ---------------------------------------------------------------------------
# 4. CONTEXT SETUP
# ---------------------------------------------------------------------------

def make_context(args):
    """Returns (ctx, window_w, window_h, use_pygame)."""
    if args.headless:
        # No display at all: a standalone EGL context, as compositor_bench does.
        ctx = moderngl.create_standalone_context(backend='egl', require=300)
        return ctx, args.res[0], args.res[1], False

    if args.kms:
        os.environ["SDL_VIDEODRIVER"] = "kmsdrm"
    import pygame
    pygame.init()
    # Same call and same place as the engine: no mouse pointer on the panel.
    pygame.mouse.set_visible(False)
    pygame.display.gl_set_attribute(pygame.GL_CONTEXT_PROFILE_MASK,
                                    pygame.GL_CONTEXT_PROFILE_ES)
    pygame.display.gl_set_attribute(pygame.GL_CONTEXT_MAJOR_VERSION, 3)
    pygame.display.gl_set_attribute(pygame.GL_CONTEXT_MINOR_VERSION, 0)
    # NOTE: no GL_DEPTH_SIZE here on purpose. All drawing happens in an
    # offscreen target that has its own depth buffer, exactly like the
    # engine's bipack FBOs would need. The screen only ever shows a blit.
    if args.kms:
        w, h = pygame.display.get_desktop_sizes()[0]
        flags = pygame.OPENGL | pygame.DOUBLEBUF | pygame.FULLSCREEN
    else:
        w, h = args.res[0] * args.zoom, args.res[1] * args.zoom
        flags = pygame.OPENGL | pygame.DOUBLEBUF
    pygame.display.set_mode((w, h), flags, vsync=1)
    ctx = moderngl.create_context(require=300)
    return ctx, w, h, True

    # ---------------------------------------------------------------------------
# 5. THE RENDERER
# ---------------------------------------------------------------------------

MODES = ['wire', 'occ', 'matte', 'matteinv']
MODE_NAMES = {
    'wire':     'Naked Wireframe',
    'occ':      'Wireframe with Occlusion',
    'matte':    'Holdout Matte',
    'matteinv': 'Holdout Matte Inverted',
}


class MeshRig:
    """Owns every GPU object and knows how to draw one frame."""

    def __init__(self, ctx, verts, tris, edges, size):
        self.ctx = ctx
        self.w, self.h = size

        self.line_prog = ctx.program(vertex_shader=LINE_VERT,
                                     fragment_shader=FLAT_FRAG)
        self.fill_prog = ctx.program(vertex_shader=FILL_VERT,
                                     fragment_shader=FILL_FRAG)
        self.blit_prog = ctx.program(vertex_shader=BLIT_VERT,
                                     fragment_shader=BLIT_FRAG)

        self.n_fill = len(tris) * 3
        self.n_line = len(edges) * 6
        self.fill_vao = ctx.vertex_array(
            self.fill_prog,
            [(ctx.buffer(build_fill_data(verts, tris)), '3f', 'a_pos')])
        self.line_vao = ctx.vertex_array(
            self.line_prog,
            [(ctx.buffer(build_line_data(verts, edges)),
              '3f 3f 1f 1f', 'a_pos', 'b_pos', 'side', 'endsel')])

        quad = np.array([-1, 1, 1, 1, -1, -1, 1, -1], dtype='f4')
        self.blit_vao = ctx.vertex_array(
            self.blit_prog, [(ctx.buffer(quad.tobytes()), '2f', 'in_vert')])

        # The offscreen target: colour + a DEPTH RENDERBUFFER. If the Pi's
        # driver cannot make this, ctx.framebuffer() raises right here.
        self.color_tex = ctx.texture((self.w, self.h), 4)
        # Nearest-neighbour when shown on screen, so low render resolutions
        # stay chunky instead of being smoothed.
        self.color_tex.filter = (moderngl.NEAREST, moderngl.NEAREST)
        self.depth_rb = ctx.depth_renderbuffer((self.w, self.h))
        self.fbo = ctx.framebuffer(color_attachments=[self.color_tex],
                                   depth_attachment=self.depth_rb)

    def render(self, mode, mvp, width_px, z_bias):
        ctx, fbo = self.ctx, self.fbo
        fbo.use()

        # The inverted matte is white everywhere except inside the model.
        inverted = (mode == 'matteinv')
        bg = 1.0 if inverted else 0.0
        fg = 0.0 if inverted else 1.0
        # Clears colour AND depth (depth defaults to 1.0 = far).
        fbo.clear(bg, bg, bg, 1.0)

        fg_col = np.array([fg, fg, fg], dtype='f4')

        if mode in ('matte', 'matteinv'):
            # Inside / outside only: fill every face, ignore depth. Back
            # faces are drawn too (culling is off), so winding order of the
            # imported mesh does not matter.
            ctx.enable_only(moderngl.NOTHING)
            self.fill_prog['mvp'].write(mvp)
            self.fill_prog['u_slope_bias'].value = 0.0
            self.fill_prog['u_const_bias'].value = 0.0
            self.fill_prog['u_color'].write(fg_col)
            self.fill_vao.render(moderngl.TRIANGLES)
            return

        self.line_prog['mvp'].write(mvp)
        self.line_prog['u_screen'].value = (float(self.w), float(self.h))
        self.line_prog['u_width'].value = float(width_px)
        self.line_prog['u_color'].write(fg_col)

        if mode == 'occ':
            ctx.enable_only(moderngl.DEPTH_TEST)
            # PASS 1: the faces, painted in the BACKGROUND colour (black).
            # They fill the depth buffer, and being black-on-black they are
            # invisible. (Masking colour writes is the textbook way, but
            # moderngl's color_mask did not behave in my test, so this
            # avoids needing any special GL state.)
            self.fill_prog['mvp'].write(mvp)
            # Half the line width, plus one pixel of margin, is how far
            # a line's flank can sit from the edge's centre line.
            self.fill_prog['u_slope_bias'].value = 0.5 * float(width_px) + 1.0
            self.fill_prog['u_const_bias'].value = float(z_bias)
            self.fill_prog['u_color'].write(np.zeros(3, dtype='f4'))
            self.fill_vao.render(moderngl.TRIANGLES)
            # PASS 2: the edges, depth-tested against those faces.
            self.line_vao.render(moderngl.TRIANGLES)
            ctx.enable_only(moderngl.NOTHING)
        else:
            # 'wire': see-through. No depth test at all.
            ctx.enable_only(moderngl.NOTHING)
            self.line_vao.render(moderngl.TRIANGLES)

    def show(self, win_w, win_h):
        """Copy the offscreen image to the real screen (window / KMS)."""
        self.ctx.screen.use()
        self.ctx.viewport = (0, 0, win_w, win_h)
        self.ctx.enable_only(moderngl.NOTHING)
        self.ctx.clear(0.0, 0.0, 0.0, 1.0)
        self.color_tex.use(0)
        self.blit_prog['TexUnit'].value = 0
        self.blit_vao.render(moderngl.TRIANGLE_STRIP)

    def read_rgb(self):
        """Offscreen image as an (h, w, 3) uint8 array, top row first."""
        raw = self.fbo.read(components=3)
        img = np.frombuffer(raw, dtype=np.uint8).reshape(self.h, self.w, 3)
        return np.flipud(img)        # GL rows start at the bottom

# ---------------------------------------------------------------------------
# 6. KEYBOARD (window keys AND the SSH terminal)
# ---------------------------------------------------------------------------
# SDL only sees keyboards plugged into the machine that owns the display. Run
# this over SSH on a Pi with no keyboard and the keys land in the terminal
# instead, so we read those too. Both sources are turned into the same names:
# 'UP' 'DOWN' 'LEFT' 'RIGHT' 'ESC' or a single character.

def parse_keys(text):
    """Split raw terminal input into key names. Arrow keys arrive as the
    3-character sequences ESC [ A..D (or ESC O A..D in some modes)."""
    names = {'A': 'UP', 'B': 'DOWN', 'C': 'RIGHT', 'D': 'LEFT'}
    keys, i = [], 0
    while i < len(text):
        if text[i] == '\x1b':
            if i + 2 < len(text) and text[i + 1] in '[O' and text[i + 2] in names:
                keys.append(names[text[i + 2]])
                i += 3
                continue
            keys.append('ESC')
        else:
            keys.append(text[i])
        i += 1
    return keys


class TermKeys:
    """Context manager: puts the terminal in 'one key at a time, no echo'
    mode and always puts it back, even after a crash. Does nothing when
    stdin is not a terminal."""
    def __enter__(self):
        self.fd = sys.stdin.fileno()
        self.old = None
        if sys.stdin.isatty():
            self.old = termios.tcgetattr(self.fd)
            tty.setcbreak(self.fd)      # Ctrl-C still works in this mode
        return self

    def __exit__(self, *exc):
        if self.old is not None:
            termios.tcsetattr(self.fd, termios.TCSADRAIN, self.old)

    def poll(self):
        if self.old is None:
            return []
        out = []
        while select.select([sys.stdin], [], [], 0)[0]:
            out += parse_keys(os.read(self.fd, 64).decode('utf-8', 'ignore'))
        return out

# ---------------------------------------------------------------------------
# 7. MAIN
# ---------------------------------------------------------------------------

def make_mvp(args, w, h, yaw):
    """
    Same call the engine makes for a layer. Mesh vertices already fit
    -1..+1, so aspect_ratio is 1.0 and world_scale is just --scale.
    Rotations are in TURNS (1.0 = 360 degrees), like the exposure sheet.
    """
    return vmath.get_frustum_fit_matrix(
        args.fov, 1.0, args.scale,
        np.array([0.0, 0.0, -args.dist], dtype='f4'),     # master position
        np.array([0.08, yaw % 1.0, 0.0], dtype='f4'),     # slight tilt + spin
        np.array([0.0, 0.0, 0.0], dtype='f4'),            # local position
        np.array([0.0, 0.0, 0.0], dtype='f4'),            # local rotation
        w, h)


def print_gl_info(ctx, rig):
    info = ctx.info
    print(f"GL_RENDERER : {info.get('GL_RENDERER')}")
    print(f"GL_VERSION  : {info.get('GL_VERSION')}")
    # THE number that decides whether glLineWidth could have been used:
    print(f"ALIASED_LINE_WIDTH_RANGE : "
          f"{info.get('GL_ALIASED_LINE_WIDTH_RANGE', 'not reported')}")
    # (moderngl only reports .bits for the default framebuffer, so for our
    # offscreen target the proof of a working depth buffer is simply that
    # ctx.framebuffer() succeeded and the occlusion mode renders correctly.)
    print("Offscreen colour+depth target created OK")


def main():
    ap = argparse.ArgumentParser(description="Preview a .obj as wire / matte.")
    ap.add_argument('obj')
    ap.add_argument('--mode', choices=MODES, default='wire')
    ap.add_argument('--width', type=float, default=2.0, help='line width, px')
    ap.add_argument('--bias', type=float, default=0.00001,
                    help='occlusion flat depth bias (0..1 window depth)')
    ap.add_argument('--res', default='1280x720', help='render size WxH')
    ap.add_argument('--zoom', type=int, default=1,
                    help='windowed only: window = res x zoom')
    ap.add_argument('--fov', type=float, default=45.0)
    ap.add_argument('--dist', type=float, default=5.0, help='camera distance')
    ap.add_argument('--scale', type=float, default=1.0, help='Mag')
    ap.add_argument('--spin', type=float, default=0.1, help='turns per second')
    ap.add_argument('--yaw', type=float, default=0.12,
                    help='headless: pose in turns')
    ap.add_argument('--kms', action='store_true')
    ap.add_argument('--headless', action='store_true')
    ap.add_argument('--all-modes', action='store_true',
                    help='headless: save one PNG per mode')
    ap.add_argument('--save', default='.', help='headless: output folder')
    args = ap.parse_args()

    rw, rh = (int(v) for v in args.res.lower().split('x'))
    args.res = (rw, rh)

    verts, tris, edges = load_obj(args.obj)
    print(f"{os.path.basename(args.obj)}: {len(verts)} vertices, "
          f"{len(tris)} fill triangles, {len(edges)} wire edges")

    ctx, win_w, win_h, use_pygame = make_context(args)

    # Render size: the --res value, except fullscreen KMS defaults to the
    # panel size unless --res was changed from its default.
    if args.kms and args.res == (1280, 720):
        rw, rh = win_w, win_h
    rig = MeshRig(ctx, verts, tris, edges, (rw, rh))
    print_gl_info(ctx, rig)

    # ---- headless: render, save PNG(s), done ----
    if args.headless:
        import cv2
        os.makedirs(args.save, exist_ok=True)
        base = os.path.splitext(os.path.basename(args.obj))[0]
        mvp = make_mvp(args, rw, rh, args.yaw)
        for mode in (MODES if args.all_modes else [args.mode]):
            rig.render(mode, mvp, args.width, args.bias)
            out = os.path.join(args.save, f"{base}_{mode}.png")
            cv2.imwrite(out, cv2.cvtColor(rig.read_rgb(), cv2.COLOR_RGB2BGR))
            print(f"wrote {out}")
        return

    # ---- interactive ----
    import pygame
    # Window keys -> the shared key names.
    pg_keys = {pygame.K_UP: 'UP', pygame.K_DOWN: 'DOWN',
               pygame.K_LEFT: 'LEFT', pygame.K_RIGHT: 'RIGHT',
               pygame.K_ESCAPE: 'ESC', pygame.K_SPACE: ' ',
               pygame.K_q: 'q', pygame.K_1: '1', pygame.K_2: '2',
               pygame.K_3: '3', pygame.K_4: '4'}
    mode_i = MODES.index(args.mode)
    width, bias = args.width, args.bias
    yaw, spinning = args.yaw, True
    last, frames, t_fps = time.time(), 0, time.time()
    running = True
    with TermKeys() as term:
        while running:
            pressed = term.poll()
            for e in pygame.event.get():
                if e.type == pygame.QUIT:
                    running = False
                elif e.type == pygame.KEYDOWN and e.key in pg_keys:
                    pressed.append(pg_keys[e.key])

            for k in pressed:
                if k in ('ESC', 'q'):
                    running = False
                elif k in ('1', '2', '3', '4'):
                    mode_i = int(k) - 1
                elif k == 'UP':
                    width += 0.5
                elif k == 'DOWN':
                    width = max(1.0, width - 0.5)
                elif k == 'RIGHT':
                    bias *= 2.0
                elif k == 'LEFT':
                    bias /= 2.0
                elif k == ' ':
                    spinning = not spinning
                else:
                    continue
                print(f"{MODE_NAMES[MODES[mode_i]]} | width {width:.1f}px | "
                      f"bias {bias:.7f}")

            now = time.time()
            if spinning:
                yaw += args.spin * (now - last)
            last = now

            rig.render(MODES[mode_i], make_mvp(args, rw, rh, yaw), width, bias)
            rig.show(win_w, win_h)
            pygame.display.flip()

            frames += 1
            if now - t_fps >= 1.0:
                msg = (f"{MODE_NAMES[MODES[mode_i]]} | width {width:.1f}px | "
                       f"bias {bias:.7f} | {frames / (now - t_fps):.1f} fps")
                pygame.display.set_caption(msg)
                print(msg)
                frames, t_fps = 0, now

    pygame.quit()


if __name__ == '__main__':
    main()