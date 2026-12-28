#!/usr/bin/env python3
"""Real product screens inside device mockups, as a short looping video.

Local and deterministic: no AI, no network. Needs Pillow and ffmpeg on PATH, and
rlottie-python only for a Lottie background.

  mockup.py render out.mp4 --scene device=phone,src=screen.png [--scene ...]
  mockup.py seam out.mp4        measure the loop: first frame against last frame

A scene is device=browser|phone|tablet and src=<file>, with these options:
  bar=<png>      a bar that stays at the bottom while the screen scrolls (an app's tab bar)
  span=2.0-6.5   the seconds to use of a recording

A still taller than the viewport scrolls from top to bottom and never back up. A recording
plays once and holds its last frame. Screens are only ever scaled down.
"""
import argparse
import math
import os
import shutil
import subprocess
import sys
import tempfile

W, H, FPS = 1920, 1080, 30
HOLD_TOP, HOLD_END, HOLD_STILL, HOLD_RECORDING = 1.0, 0.8, 2.4, 0.6
SPEED, MAX_SCROLL = 320.0, 5.5  # output pixels per second, seconds
PUSH, PARALLAX = 0.8, 0.45
VIDEO = (".mp4", ".webm", ".mov")
VIEWPORT = {
    "browser": (int(W * 0.74), int(H * 0.77)),
    "phone": (int(H * 0.84 / 2.165), int(H * 0.84)),
    "tablet": (int(H * 0.72 * 4 / 3), int(H * 0.72)),
}


class Refused(Exception):
    """An input the video cannot be made from without lowering its quality."""


# ---- Pure part: no Pillow, no ffmpeg ----------------------------------------------------


def ease(p):
    return 0.5 - 0.5 * math.cos(math.pi * max(0.0, min(1.0, p)))


def parse_scene(text):
    scene = {}
    for part in text.split(","):
        key, sep, value = part.partition("=")
        if not sep or key not in ("device", "src", "bar", "span") or not value or key in scene:
            raise Refused(f"scene {text!r}: cannot read {part!r}")
        scene[key] = value
    if scene.get("device") not in VIEWPORT or "src" not in scene:
        raise Refused(f"scene {text!r}: needs src and device ({', '.join(VIEWPORT)})")
    if "span" in scene:
        start, _, end = scene["span"].partition("-")
        try:
            scene["span"] = (float(start), float(end))
        except ValueError:
            raise Refused(f"scene {text!r}: span is start-end in seconds") from None
        if not 0 <= scene["span"][0] < scene["span"][1]:
            raise Refused(f"scene {text!r}: span ends before it starts")
    return scene


def fit(width, height, box, is_video, shrink):
    """Viewport size and scale for a screen. Never above 1: a small screen is refused, or gets
    a smaller device with `shrink`."""
    box_w, box_h = box
    scale = min(box_w / width, box_h / height) if is_video else box_w / width
    if scale > 1:
        if not shrink:
            raise Refused(
                f"the screen is {width}x{height} px and the device needs it {scale:.2f} times larger. "
                "Export it at 2x or more, or accept a smaller device with --shrink"
            )
        scale = 1.0
    if is_video:
        return round(width * scale), round(height * scale), scale
    view_w = round(width * scale)
    return view_w, round(box_h * view_w / box_w), scale


def scroll(travel):
    """Seconds of the scroll and the distance it covers. A very long page is cut short, not
    scrolled faster than a person can read."""
    seconds = min(travel / SPEED, MAX_SCROLL)
    return seconds, round(seconds * SPEED)


def scroll_offset(t, seconds, travel):
    """Top of the visible part at `t`. It never goes back up."""
    return round(travel * ease((t - HOLD_TOP) / seconds)) if seconds else 0


def seam_verdict(diffs, seam):
    """`diffs`: difference between each frame and the next. The loop is continuous when going
    from the last frame to the first changes no more than the video itself does."""
    return seam <= max(diffs, default=0.0)


# ---- Drawing ----------------------------------------------------------------------------


def frame_of(device, view_w, view_h):
    """The device around a viewport: image, screen mask and the screen's place in it."""
    from PIL import Image, ImageDraw

    s = 3  # drawn larger, then reduced, for smooth edges
    if device == "browser":
        left, top = 0, max(int(view_w * 0.035), 26)
        body = (view_w, view_h + top)
        body_r, view_r, color = max(int(view_w * 0.012), 8), 0, (232, 233, 237, 255)
    else:
        left = top = int(min(view_w, view_h) * 0.045)
        body = (view_w + 2 * left, view_h + 2 * top)
        body_r = int(min(body) * (0.14 if device == "phone" else 0.07))
        view_r = int(min(view_w, view_h) * (0.12 if device == "phone" else 0.02))
        color = (24, 24, 27, 255)
    img = Image.new("RGBA", (body[0] * s, body[1] * s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([0, 0, body[0] * s - 1, body[1] * s - 1], body_r * s, fill=color)
    if device == "browser":
        for i in range(3):
            x, y, r = int(top * (0.62 + 0.55 * i)) * s, top * s // 2, int(top * 0.17) * s
            draw.ellipse([x - r, y - r, x + r, y + r], fill=(200, 202, 208, 255))
    hole = [left * s, top * s, (left + view_w) * s - 1, (top + view_h) * s - 1]
    draw.rounded_rectangle(hole, view_r * s, fill=(0, 0, 0, 0))
    mask = Image.new("L", (view_w * s, view_h * s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, view_w * s - 1, view_h * s - 1], view_r * s, fill=255)
    return img.resize(body, Image.LANCZOS), mask.resize((view_w, view_h), Image.LANCZOS), left, top


def shadow_of(frame, x, y):
    from PIL import Image, ImageFilter

    alpha = Image.new("L", (W, H), 0)
    alpha.paste(frame.split()[3].point(lambda a: 120 if a else 0), (x, y + 18))
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 255))
    shadow.putalpha(alpha.filter(ImageFilter.GaussianBlur(28)))
    return shadow


