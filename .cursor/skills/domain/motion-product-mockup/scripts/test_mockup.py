#!/usr/bin/env python3
"""python3 test_mockup.py. The rendering tests need Pillow and ffmpeg and are skipped without."""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import credit_guard  # noqa: E402
import mockup  # noqa: E402

CAN_RENDER = importlib.util.find_spec("PIL") is not None and shutil.which("ffmpeg") is not None


class Rules(unittest.TestCase):
    def test_a_screen_is_never_enlarged(self):
        box = mockup.VIEWPORT["phone"]
        with self.assertRaisesRegex(mockup.Refused, "times larger"):
            mockup.fit(box[0] - 1, 4000, box, False, False)
        self.assertEqual(mockup.fit(200, 4000, box, False, True)[2], 1.0)
        for width in (box[0], box[0] * 2, 5000):
            self.assertLessEqual(mockup.fit(width, 4000, box, False, False)[2], 1.0)
        with self.assertRaises(mockup.Refused):
            mockup.fit(640, 360, mockup.VIEWPORT["browser"], True, False)

    def test_the_scroll_only_goes_down(self):
        seconds, travel = mockup.scroll(1000)
        rest = mockup.HOLD_TOP + seconds + mockup.HOLD_END
        offsets = [mockup.scroll_offset(i / 30, seconds, travel) for i in range(round(rest * 30))]
        self.assertEqual((offsets[0], offsets[-1]), (0, travel))
        self.assertEqual(offsets, sorted(offsets))

    def test_a_long_page_is_cut_short_not_sped_up(self):
        seconds, travel = mockup.scroll(50_000)
        self.assertEqual(seconds, mockup.MAX_SCROLL)
        self.assertLessEqual(travel / seconds, mockup.SPEED)

    def test_scene_text(self):
        self.assertEqual(
            mockup.parse_scene("device=phone,src=a.mp4,span=2-6.5"),
            {"device": "phone", "src": "a.mp4", "span": (2.0, 6.5)},
        )
        for bad in ("phone:a.png", "device=watch,src=a.png", "device=phone", "device=phone,src=a.mp4,span=6-2"):
            with self.assertRaises(mockup.Refused, msg=bad):
                mockup.parse_scene(bad)


class Credits(unittest.TestCase):
    def test_guard(self):
        self.assertIsNone(credit_guard.decide(640, 20, 100, 150))
        self.assertIsNone(credit_guard.decide(20, 20, "off"))
        self.assertIn("not known", credit_guard.decide(640, 20, None))
        self.assertIn("not known", credit_guard.decide(640, 0, "off"))
        self.assertIn("floor", credit_guard.decide(160, 20, 0, 150))

    def test_a_reload_above_the_own_floor_stops_the_request(self):
        self.assertIn("buys more", credit_guard.decide(1015, 20, 1000, 150))
        self.assertIn("buys more", credit_guard.decide(1020, 20, 1000, 150))

    def test_exit_codes(self):
        self.assertEqual(credit_guard.main(["--balance", "9", "--cost", "1", "--reload-below", "off"]), 0)
        self.assertEqual(credit_guard.main(["--balance", "9", "--cost", "1"]), 3)


@unittest.skipUnless(CAN_RENDER, "needs Pillow and ffmpeg")
class Render(unittest.TestCase):
    def setUp(self):
        from PIL import Image, ImageDraw

        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        for name, size in (("page.png", (1600, 2000)), ("app.png", (800, 2400))):
            image = Image.new("RGB", size, "#f4f4f5")
            draw = ImageDraw.Draw(image)
            for i in range(size[1] // 200):
                draw.rectangle([60, i * 200 + 40, size[0] - 60, i * 200 + 160], fill=(40 + i * 15, 90, 200 - i * 10))
            image.save(os.path.join(self.dir, name))

    def path(self, name):
        return os.path.join(self.dir, name)

    def seam(self, name):
        return mockup.main(["seam", self.path(name)])

    def test_push_loops_without_a_jump_and_cut_is_a_cut(self):
        page, app = (f"device={d},src={self.path(f)}" for d, f in (("browser", "page.png"), ("phone", "app.png")))
        self.assertEqual(mockup.main(["render", self.path("two.mp4"), "--scene", page, "--scene", app, "--crf", "30"]), 0)
        self.assertEqual(self.seam("two.mp4"), 0)
        self.assertTrue(os.path.getsize(self.path("two-poster.webp")))
        self.assertEqual(mockup.main(["render", self.path("one.mp4"), "--scene", app, "--crf", "30"]), 0)
        self.assertEqual(self.seam("one.mp4"), 1)

    def test_a_recording_plays_in_the_device(self):
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=1600x900:d=2:r=30", self.path("rec.mp4")], check=True)
        scene = f"device=browser,src={self.path('rec.mp4')},span=0.5-1.0"
        self.assertEqual(mockup.main(["render", self.path("rec-out.mp4"), "--scene", scene, "--crf", "30"]), 0)

    def test_a_small_screen_writes_no_video(self):
        from PIL import Image

        Image.new("RGB", (320, 1200)).save(self.path("small.png"))
        scene = f"device=phone,src={self.path('small.png')}"
        self.assertEqual(mockup.main(["render", self.path("no.mp4"), "--scene", scene]), 2)
        self.assertFalse(os.path.exists(self.path("no.mp4")))


if __name__ == "__main__":
    unittest.main()
