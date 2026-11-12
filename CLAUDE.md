# Tracking project

A single-page web application for experimenting with computer vision tracking algorithms.

## Application requirements

- Make this project a simple single-page web application.
- Use vanilla javascript.

## Workflow requirements

- Assume others are working on this repository, so always get a fresh copy of the "main" branch as the source of truth for new work and new PRs.
- After a new batch of work, create a new PR into the "main" branch for this work.
- Never update old PRs after they have been merged.
- Allow the human user to review each new PR and merge it manually.
- The main branch is deployed to a github pages site. Note this URL with each PR.

## Testing and deploy (how the owner works)

- Never open `index.html` in Claude's built-in browser. The owner will not grant it camera access and tests everything in Safari via the Netlify link. `file://` also fails (Safari denies camera outside https/localhost).
- Verify without the page: run the real `script.js` in Node with stubbed browser APIs (a vm harness), test pure logic with Node, and use throwaway pages outside the project folder for library checks (MediaPipe, zxing on real photos). Say clearly what could not be tested (camera, audio, real-world feel) and ask the owner to check it in Safari.
- Flow: feature branch, then PR into `main`. The owner merges (or asks Claude to when they say "let's deploy"). Netlify auto-deploys `main`.

## Design decisions the code does not explain

The project recreates the ArUcoTUI paper (TEI '26, DOI 10.1145/3731459.3779317): a laptop screen laid flat, an iPhone (Continuity Camera, Safari) overhead, tracked QR "characters" on the screen.

- 4 ArUco markers (js-aruco2) at the screen corners calibrate a camera-to-screen homography every frame. Tokens stay QR (zxing-wasm) so they can carry data. jsQR and QR corner markers were dropped because they were unreliable overhead and at angles. Raising the Hamming tolerance and a global Otsu threshold did not help against glare. Reads up to 2 squares off are trusted (ARUCO_MIP_36h12 codes differ in at least 12, and the C922 webcam routinely misreads 1 or 2); further off is ignored.
- Characters: QR text `object-a` is JuJu (red hologram halo), `phone` is 雨轩 (white hologram halo). They can also be printed ArUco markers from the corners' dictionary (id 4 JuJu, id 5 雨轩, printable from `print-tags.html` at 1 inch), which read more reliably overhead; both kinds feed the same tracking. Chinese and English are spoken as separate utterances so each uses the right voice.
- Announcements: the name alone only after 3s or more of absence (detection flickers, and speechSynthesis queues every call), and "are besties" once when bestie mode starts.
- Do not reintroduce short cooldowns or per-frame announcements, and do not swap detectors without re-checking the overhead-camera case.
- Only codes with some part inside the outer edges of the corner markers count. The camera also sees the table around the laptop, and tokens resting there used to trigger features. Off-monitor codes are filtered out before tracking, so every feature ignores them. No character on the monitor means waiting mode.
- Position and movement (a class assignment: prepositions of place and movement). Into / out of the monitor opens and closes the halo; facing each other (each tag's head is its bottom edge, where the name is printed) opens a glowing path between their heads and builds a glow as they get closer, which becomes bestie mode when adjacent; turning away drains it. Adjacent means centers under two code widths apart: no room for another token between them.
- Visual style is whimsical: soft radial glows, gradients and rainbow hologram shimmer, a rounded font (Fredoka), and no outlined rings, dashes or hard-edged strokes. The owner rejected thin line halos and a dark dashed road as ugly.
- Backgrounds are painted on a canvas at load and switched with the B key or the island button (remembered across reloads): a natural grass meadow (plain black looked too dark, and flat stripes looked like a football pitch) and a sandy island in a blue ocean. This is the start of choosing between maps, Mario Kart style. The three lands (doing great / alright / need help), their spoken announcements, the need help poison aura and hand pointing ("who is in <land>") were removed along with the map. An earlier treadmill (the world scrolled when a character stood at the screen's rim) was removed to make room for choosing between several maps, Mario Kart style.
- Facing has a wider release angle (40° vs 30° to start) and a 500 ms grace, and bestie mode has a release distance and an 800 ms grace, so both are announced or drawn once rather than flickering.