def extract(path, folder, span=None, width=None):
    """The frames of a video as PNG files, at the output rate."""
    os.makedirs(folder)
    cut = ["-ss", str(span[0]), "-t", str(span[1] - span[0])] if span else []
    size = f",scale={width}:-2" if width else ""
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", *cut, "-i", path, "-vf", f"fps={FPS}{size}", f"{folder}/%05d.png"],
        check=True,
    )
    files = [os.path.join(folder, f) for f in sorted(os.listdir(folder))]
    if not files:
        raise Refused(f"{path}: no frames in that span")
    return files


class Scene:
    def __init__(self, spec, tmp, shrink):
        from PIL import Image

        src, self.bar, self.frames = spec["src"], None, None
        if src.lower().endswith(VIDEO):
            self.frames = extract(src, os.path.join(tmp, "screen"), spec.get("span"))
            with Image.open(self.frames[0]) as first:
                size = first.size
        else:
            still = Image.open(src).convert("RGB")
            size = still.size
        self.w, self.h, k = fit(*size, VIEWPORT[spec["device"]], self.frames is not None, shrink)
        if self.frames:
            self.seconds, self.travel = 0.0, 0
            self.rest = len(self.frames) / FPS + HOLD_RECORDING
        else:
            self.still = still.resize((self.w, round(still.height * k)), Image.LANCZOS)
            self.seconds, self.travel = scroll(max(self.still.height - self.h, 0))
            self.rest = HOLD_TOP + self.seconds + HOLD_END if self.travel else HOLD_STILL
            if "bar" in spec:
                bar = Image.open(spec["bar"]).convert("RGB")
                self.bar = bar.resize((self.w, round(bar.height * self.w / bar.width)), Image.LANCZOS)
        self.frame, self.mask, left, top = frame_of(spec["device"], self.w, self.h)
        self.x, self.y = (W - self.frame.width) // 2, (H - self.frame.height) // 2
        self.at = (self.x + left, self.y + top)
        self.shadow = shadow_of(self.frame, self.x, self.y)

    def screen(self, t):
        from PIL import Image

        if self.frames:
            image = Image.open(self.frames[min(int(t * FPS), len(self.frames) - 1)]).convert("RGB")
            return image.resize((self.w, self.h), Image.LANCZOS)
        y = scroll_offset(t, self.seconds, self.travel)
        below = self.still.getpixel((0, self.still.height - 1))  # Under a still shorter than the device.
        view = Image.new("RGB", (self.w, self.h), below)
        view.paste(self.still.crop((0, y, self.w, min(y + self.h, self.still.height))))
        if self.bar:
            view.paste(self.bar, (0, self.h - self.bar.height))
        return view

    def layer(self, t):
        layer = self.shadow.copy()
        layer.paste(self.screen(t), self.at, self.mask)
        layer.alpha_composite(self.frame, (self.x, self.y))
        return layer


