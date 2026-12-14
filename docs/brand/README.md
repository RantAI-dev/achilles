# RantAI Achilles brand kit

Open `index.html` in a browser from a clone of this repository. It needs no server and no build.

- `logo/`: the logo with and without the name, and the app tile. The favicon and app icons are in `apps/web/public/`.
- `character/`: 18 shapes of the Achilles character, each as `-light.svg` and `-dark.svg`.
- `morph.js`: the animation on this page only. The app does not load it.

## Rules

- The face is the resting shape. The character changes shape only when something happens.
- Every shape is the same three strokes: one ring and two eyes. They bend into each other; they never fade.
- The ring is `#5CB6F9`. The eyes are `#050A30` on light and white on dark.
- There is no fill behind the face, and the two colours never touch.
- With reduced motion, show the finished shape at once.
- Use the files as they are. Do not redraw or stretch them.
