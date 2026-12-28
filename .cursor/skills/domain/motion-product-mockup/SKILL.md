---
name: motion-product-mockup
description: "Make a short looping video of real product screens inside device mockups (browser, phone, tablet) for a case study, a landing page or a social post. Use when someone asks for a product video, a scrolling mockup, an app demo loop or motion for a portfolio. Local and free; not for generative video."
version: 0.1.0
category: domain
---

# Product mockup video

Shows the product itself: real screens, in a device, moving the way a person uses them. `scripts/mockup.py` makes the video with Pillow and ffmpeg. It uses no AI and no network, and the same input gives the same frames.

## Rules

1. **Screens of the product.** No illustration of an interface, no logo animation, no zoom without a reason.
2. **Never enlarge a screen.** The tool refuses. Export the screen again at 2x or more. `--shrink` draws a smaller device instead; use it only when no larger export exists.
3. **The loop has no jump.** Several scenes push each other out and the last is pushed out by the first. One scene goes back to the top with a cut. It never scrolls back up.
4. **Interface work is recorded, not generated.** To show a flow, build it as a page or open the prototype, record the screen, and use the recording as a scene. A generated video changes the interface it should show.
5. **Generated images and video are for concepts only**, and each paid request follows "Paid generation" below.
6. **Background art stays behind.** Use the project's own illustration, dimmed. One subject per scene: the device.

## Steps

1. Agree on one to three screens and one device for each. Three is a good film; more is a tour.
2. Get the screens (next section). Check each for personal data, test names, tokens in the address bar and names of clients. Replace them before the render, not in the video.
3. Render, then measure the loop:

   ```bash
   python3 scripts/mockup.py render film.mp4 --bg "#e9e9f2" \
     --scene device=browser,src=home.png \
     --scene device=phone,src=list.png,bar=tab-bar.png \
     --scene device=tablet,src=flow.mp4,span=2.0-6.5
   python3 scripts/mockup.py seam film.mp4
   ```

4. Look at the frames yourself, for example `ffmpeg -i film.mp4 -vf "select='not(mod(n,40))',scale=480:-1,tile=4x3" -frames:v 1 sheet.png`. A good number is not a good video.
5. Show the video to the person who asked. Keep the poster (`film-poster.webp`, the first frame) for the page.

## Options

| Option | Use |
|---|---|
| `--scene device=,src=,bar=,span=` | One scene. `bar`: a bar that stays while the screen scrolls. `span`: seconds of a recording |
| `--loop push` or `cut` | Default: `push` with several scenes, `cut` with one |
| `--bg`, `--bg-image` | Colour or 16:9 picture behind the devices |
| `--art` | Lottie JSON or video loop behind the device, one per scene. A video without transparency shows as a square, so prefer Lottie. Needs `pip install rlottie-python` |
| `--art-strength` | 0 to 1, default 0.5 |

Output: 1920x1080, 30 fps, H.264, no sound. A page that is very long is cut short instead of scrolled too fast to read.

**Loop check.** `seam` compares the last frame with the first and with the largest change between two neighbouring frames. Exit 0: continuous. Exit 1: a cut, which is right only for `--loop cut`.

## Getting the screens

- **A web page:** a full-page capture at device scale 2, with any browser automation tool the project has.
- **Figma:** `GET https://api.figma.com/v1/images/<file key>?ids=<node ids>&format=png&scale=2`, with the token in the `X-Figma-Token` header and the `file_content:read` scope. Figma scales a picture above 32 megapixels down, so export a long page in parts or accept the size it gives; the tool refuses it when it is too small ([Figma documentation](https://developers.figma.com/docs/rest-api/file-endpoints/)).
- **An app:** a capture on the device or simulator at its native size. Capture the tab bar alone for `bar=`.

Read a token from the environment. Never print it, put it in a command line that is logged, or write it to a file of the project.

## Paid generation

Only when the person asked for a concept image or video and said yes to the cost of this batch. Before **each** request:

1. Read the credit balance from the provider and the cost of the request from its current price page.
2. Ask the person for the balance at which the account buys credits by itself. They read it in the billing settings. For Runway, `GET /v1/organization` returns `creditBalance`. Its API reference has no endpoint that returns the current threshold; only audit log entries have a "Recharge below" field (read on 2026-12-26).
3. Run the guard. Send the request only on exit 0:

   ```bash
   python3 scripts/credit_guard.py --balance 640 --cost 20 --reload-below 100 --floor 150
   ```

Without a known threshold the guard stops. A floor of your own does not protect the account: an automatic purchase can fire above it.

## Tests

`python3 scripts/test_mockup.py`. The rules run everywhere; the rendering tests need Pillow and ffmpeg.
