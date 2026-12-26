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

# Loader, shaders and the draw routine live in the engine's module, so the
# preview exercises the code the engine runs.
import mesh_utils as mu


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

MODES = mu.MESH_MODES
MODE_NAMES = mu.MESH_MODE_NAMES


class MeshRig:
    """The preview's own plumbing: an offscreen target, the shared mesh
    renderer, and a blit to show the result on a real screen."""

    def __init__(self, ctx, verts, tris, edges, size):
        self.ctx = ctx
        self.w, self.h = size

        self.renderer = mu.MeshRenderer(ctx)
        self.mesh = self.renderer.upload(verts, tris, edges)

        self.blit_prog = ctx.program(vertex_shader=BLIT_VERT,
                                     fragment_shader=BLIT_FRAG)
        quad = np.array([-1, 1, 1, 1, -1, -1, 1, -1], dtype='f4')
        self.blit_vao = ctx.vertex_array(
            self.blit_prog, [(ctx.buffer(quad.tobytes()), '2f', 'in_vert')])

        # The offscreen target: colour + a DEPTH RENDERBUFFER. If the Pi's
        # driver cannot make this, it raises right here. Nearest-neighbour
        # so low render resolutions stay chunky when shown on screen.
        self.color_tex, self.depth_rb, self.fbo = mu.create_target(
            ctx, (self.w, self.h), nearest=True)

    def render(self, mode, mvp, width_px, z_bias):
        self.renderer.draw(self.mesh, mode, mvp, self.fbo, width_px, z_bias)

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

    verts, tris, edges = mu.load_obj(args.obj)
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