class Art:
    """The project's own illustration loop, large and dimmed behind the device."""

    def __init__(self, path, tmp, background, strength):
        self.size, self.background, self.strength = int(H * 1.15), background, strength
        self.lottie = self.files = None
        if path.lower().endswith(".json"):
            from rlottie_python import LottieAnimation

            self.lottie = LottieAnimation.from_file(path)
        else:
            self.files = extract(path, os.path.join(tmp, "art"), width=self.size)

    def paint(self, canvas, side, clock, shift, visible):
        from PIL import Image

        if self.lottie:
            frame = int(clock * self.lottie.lottie_animation_get_framerate())
            frame %= self.lottie.lottie_animation_get_totalframe()
            art = self.lottie.render_pillow_frame(frame_num=frame, width=self.size, height=self.size)
        else:
            art = Image.open(self.files[int(round(clock * FPS)) % len(self.files)]).convert("RGBA")
        alpha = art.split()[3].point(lambda a: int(a * visible))
        art = Image.blend(Image.new("RGBA", art.size, self.background), art, self.strength)
        art.putalpha(alpha)
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        layer.paste(art, ((W - art.width) // 2 + side * int(W * 0.30) - shift, (H - art.height) // 2 + int(H * 0.08)))
        canvas.alpha_composite(layer)


def video_frames(scenes, base, arts, loop):
    """Every frame in order. `cut`: the last scene ends and the video starts again at the top.
    `push`: each device is pushed out by the next one, and the last by the first."""

    def paint_art(canvas, index, clock, shift, visible):
        if arts:
            arts[index % len(arts)].paint(canvas, 1 if index % 2 == 0 else -1, clock, shift, visible)

    for i, scene in enumerate(scenes):
        for j in range(round(scene.rest * FPS)):
            canvas = base.copy()
            paint_art(canvas, i, PUSH + j / FPS, 0, 1)
            canvas.alpha_composite(scene.layer(j / FPS))
            yield canvas
        if loop == "cut" and i == len(scenes) - 1:
            return
        after = (i + 1) % len(scenes)
        leaving, coming = scene.layer(scene.rest), scenes[after].layer(0)
        steps = round(PUSH * FPS)
        for j in range(steps):
            p = ease((j + 1) / steps)
            canvas = base.copy()
            paint_art(canvas, i, PUSH + scene.rest + j / FPS, round(W * p * PARALLAX), 1 - p)
            paint_art(canvas, after, j / FPS, round(W * (p - 1) * PARALLAX), p)
            dx = round(W * p)
            if dx < W:
                canvas.alpha_composite(leaving.crop((dx, 0, W, H)), (0, 0))
            if dx > 0:
                canvas.alpha_composite(coming.crop((0, 0, dx, H)), (W - dx, 0))
            yield canvas


def render(args):
    from PIL import Image

    specs = [parse_scene(s) for s in args.scene]
    loop = args.loop or ("push" if len(specs) > 1 else "cut")
    base = Image.new("RGBA", (W, H), args.bg)
    if args.bg_image:
        image = Image.open(args.bg_image).convert("RGBA")
        base.alpha_composite(image.resize((W, H), Image.LANCZOS))
    tmp = tempfile.mkdtemp(prefix="mockup-")
    try:
        # One folder per input: two scenes may use the same file.
        scenes = [Scene(s, os.path.join(tmp, f"scene{i}"), args.shrink) for i, s in enumerate(specs)]
        arts = [Art(p, os.path.join(tmp, f"art{i}"), args.bg, args.art_strength) for i, p in enumerate(args.art)]
        encoder = subprocess.Popen(
            ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS),
             "-i", "-", "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p", "-crf", str(args.crf),
             "-preset", "slow", "-movflags", "+faststart", "-an", args.out],
            stdin=subprocess.PIPE,
        )
        count = 0
        for canvas in video_frames(scenes, base, arts, loop):
            picture = canvas.convert("RGB")
            if count == 0:
                picture.save(os.path.splitext(args.out)[0] + "-poster.webp", quality=88)
            encoder.stdin.write(picture.tobytes())
            count += 1
        encoder.stdin.close()
        if encoder.wait() != 0:
            raise Refused("ffmpeg could not write the video")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    size = os.path.getsize(args.out) // 1024
    print(f"{args.out}: {len(scenes)} scene(s), loop {loop}, {count / FPS:.1f} s, {size} KB")


def seam(args):
    """Mean difference per pixel, 0 to 255, on small grey frames."""
    w, h = 160, 90
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", args.video, "-vf", f"scale={w}:{h},format=gray", "-f", "rawvideo", "-"],
        check=True, stdout=subprocess.PIPE,
    ).stdout
    frames = [raw[i : i + w * h] for i in range(0, len(raw) - w * h + 1, w * h)]
    if len(frames) < 2:
        raise Refused(f"{args.video}: fewer than two frames")

    def diff(a, b):
        return sum(abs(x - y) for x, y in zip(a, b)) / (w * h)

    diffs = [diff(a, b) for a, b in zip(frames, frames[1:])]
    value = diff(frames[-1], frames[0])
    good = seam_verdict(diffs, value)
    print(f"last to first frame: {value:.2f}; largest change inside the video: {max(diffs):.2f}; "
          + ("continuous" if good else "a cut (expected with --loop cut)"))
    return 0 if good else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    r = commands.add_parser("render", help="make the video and its poster")
    r.add_argument("out")
    r.add_argument("--scene", action="append", required=True, metavar="device=...,src=...")
    r.add_argument("--loop", choices=["push", "cut"], help="default: push with several scenes, cut with one")
    r.add_argument("--shrink", action="store_true", help="a small screen gets a smaller device instead of an error")
    r.add_argument("--bg", default="#111114", help="background colour")
    r.add_argument("--bg-image", help="background picture, 16:9")
    r.add_argument("--art", action="append", default=[], help="Lottie JSON or video loop behind the devices, one per scene")
    r.add_argument("--art-strength", type=float, default=0.5, help="0 (background only) to 1")
    r.add_argument("--crf", type=int, default=24, help="lower is better and larger")
    s = commands.add_parser("seam", help="measure the loop of a video")
    s.add_argument("video")
    args = parser.parse_args(argv)
    try:
        return (render(args) or 0) if args.command == "render" else seam(args)
    except (Refused, FileNotFoundError) as err:
        print(f"mockup: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
