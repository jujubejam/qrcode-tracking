const video = document.getElementById('webcam');
const cameraSelect = document.getElementById('cameraSelect');
const focusStatusEl = document.getElementById('focusStatus');
const stage = document.getElementById('stage');
const stageCtx = stage.getContext('2d');
const detectedCodesEl = document.getElementById('detectedCodes');

// Script errors show on the page in debug mode, since Safari otherwise only
// reports them in its developer tools.
const errorLogEl = document.getElementById('errorLog');
function showError(message) {
  errorLogEl.textContent = `Error: ${message}`;
}
window.addEventListener('error', (event) => showError(event.message));
window.addEventListener('unhandledrejection', (event) => showError(event.reason?.message || event.reason));

// Only these specific physical tokens get a halo; any other code is
// tracked (for calibration/detection purposes) but shows nothing. Each halo
// is a hologram: a soft glow in the character's own color (`glow`, as
// hue / saturation / lightness), with a shimmer of `sheen` hues drifting
// through it. JuJu's is red with pink, coral and violet; 雨轩's is pearly
// white with a pastel rainbow.
const HALO_STYLES_BY_DATA = {
  'object-a': { glow: [352, 95, 62], sheen: [345, 10, 320, 30, 290, 0] },
  phone: { glow: [210, 40, 96], sheen: [0, 45, 120, 180, 225, 285] },
};

// Rounded and friendly, for names and labels drawn on the stage.
const STAGE_FONT = '"Fredoka", ui-rounded, "SF Pro Rounded", system-ui, sans-serif';

// Human-readable names for the same recognized characters, used for the
// on-screen nameplate and the spoken announcements.
const CHARACTER_NAMES = {
  'object-a': 'JuJu',
  phone: '雨轩',
};

function hasCJK(text) {
  return /[一-鿿]/.test(text);
}

// Speaks one utterance, auto-detecting a Chinese voice for CJK text so it's
// pronounced correctly rather than mangled by an English voice. Consecutive
// speak() calls are queued by the browser and play back-to-back, which is
// used to mix a CJK name with an English phrase in a single announcement
// (see speakParts) without either part being read in the wrong voice.
function speak(text) {
  if (!('speechSynthesis' in window)) {
    return;
  }

  const utterance = new SpeechSynthesisUtterance(text);
  if (hasCJK(text)) {
    utterance.lang = 'zh-CN';
  }
  speechSynthesis.speak(utterance);
}

// Speaks a sentence assembled from separate parts, merging neighbors of the
// same script into one utterance so e.g. ["JuJu", "and", "雨轩", "are
// besties"] becomes "JuJu and" (English) -> "雨轩" (Chinese) -> "are besties"
// (English), each in the right voice with as few pauses as possible.
function speakParts(parts) {
  const groups = [];
  for (const part of parts) {
    const cjk = hasCJK(part);
    const last = groups[groups.length - 1];
    if (last && last.cjk === cjk) {
      last.text += ` ${part}`;
    } else {
      groups.push({ text: part, cjk });
    }
  }
  groups.forEach((group) => speak(group.text));
}

// A character counts as having left the camera's view once it hasn't been
// seen for this long. That's longer than any brief detection flicker (the
// code dropping out of trackedTokens for just over TOKEN_PERSISTENCE_MS,
// then reappearing), which would otherwise look identical to leaving and
// coming back. A character that comes back after this long is announced by
// name again (re-announcing on every flicker piles up in speechSynthesis's
// queue and keeps playing after the token is gone).
const LEFT_SCREEN_AFTER_MS = 3000;
const lastSeenAt = new Map();

// Reads a character's name aloud when its portal first appears (see the
// isNewSighting check in updateTrackedTokens).
function announceCharacter(data) {
  const name = CHARACTER_NAMES[data];
  if (name) {
    speak(name);
  }
}

// readBarcodes() fetches and instantiates the wasm module lazily on its
// first call, which would otherwise stall the very first real frame.
// Kicking that off immediately on load means it's ready well before the
// camera stream and first video frame are. Wrapped defensively: if this
// library fails to load or init for any reason, that must never be able to
// block camera access (an unrelated, more important concern) by throwing
// an uncaught error here.
try {
  ZXingWASM.prepareZXingModule({ fireImmediately: true });
} catch (error) {
  console.error('Failed to initialize zxing-wasm:', error);
}

let sampleCanvas;
let sampleCtx;
let tickLoopStarted = false;
let latestDetections = [];

// Token QR scanning runs on a downscaled copy of the frame rather than the
// full capture resolution, purely to cut the number of pixels zxing-wasm
// has to examine per frame. Corner-marker (ArUco) detection is unrelated
// and still runs on the full-resolution frame, unchanged.
const DETECTION_MAX_WIDTH = 1280;
let detectionCanvas;
let detectionCtx;
let detectionScale = 1;

// readBarcodes() is async and, per frame, meaningfully slower than a
// synchronous call — awaiting it inline in the render loop would stall
// rendering. Instead it's kicked off without blocking tick(), and this
// flag stops a new scan from starting while one is still in flight (so a
// slow frame can't pile up a backlog of overlapping scans).
let detectionInFlight = false;

// Rolling once-a-second readout of how often a scan actually decodes
// something, to distinguish "detection is genuinely unreliable right now"
// from other causes of a missing portal.
let scansThisWindow = 0;
let successesThisWindow = 0;
let statsWindowStart = performance.now();
const detectionRateEl = document.getElementById('detectionRate');

function recordScanResult(succeeded) {
  scansThisWindow += 1;
  if (succeeded) {
    successesThisWindow += 1;
  }

  const now = performance.now();
  if (now - statsWindowStart >= 1000) {
    detectionRateEl.textContent = `Decode rate: ${successesThisWindow}/${scansThisWindow} frames/sec`;
    scansThisWindow = 0;
    successesThisWindow = 0;
    statsWindowStart = now;
  }
}

// Decoded data is matched exactly, so incidental whitespace or casing from
// however a code was generated (e.g. "Phone " vs "phone") would otherwise
// silently fail to match anything in HALO_STYLES_BY_DATA.
function normalizeData(data) {
  return (data || '').trim().toLowerCase();
}

// A code missing from one frame's scan (motion blur, a brief bad decode,
// etc.) shouldn't make its portal flicker off. Each detected code's last
// known location is kept for a grace period after it stops being seen, and
// only dropped once that expires.
const TOKEN_PERSISTENCE_MS = 400;
const trackedTokens = new Map();

function updateTrackedTokens(detections) {
  const now = performance.now();

  for (const detection of detections) {
    const data = normalizeData(detection.data);
    const isNewSighting = !trackedTokens.has(data);
    const absentMs = now - (lastSeenAt.get(data) ?? -Infinity);
    trackedTokens.set(data, { data, location: detection.location, lastSeen: now });
    lastSeenAt.set(data, now);

    if (isNewSighting && absentMs >= LEFT_SCREEN_AFTER_MS) {
      announceCharacter(data);
    }
  }

  for (const [data, token] of trackedTokens) {
    if (now - token.lastSeen > TOKEN_PERSISTENCE_MS) {
      trackedTokens.delete(data);
    }
  }

  detectedCodesEl.textContent = trackedTokens.size
    ? `Seen: ${[...trackedTokens.keys()].map((data) => `"${data}"`).join(', ')}`
    : '';
}

// Maps a point in the camera's pixel space onto the screen's pixel space, so
// a code's position as seen from above corresponds to where it physically
// sits on the display. Recomputed continuously; see updateHomography().
let homography = null;

// Fixed ArUco markers rendered at the four known screen corners. ArUco
// markers are built for exactly this: tracking-camera detection at odd
// angles, distances and lighting, which QR codes (tuned for someone holding
// a phone up close) are much less reliable at, especially stuck in the
// corner of a frame. Detecting all four in a frame gives four (camera
// position, screen position) correspondences, enough to (re)solve the
// homography, so calibration stays correct even if the camera or screen
// moves. Physical tokens placed on the display can be QR codes (see
// scanForQRCodes) or ArUco markers (see trackArucoCharacters).
const CORNER_MARKERS = [
  { element: document.getElementById('cornerTL'), id: 0 },
  { element: document.getElementById('cornerTR'), id: 1 },
  { element: document.getElementById('cornerBR'), id: 2 },
  { element: document.getElementById('cornerBL'), id: 3 },
];

const arDictionary = new AR.Dictionary('ARUCO_MIP_36h12');
const arDetector = new AR.Detector();

for (const marker of CORNER_MARKERS) {
  marker.element.innerHTML = arDictionary.generateSVG(marker.id);
}

// Debug tools are hidden unless switched on with the ladybug button or the D
// key. The choice is remembered across reloads.
const DEBUG_STORAGE_KEY = 'debug';
const debugToggle = document.getElementById('debugToggle');

function setDebug(on) {
  document.body.classList.toggle('debug', on);
  debugToggle.setAttribute('aria-pressed', String(on));
  try {
    localStorage.setItem(DEBUG_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // Storage blocked: it just won't survive a reload.
  }
}

debugToggle.addEventListener('click', () => {
  setDebug(!document.body.classList.contains('debug'));
});

window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.target.tagName === 'SELECT') {
    return;
  }
  const key = event.key.toLowerCase();
  if (key === 'd') {
    setDebug(!document.body.classList.contains('debug'));
  } else if (key === 'b') {
    nextBackground();
  }
});

try {
  setDebug(localStorage.getItem(DEBUG_STORAGE_KEY) === '1');
} catch {
  setDebug(false);
}

function videoConstraints(deviceId) {
  return {
    video: {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    },
    audio: false,
  };
}

let currentStream;

// The chosen camera (iPhone or webcam) is remembered across reloads, so the
// page doesn't fall back to whichever camera Safari picks by default.
const CAMERA_STORAGE_KEY = 'cameraDeviceId';

function savedCameraId() {
  try {
    return localStorage.getItem(CAMERA_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveCameraId(deviceId) {
  try {
    localStorage.setItem(CAMERA_STORAGE_KEY, deviceId);
  } catch {
    // Storage blocked: the choice just won't survive a reload.
  }
}

async function startStream(deviceId) {
  if (currentStream) {
    currentStream.getTracks().forEach((track) => track.stop());
  }

  currentStream = await navigator.mediaDevices.getUserMedia(videoConstraints(deviceId));
  video.srcObject = currentStream;
  lockFocus(currentStream.getVideoTracks()[0]);
}

// A webcam that keeps refocusing blurs the corner markers every time it
// hunts. Where the browser exposes focus control, let the camera focus once
// on the screen, then hold that focus. Many browsers (Safari on a Mac
// included) don't expose it, and the readout says so.
const FOCUS_SETTLE_MS = 2500;

async function lockFocus(track) {
  const modes = track?.getCapabilities?.().focusMode || [];
  if (modes.includes('manual')) {
    focusStatusEl.textContent = 'focus: settling…';
    await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS));
    if (track.readyState !== 'live') {
      return;
    }
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'manual' }] });
      focusStatusEl.textContent = 'focus: locked';
      return;
    } catch (error) {
      console.warn('Unable to lock focus:', error);
    }
  } else if (modes.includes('single-shot')) {
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
      focusStatusEl.textContent = 'focus: locked';
      return;
    } catch (error) {
      console.warn('Unable to lock focus:', error);
    }
  }
  focusStatusEl.textContent = 'focus: auto (browser has no focus control)';
}

async function populateCameraOptions() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cameras = devices.filter((device) => device.kind === 'videoinput');

  cameraSelect.innerHTML = '';
  for (const camera of cameras) {
    const option = document.createElement('option');
    option.value = camera.deviceId;
    option.textContent = camera.label || `Camera ${cameraSelect.length + 1}`;
    cameraSelect.appendChild(option);
  }

  cameraSelect.value = currentStream.getVideoTracks()[0]?.getSettings().deviceId;
}

cameraSelect.addEventListener('change', () => {
  saveCameraId(cameraSelect.value);
  startStream(cameraSelect.value);
});

// A webcam plugged in (or an iPhone coming into range) after the page loaded
// shows up in the list without a reload.
navigator.mediaDevices.addEventListener('devicechange', () => {
  if (currentStream) {
    populateCameraOptions();
  }
});

// Falls back to the default camera if the saved one isn't connected.
startStream(savedCameraId())
  .catch(() => startStream())
  .then(populateCameraOptions)
  .catch((error) => {
    console.error('Unable to access camera:', error);
    showError(`camera: ${error.message || error}`);
  });

function resizeStage() {
  stage.width = window.innerWidth;
  stage.height = window.innerHeight;
}

// Backgrounds are painted once per screen size onto an offscreen canvas and
// shown as the stage's CSS background (the stage itself is cleared every
// frame). The B key or the island button switches between them, and the
// choice is remembered across reloads.
const BACKGROUNDS = [
  { name: 'meadow', paint: paintMeadow },
  { name: 'island', paint: paintIsland },
];
const BACKGROUND_STORAGE_KEY = 'background';
let backgroundIndex = 0;
let backgroundUrl = null;

try {
  const saved = BACKGROUNDS.findIndex((background) => background.name === localStorage.getItem(BACKGROUND_STORAGE_KEY));
  backgroundIndex = Math.max(0, saved);
} catch {
  // Storage blocked: start on the first background.
}

function random(min, max) {
  return min + Math.random() * (max - min);
}

function paintBackground() {
  const { width, height } = stage;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  BACKGROUNDS[backgroundIndex].paint(canvas.getContext('2d'), width, height);

  canvas.toBlob((blob) => {
    if (!blob) {
      return;
    }
    if (backgroundUrl) {
      URL.revokeObjectURL(backgroundUrl);
    }
    backgroundUrl = URL.createObjectURL(blob);
    stage.style.backgroundImage = `url(${backgroundUrl})`;
  });
}

function nextBackground() {
  backgroundIndex = (backgroundIndex + 1) % BACKGROUNDS.length;
  try {
    localStorage.setItem(BACKGROUND_STORAGE_KEY, BACKGROUNDS[backgroundIndex].name);
  } catch {
    // Storage blocked: it just won't survive a reload.
  }
  paintBackground();
}

document.getElementById('backgroundToggle').addEventListener('click', nextBackground);

// A natural grass field: uneven patches of lighter and darker ground, tens of
// thousands of blades leaning every which way, and a scattering of tiny
// wildflowers.
const BLADE_AREA_PX = 45;
const FLOWER_AREA_PX = 9000;

function paintMeadow(ctx, width, height) {

  ctx.fillStyle = '#6fa64c';
  ctx.fillRect(0, 0, width, height);

  for (let i = 0; i < 70; i += 1) {
    const x = random(0, width);
    const y = random(0, height);
    const r = random(120, 420);
    const patch = ctx.createRadialGradient(x, y, 0, x, y, r);
    const color = `${random(78, 112)}, ${random(40, 60)}%, ${random(42, 62)}%`;
    patch.addColorStop(0, `hsla(${color}, 0.45)`);
    patch.addColorStop(1, `hsla(${color}, 0)`);
    ctx.fillStyle = patch;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  ctx.lineCap = 'round';
  const blades = Math.round((width * height) / BLADE_AREA_PX);
  for (let i = 0; i < blades; i += 1) {
    const x = random(0, width);
    const y = random(0, height);
    const length = random(7, 20);
    const lean = random(-0.5, 0.5);
    ctx.strokeStyle = `hsl(${random(75, 115)}, ${random(40, 65)}%, ${random(34, 66)}%)`;
    ctx.lineWidth = random(0.8, 1.8);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + lean * length * 0.3, y - length * 0.6, x + lean * length, y - length);
    ctx.stroke();
  }

  const flowers = Math.round((width * height) / FLOWER_AREA_PX);
  for (let i = 0; i < flowers; i += 1) {
    const roll = Math.random();
    ctx.fillStyle = roll < 0.55 ? '#f4f1e4' : roll < 0.85 ? '#f2d24b' : '#c9a6e8';
    ctx.globalAlpha = random(0.6, 0.95);
    ctx.beginPath();
    ctx.arc(random(0, width), random(0, height), random(1.2, 2.6), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

// A sandy island seen from above in a blue ocean: deep water at the screen's
// edges turning turquoise in the shallows, soft ripples, a ring of foam, a
// sandy beach with a few starfish and shells, and a green heart with palm
// trees. The island fills most of the screen, so the tags sit on sand.
function paintIsland(ctx, width, height) {
  const cx = width / 2;
  const cy = height / 2;
  const rx = width * 0.36;
  const ry = height * 0.36;
  const phases = [random(0, 6), random(0, 6), random(0, 6)];
  // The island's wobbly outline, `scale` times its size.
  const islandPath = (scale) => {
    ctx.beginPath();
    for (let i = 0; i <= 120; i += 1) {
      const a = (i / 120) * Math.PI * 2;
      const r = scale * (1 + 0.07 * Math.sin(3 * a + phases[0]) + 0.05 * Math.sin(5 * a + phases[1]) + 0.025 * Math.sin(9 * a + phases[2]));
      const x = cx + Math.cos(a) * rx * r;
      const y = cy + Math.sin(a) * ry * r;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.closePath();
  };

  const ocean = ctx.createRadialGradient(cx, cy, Math.min(rx, ry), cx, cy, Math.hypot(cx, cy));
  ocean.addColorStop(0, '#3fc7d6');
  ocean.addColorStop(0.45, '#1f9fd0');
  ocean.addColorStop(1, '#155fa8');
  ctx.fillStyle = ocean;
  ctx.fillRect(0, 0, width, height);

  // Shimmering light on the water.
  for (let i = 0; i < 90; i += 1) {
    const x = random(0, width);
    const y = random(0, height);
    const r = random(40, 160);
    const glint = ctx.createRadialGradient(x, y, 0, x, y, r);
    glint.addColorStop(0, `rgba(190, 245, 255, ${random(0.05, 0.14)})`);
    glint.addColorStop(1, 'rgba(190, 245, 255, 0)');
    ctx.fillStyle = glint;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // Ripples: short soft curves.
  ctx.lineCap = 'round';
  const ripples = Math.round((width * height) / 1400);
  for (let i = 0; i < ripples; i += 1) {
    const x = random(0, width);
    const y = random(0, height);
    const length = random(14, 40);
    ctx.strokeStyle = `rgba(225, 250, 255, ${random(0.08, 0.28)})`;
    ctx.lineWidth = random(1, 2.4);
    ctx.beginPath();
    ctx.moveTo(x - length / 2, y);
    ctx.quadraticCurveTo(x, y - random(3, 7), x + length / 2, y);
    ctx.stroke();
  }

  // Shallows: the island's outline grown outward, stacked faint, so the
  // water brightens to turquoise toward the shore without a hard edge.
  for (let i = 0; i < 14; i += 1) {
    ctx.fillStyle = 'rgba(120, 235, 225, 0.07)';
    islandPath(1.32 - i * 0.022);
    ctx.fill();
  }

  // Foam where the water meets the sand.
  ctx.save();
  ctx.shadowColor = 'rgba(255, 255, 255, 0.95)';
  ctx.shadowBlur = 24;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  islandPath(1.025);
  ctx.fill();
  ctx.restore();

  // Wet sand, then dry sand, warmer toward the middle.
  ctx.fillStyle = '#e2c98f';
  islandPath(1.0);
  ctx.fill();
  const sand = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
  sand.addColorStop(0, '#fbe9bd');
  sand.addColorStop(1, '#f3d99c');
  ctx.fillStyle = sand;
  islandPath(0.965);
  ctx.fill();

  ctx.save();
  islandPath(0.965);
  ctx.clip();
  const grains = Math.round((rx * ry) / 25);
  for (let i = 0; i < grains; i += 1) {
    ctx.fillStyle = Math.random() < 0.5 ? 'rgba(190, 150, 90, 0.25)' : 'rgba(255, 255, 255, 0.35)';
    ctx.fillRect(random(cx - rx * 1.2, cx + rx * 1.2), random(cy - ry * 1.2, cy + ry * 1.2), 1.5, 1.5);
  }
  ctx.restore();

  // A green heart in the middle, soft at its edge.
  for (let i = 0; i < 10; i += 1) {
    ctx.fillStyle = `rgba(110, 180, 90, ${i === 9 ? 0.9 : 0.08})`;
    islandPath(0.42 - i * 0.012);
    ctx.fill();
  }

  // Palms (seen from above) around the green, starfish and shells on the
  // beach.
  for (let i = 0; i < 9; i += 1) {
    const a = (i / 9) * Math.PI * 2 + random(-0.2, 0.2);
    const d = random(0.28, 0.5);
    drawPalm(ctx, cx + Math.cos(a) * rx * d, cy + Math.sin(a) * ry * d, random(55, 85), random(0, Math.PI * 2));
  }
  for (let i = 0; i < 7; i += 1) {
    const a = random(0, Math.PI * 2);
    const d = random(0.7, 0.88);
    drawStarfish(ctx, cx + Math.cos(a) * rx * d, cy + Math.sin(a) * ry * d, random(10, 16), random(0, Math.PI));
  }
  for (let i = 0; i < 14; i += 1) {
    const a = random(0, Math.PI * 2);
    const d = random(0.6, 0.92);
    ctx.fillStyle = ['#fff6ec', '#ffd9d0', '#f8e3ff'][i % 3];
    ctx.beginPath();
    ctx.ellipse(cx + Math.cos(a) * rx * d, cy + Math.sin(a) * ry * d, random(3, 6), random(2, 4), random(0, Math.PI), 0, Math.PI * 2);
    ctx.fill();
  }
}

// A palm tree from above: a fan of soft leaves around a round crown, with a
// shadow on the ground.
function drawPalm(ctx, x, y, size, turn) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = 'rgba(40, 80, 40, 0.18)';
  ctx.beginPath();
  ctx.arc(size * 0.15, size * 0.18, size * 0.9, 0, Math.PI * 2);
  ctx.fill();

  ctx.rotate(turn);
  const leaves = 7;
  for (let i = 0; i < leaves; i += 1) {
    ctx.save();
    ctx.rotate((i / leaves) * Math.PI * 2 + random(-0.15, 0.15));
    const leaf = ctx.createLinearGradient(0, 0, size, 0);
    leaf.addColorStop(0, '#3f9a4a');
    leaf.addColorStop(1, '#7ccc5c');
    ctx.fillStyle = leaf;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(size * 0.5, -size * 0.28, size, random(-size * 0.08, size * 0.08));
    ctx.quadraticCurveTo(size * 0.5, size * 0.2, 0, 0);
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = '#8a6a3a';
  ctx.beginPath();
  ctx.arc(0, 0, size * 0.12, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawStarfish(ctx, x, y, size, turn) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(turn);
  ctx.fillStyle = Math.random() < 0.5 ? '#ff9a7a' : '#ffb35c';
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? size : size * 0.42;
    ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Repainting tens of thousands of blades on every resize event while a
// window is being dragged would stutter, so it waits until resizing stops.
let backgroundTimer = null;

window.addEventListener('resize', () => {
  resizeStage();
  clearTimeout(backgroundTimer);
  backgroundTimer = setTimeout(paintBackground, 250);
});
resizeStage();
paintBackground();

video.addEventListener('loadedmetadata', () => {
  sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = video.videoWidth;
  sampleCanvas.height = video.videoHeight;
  sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  detectionScale = Math.min(1, DETECTION_MAX_WIDTH / video.videoWidth);
  detectionCanvas = document.createElement('canvas');
  detectionCanvas.width = Math.round(video.videoWidth * detectionScale);
  detectionCanvas.height = Math.round(video.videoHeight * detectionScale);
  detectionCtx = detectionCanvas.getContext('2d', { willReadFrequently: true });

  if (!tickLoopStarted) {
    tickLoopStarted = true;
    requestAnimationFrame(tick);
  }
});

let lastFrameAt = null;

function tick() {
  if (video.readyState === video.HAVE_ENOUGH_DATA) {
    sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
    const frame = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
    const arMarkers = arDetector.detect(frame);
    updateHomography(arMarkers);
    trackArucoCharacters(arMarkers);
    if (document.body.classList.contains('debug')) {
      drawCameraPreview(arMarkers);
    }

    // Fire-and-forget: scanForQRCodes() is async, and this loop shouldn't
    // stall waiting on it. Rendering (below) always uses whatever the most
    // recently completed scan found.
    scanForQRCodes();

    // Capped so a stalled frame (e.g. the tab was hidden) can't jump the
    // animations.
    const now = performance.now();
    const dt = lastFrameAt === null ? 0 : Math.min(0.1, (now - lastFrameAt) / 1000);
    lastFrameAt = now;

    updateCharacters(dt);
    updatePairs(now, dt);
    document.body.classList.toggle('waiting', !Object.keys(CHARACTER_NAMES).some((data) => trackedTokens.has(data)));
    renderStage(now);
  }

  requestAnimationFrame(tick);
}

// Looks for all four corner markers in the current frame and, if all are
// found, (re)solves the homography from their known screen positions and
// detected camera positions. If any are missing this frame (temporarily
// occluded, out of view, etc.), the previous homography is kept as-is.
// hammingDistance is how many of a marker's 36 squares were misread (0 is a
// perfect read). Every two markers in this dictionary differ in at least 12
// squares, so a read off by one or two can only be the marker it's closest
// to; the C922 webcam routinely reads them that way. Reads further off are
// treated as not seeing the marker at all, rather than risking a wrong id.
const MAX_MISREAD_SQUARES = 2;

function isTrustedRead(marker) {
  return marker.hammingDistance <= MAX_MISREAD_SQUARES;
}

// Debug mode's small view of what the camera sees, with every marker it made
// out outlined: green for a trusted read, yellow for one too far off. The
// preview is blurred on screen (see style.css) so the camera can't read the
// little markers inside it as real ones.
const cameraPreview = document.getElementById('cameraPreview');
const cameraPreviewCtx = cameraPreview.getContext('2d');

function drawCameraPreview(arMarkers) {
  const scale = cameraPreview.width / sampleCanvas.width;
  cameraPreview.height = Math.round(sampleCanvas.height * scale);
  cameraPreviewCtx.drawImage(sampleCanvas, 0, 0, cameraPreview.width, cameraPreview.height);

  cameraPreviewCtx.lineWidth = 2;
  cameraPreviewCtx.font = 'bold 12px monospace';
  for (const marker of arMarkers) {
    const color = isTrustedRead(marker) ? '#00ff88' : '#ffd400';
    cameraPreviewCtx.strokeStyle = color;
    cameraPreviewCtx.fillStyle = color;
    cameraPreviewCtx.beginPath();
    marker.corners.forEach((corner, i) => {
      const method = i === 0 ? 'moveTo' : 'lineTo';
      cameraPreviewCtx[method](corner.x * scale, corner.y * scale);
    });
    cameraPreviewCtx.closePath();
    cameraPreviewCtx.stroke();
    cameraPreviewCtx.fillText(String(marker.id), marker.corners[0].x * scale, marker.corners[0].y * scale - 3);
  }
}

function updateHomography(arMarkers) {
  const correspondences = [];

  for (const marker of CORNER_MARKERS) {
    const detected = arMarkers.find((m) => m.id === marker.id && isTrustedRead(m));
    marker.element.classList.toggle('detected', !!detected);

    if (detected) {
      correspondences.push({
        camera: averageOf(detected.corners),
        screen: elementCenter(marker.element),
      });
    }
  }

  if (correspondences.length === CORNER_MARKERS.length) {
    homography = computeHomography(correspondences);
  }
}

// Characters can also be printed ArUco markers from the same dictionary as
// the corners, which read far more reliably overhead than QR codes. Each
// marker id stands in for a character's QR text, so everything downstream
// (halos, names, facing) treats the two the same. Only trusted reads count,
// as with the corners.
const ARUCO_CHARACTER_IDS = {
  4: 'object-a',
  5: 'phone',
};

const arucoReadsEl = document.getElementById('arucoReads');

function trackArucoCharacters(arMarkers) {
  // Every marker the camera made out this frame, and how far its read was
  // from an exact match (d0 = exact; anything else is ignored). Tells "the
  // camera can't see the tag" apart from "it sees it but misreads it".
  arucoReadsEl.textContent = `ArUco: ${arMarkers.map((m) => `${m.id}${m.hammingDistance ? ` (d${m.hammingDistance})` : ''}`).join(' ') || 'none'}${homography ? '' : ', not calibrated'}`;
  const detections = arMarkers
    .filter((m) => isTrustedRead(m) && ARUCO_CHARACTER_IDS[m.id])
    .map((m) => {
      const [topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner] = m.corners;
      return {
        data: ARUCO_CHARACTER_IDS[m.id],
        location: { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner },
      };
    })
    .filter((detection) => isOnMonitor(detection.location));
  if (detections.length) {
    updateTrackedTokens(detections);
  }
}

function elementCenter(element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function averageOf(points) {
  const sum = points.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
  return { x: sum.x / points.length, y: sum.y / points.length };
}

// ---------------------------------------------------------------------------
// Position and movement: what each character's place on the monitor, and
// where it faces relative to the other character, does.
//  - Into / out of the monitor: the halo pops open, or shrinks closed.
//  - Facing each other (heads pointing at one another): a road opens between
//    them and a glow builds as they get closer, turning into bestie mode once
//    they're adjacent. Turning away drains it.
// ---------------------------------------------------------------------------

// A portal takes 1 / this many seconds to fully open or close.
const PORTAL_OPEN_PER_SEC = 3;

// Distances between characters are measured in code widths, so they mean the
// same thing however high the camera is. Adjacent means no other token could
// fit between them: centers under two code widths apart leaves a gap smaller
// than one code. Once adjacent, they have to drift a little further apart to
// stop counting, so jitter at the threshold can't flicker bestie mode.
const ADJACENT_CODES = 2;
const ADJACENT_RELEASE_CODES = 2.4;
// The bond starts building within this many code widths.
const BOND_RANGE_CODES = 8;
const BOND_RISE_PER_SEC = 1.5;
// Each character's head has to point within this many degrees of the other's
// center for them to count as facing; once facing, they can turn a little
// further before it stops, so jitter at the edge can't flicker the road.
const FACING_DEGREES = 30;
const FACING_RELEASE_DEGREES = 40;
const FACING_ENDS_AFTER_MS = 500;
const ROAD_OPEN_PER_SEC = 2.5;
const BOND_DRAIN_PER_SEC = 0.8;
// Bestie mode outlasts brief detection dropouts.
const BESTIE_ENDS_AFTER_MS = 800;

const characterStates = new Map();
const pairStates = new Map();

function approach(value, target, maxStep) {
  return value < target ? Math.min(target, value + maxStep) : Math.max(target, value - maxStep);
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

// Smooths a jittery distance and its rate of change. `track` holds both
// between frames.
function trackDistance(track, raw, dt) {
  if (track.distance === null) {
    track.distance = raw;
    track.rate = 0;
    return;
  }
  const previous = track.distance;
  track.distance += (raw - previous) * Math.min(1, dt * 8);
  if (dt > 0) {
    track.rate += ((track.distance - previous) / dt - track.rate) * Math.min(1, dt * 4);
  }
}

// Where a code's portal and name sit on screen, from its corners.
function characterGeometry(location) {
  const { topLeftCorner, topRightCorner, bottomLeftCorner, bottomRightCorner } = location;
  const center = applyHomography(homography, centerOf(location));
  const topLeft = applyHomography(homography, topLeftCorner);
  const topRight = applyHomography(homography, topRightCorner);
  const bottomLeft = applyHomography(homography, bottomLeftCorner);
  const bottomRight = applyHomography(homography, bottomRightCorner);

  const radius = Math.hypot(topLeft.x - center.x, topLeft.y - center.y) * 1.6;

  // "Up" in the code's own orientation (from its bottom edge toward its
  // top edge) rather than screen-space up, so it follows the tag's rotation.
  const codeWidth = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
  const codeHeight = Math.hypot(topLeft.x - bottomLeft.x, topLeft.y - bottomLeft.y);
  const upX = (topLeft.x - bottomLeft.x) / codeHeight;
  const upY = (topLeft.y - bottomLeft.y) / codeHeight;

  // The head is the tag's bottom edge, where the name is printed on the
  // paper; a character faces the way its head points.
  const head = {
    x: (bottomLeft.x + bottomRight.x) / 2,
    y: (bottomLeft.y + bottomRight.y) / 2,
  };
  const facing = { x: -upX, y: -upY };

  // Just past the head, like the printed name.
  const namePosition = {
    x: head.x - upX * 24,
    y: head.y - upY * 24,
  };

  return { center, portalCenter: center, head, facing, radius, namePosition, codeSize: codeWidth };
}

// A character's last geometry is kept after it leaves, so its portal can
// close where it was.
function updateCharacters(dt) {
  for (const data of Object.keys(CHARACTER_NAMES)) {
    const token = homography ? trackedTokens.get(data) : null;
    let state = characterStates.get(data);
    if (!state) {
      state = { geometry: null, present: false, open: 0 };
      characterStates.set(data, state);
    }

    state.present = !!token;
    state.open = approach(state.open, state.present ? 1 : 0, PORTAL_OPEN_PER_SEC * dt);
    if (state.present) {
      state.geometry = characterGeometry(token.location);
    }
  }
}

function updatePairs(now, dt) {
  const keys = Object.keys(CHARACTER_NAMES);
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      const [a, b] = [keys[i], keys[j]];
      const key = `${a}|${b}`;
      let pair = pairStates.get(key);
      if (!pair) {
        pair = { a, b, distance: null, rate: 0, charge: 0, bestie: false, lastAdjacentAt: -Infinity, facing: false, lastFacingAt: -Infinity, road: 0, hue: 0, flow: 0 };
        pairStates.set(key, pair);
      }

      const stateA = characterStates.get(a);
      const stateB = characterStates.get(b);
      const together = stateA.present && stateB.present;
      let adjacent = false;
      let closeness = 0;

      let facingNow = false;
      if (together) {
        const { center: ca, codeSize: sa } = stateA.geometry;
        const { center: cb, codeSize: sb } = stateB.geometry;
        trackDistance(pair, Math.hypot(ca.x - cb.x, ca.y - cb.y) / ((sa + sb) / 2), dt);
        adjacent = pair.distance < (pair.bestie ? ADJACENT_RELEASE_CODES : ADJACENT_CODES);
        closeness = clamp01(1 - (pair.distance - ADJACENT_CODES) / (BOND_RANGE_CODES - ADJACENT_CODES));
        const limit = pair.facing ? FACING_RELEASE_DEGREES : FACING_DEGREES;
        facingNow = isFacing(stateA.geometry, cb, limit) && isFacing(stateB.geometry, ca, limit);
      } else {
        pair.distance = null;
      }

      if (facingNow) {
        pair.lastFacingAt = now;
      }
      pair.facing = facingNow || (together && now - pair.lastFacingAt < FACING_ENDS_AFTER_MS);
      pair.road = approach(pair.road, pair.facing ? 1 : 0, ROAD_OPEN_PER_SEC * dt);

      if (pair.facing && adjacent) {
        pair.charge = 1;
        pair.lastAdjacentAt = now;
        if (!pair.bestie) {
          pair.bestie = true;
          speakParts([CHARACTER_NAMES[a], 'and', CHARACTER_NAMES[b], 'are besties']);
        }
      } else {
        // Facing, the glow follows how close they are; turned away (or one
        // gone), it drains.
        const target = pair.facing ? closeness : 0;
        const rate = target > pair.charge ? BOND_RISE_PER_SEC : BOND_DRAIN_PER_SEC;
        pair.charge = approach(pair.charge, target, rate * dt);
        if (pair.bestie && now - pair.lastAdjacentAt > BESTIE_ENDS_AFTER_MS) {
          pair.bestie = false;
        }
      }
      // Moves the road's dashes toward the middle, faster as the glow builds.
      pair.flow += dt * (0.6 + 1.4 * pair.charge);

      // The glow's colors drift faster as the bond nears bestie mode. Kept
      // as a running hue, so changing speed (or turning bestie) never jumps.
      pair.hue = (pair.hue + dt * (40 + 80 * (pair.bestie ? 1 : pair.charge))) % 360;
    }
  }
}

// Whether a character's head points within `limitDegrees` of `target`.
function isFacing(geometry, target, limitDegrees) {
  const dx = target.x - geometry.center.x;
  const dy = target.y - geometry.center.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    return true;
  }
  const cos = (geometry.facing.x * dx + geometry.facing.y * dy) / length;
  return cos >= Math.cos((limitDegrees * Math.PI) / 180);
}

function renderStage(now) {
  stageCtx.clearRect(0, 0, stage.width, stage.height);

  if (!homography) {
    return;
  }

  const t = now / 1000;
  for (const pair of pairStates.values()) {
    drawBond(pair, t);
  }

  for (const [data, state] of characterStates) {
    if (state.geometry && state.open > 0) {
      drawCharacter(data, state, t);
    }
  }
}

function easeOutBack(x) {
  const c1 = 1.70158;
  return 1 + (c1 + 1) * (x - 1) ** 3 + c1 * (x - 1) ** 2;
}

function drawCharacter(data, state, t) {
  const { portalCenter, radius, namePosition } = state.geometry;
  const style = HALO_STYLES_BY_DATA[data];
  if (style) {
    drawHologramHalo(portalCenter, radius * Math.max(0, easeOutBack(state.open)), style, state.open, t);
  }
  drawCharacterName(CHARACTER_NAMES[data], namePosition, state.open, style);
}

function hsla([h, s, l], a) {
  return `hsla(${((h % 360) + 360) % 360}, ${s}%, ${l}%, ${a})`;
}

// A round glow that fades smoothly to nothing at its edge.
function softGlow(x, y, r, color, a) {
  if (r <= 0 || a <= 0) {
    return;
  }
  const gradient = stageCtx.createRadialGradient(x, y, 0, x, y, r);
  gradient.addColorStop(0, hsla(color, a));
  gradient.addColorStop(0.45, hsla(color, a * 0.5));
  gradient.addColorStop(1, hsla(color, 0));
  stageCtx.fillStyle = gradient;
  stageCtx.beginPath();
  stageCtx.arc(x, y, r, 0, Math.PI * 2);
  stageCtx.fill();
}

function drawCharacterName(name, position, alpha, style) {
  const bob = Math.sin(performance.now() / 600) * 2;
  stageCtx.save();
  stageCtx.globalAlpha = alpha;
  stageCtx.font = `600 24px ${STAGE_FONT}`;
  stageCtx.textAlign = 'center';
  stageCtx.textBaseline = 'middle';
  stageCtx.shadowColor = style ? hsla(style.glow, 0.95) : 'rgba(255, 255, 255, 0.9)';
  stageCtx.shadowBlur = 14;
  stageCtx.fillStyle = '#fffaf2';
  stageCtx.fillText(name, position.x, position.y + bob);
  stageCtx.restore();
}

// A character's hologram halo: a soft glow in its own color, rainbow-ish
// light drifting around inside it, a bright heart, and a few twinkles
// floating around the edge. Nothing is outlined, so it reads as light rather
// than a drawn ring.
function drawHologramHalo(center, radius, style, alpha, t) {
  if (radius <= 0 || alpha <= 0) {
    return;
  }
  const breathe = 0.85 + 0.15 * Math.sin(t * 2.2);

  stageCtx.save();
  softGlow(center.x, center.y, radius * 1.55, style.glow, 0.5 * alpha * breathe);

  // Screen blending makes the overlapping sheen glow like light on light.
  stageCtx.globalCompositeOperation = 'screen';
  const count = style.sheen.length;
  style.sheen.forEach((hue, i) => {
    const angle = t * 0.7 + (i * Math.PI * 2) / count;
    const orbit = radius * (0.38 + 0.12 * Math.sin(t * 1.3 + i));
    const shimmer = 0.6 + 0.4 * Math.sin(t * 2.6 + i * 1.9);
    softGlow(
      center.x + Math.cos(angle) * orbit,
      center.y + Math.sin(angle) * orbit,
      radius * 0.85,
      [hue, 95, 72],
      0.28 * alpha * shimmer,
    );
  });
  softGlow(center.x, center.y, radius * 0.7, [0, 0, 100], 0.22 * alpha * breathe);

  stageCtx.globalCompositeOperation = 'source-over';
  for (let i = 0; i < 6; i += 1) {
    const angle = -t * 0.5 + (i * Math.PI * 2) / 6 + Math.sin(t + i) * 0.3;
    const orbit = radius * (1.05 + 0.12 * Math.sin(t * 1.7 + i * 2.1));
    const twinkle = 0.5 + 0.5 * Math.sin(t * 4 + i * 1.3);
    drawTwinkle(
      center.x + Math.cos(angle) * orbit,
      center.y + Math.sin(angle) * orbit,
      (3 + 4 * twinkle) * Math.min(1, radius / 60),
      [style.sheen[i % count], 90, 85],
      alpha * (0.35 + 0.65 * twinkle),
    );
  }
  stageCtx.restore();
}

// The bond between two characters: a path of light from head to head while
// they face each other, a rainbow glow along it that builds as they get
// closer, and the holographic bestie aura once they're adjacent.
function drawBond(pair, t) {
  const stateA = characterStates.get(pair.a);
  const stateB = characterStates.get(pair.b);
  if (!stateA.present || !stateB.present) {
    return;
  }
  const a = stateA.geometry.portalCenter;
  const b = stateB.geometry.portalCenter;
  const radius = (stateA.geometry.radius + stateB.geometry.radius) / 2;
  const styleA = HALO_STYLES_BY_DATA[pair.a];
  const styleB = HALO_STYLES_BY_DATA[pair.b];

  if (pair.bestie) {
    drawBestieAura(a, b, radius, pair.hue, t);
    return;
  }
  if (pair.road > 0.01) {
    drawLightPath(stateA.geometry.head, stateB.geometry.head, stateA.geometry.codeSize, styleA, styleB, pair.road, pair.flow, t);
  }
  if (pair.charge > 0.02) {
    // Breathes faster as the bond nears bestie mode.
    const breathe = 0.65 + 0.35 * Math.sin(t * (1.5 + 4 * pair.charge));
    drawRainbowRibbon(a, b, radius * 0.9, pair.charge * breathe, pair.hue);
  }
}

// A soft band between two points, stacked wide-and-faint to narrow-and-bright
// so it has no hard edge. `paint` is the stroke style for every layer.
function softBand(a, b, width, paint, strength) {
  stageCtx.save();
  stageCtx.strokeStyle = paint;
  stageCtx.lineCap = 'round';
  for (const [w, alpha] of [[1, 0.07], [0.65, 0.1], [0.38, 0.15], [0.16, 0.3]]) {
    stageCtx.globalAlpha = alpha * strength;
    stageCtx.lineWidth = width * w;
    stageCtx.beginPath();
    stageCtx.moveTo(a.x, a.y);
    stageCtx.lineTo(b.x, b.y);
    stageCtx.stroke();
  }
  stageCtx.restore();
}

// While two characters face each other: a glowing path that grows from both
// heads to meet in the middle, blending from one character's color to the
// other's, with little motes of rainbow light drifting along it toward the
// middle.
function drawLightPath(a, b, codeSize, styleA, styleB, open, flow, t) {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length < 1) {
    return;
  }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const toward = (from, amount) => ({ x: from.x + (mid.x - from.x) * amount, y: from.y + (mid.y - from.y) * amount });
  const width = codeSize * 1.3;

  const paint = stageCtx.createLinearGradient(a.x, a.y, b.x, b.y);
  paint.addColorStop(0, hsla(styleA.glow, 1));
  paint.addColorStop(0.5, 'hsla(50, 100%, 92%, 1)');
  paint.addColorStop(1, hsla(styleB.glow, 1));

  stageCtx.save();
  stageCtx.globalCompositeOperation = 'screen';
  for (const head of [a, b]) {
    softBand(head, toward(head, open), width, paint, open);
  }

  const motes = Math.max(4, Math.round(length / (codeSize * 0.9)));
  for (const [head, offset] of [[a, 0], [b, 0.5]]) {
    for (let i = 0; i < motes; i += 1) {
      const along = (flow * 0.35 + offset + i / motes) % 1;
      if (along > open) {
        continue;
      }
      const p = toward(head, along);
      const sway = Math.sin(t * 2 + i * 1.7) * codeSize * 0.15;
      const fade = Math.sin(along * Math.PI) * open;
      softGlow(p.x + sway * (b.y - a.y) / length, p.y - sway * (b.x - a.x) / length, codeSize * 0.22, [(i * 47 + flow * 60) % 360, 95, 78], 0.7 * fade);
    }
  }
  stageCtx.restore();
}

// The approach glow: a soft rainbow ribbon between the two halos.
function drawRainbowRibbon(a, b, width, strength, hue) {
  const paint = stageCtx.createLinearGradient(a.x, a.y, b.x, b.y);
  for (let i = 0; i <= 6; i += 1) {
    paint.addColorStop(i / 6, `hsl(${(hue + i * 60) % 360}, 95%, 75%)`);
  }
  stageCtx.save();
  stageCtx.globalCompositeOperation = 'screen';
  softBand(a, b, width, paint, strength);
  stageCtx.restore();
}

// The ellipse around two halos that the bestie aura fills.
function auraShape(a, b, radius) {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    rx: Math.hypot(b.x - a.x, b.y - a.y) / 2 + radius * 1.1,
    ry: radius * 1.25,
    angle: Math.atan2(b.y - a.y, b.x - a.x),
  };
}

// Both characters wrapped in one soft rainbow hologram: a pearly cloud, bands
// of color drifting around inside it, twinkles floating around its edge, and
// "besties" bobbing above in rainbow letters.
function drawBestieAura(a, b, radius, hue, t) {
  const { x, y, rx, ry, angle } = auraShape(a, b, radius);
  const breathe = 0.85 + 0.15 * Math.sin(t * 3);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const onEllipse = (around, scale) => {
    const px = Math.cos(around) * rx * scale;
    const py = Math.sin(around) * ry * scale;
    return { x: x + px * cos - py * sin, y: y + px * sin + py * cos };
  };

  stageCtx.save();
  // The cloud: a radial gradient stretched into the ellipse.
  stageCtx.save();
  stageCtx.translate(x, y);
  stageCtx.rotate(angle);
  stageCtx.scale(rx, ry);
  const cloud = stageCtx.createRadialGradient(0, 0, 0, 0, 0, 1.2);
  cloud.addColorStop(0, `hsla(${hue % 360}, 100%, 96%, ${0.5 * breathe})`);
  cloud.addColorStop(0.55, `hsla(${(hue + 60) % 360}, 95%, 80%, ${0.3 * breathe})`);
  cloud.addColorStop(1, `hsla(${(hue + 120) % 360}, 95%, 75%, 0)`);
  stageCtx.fillStyle = cloud;
  stageCtx.beginPath();
  stageCtx.arc(0, 0, 1.2, 0, Math.PI * 2);
  stageCtx.fill();
  stageCtx.restore();

  stageCtx.globalCompositeOperation = 'screen';
  for (let i = 0; i < 10; i += 1) {
    const p = onEllipse(t * 0.5 + (i * Math.PI * 2) / 10, 0.7);
    softGlow(p.x, p.y, radius * 0.9, [hue + i * 36, 95, 72], 0.3 * breathe);
  }
  for (const center of [a, b]) {
    softGlow(center.x, center.y, radius * 0.8, [0, 0, 100], 0.25 * breathe);
  }

  stageCtx.globalCompositeOperation = 'source-over';
  for (let i = 0; i < 14; i += 1) {
    const twinkle = 0.5 + 0.5 * Math.sin(t * 5 + i * 1.7);
    const p = onEllipse(-t * 0.35 + (i * Math.PI * 2) / 14, 1.05 + 0.08 * Math.sin(t * 2 + i));
    drawTwinkle(p.x, p.y, 4 + 6 * twinkle, [hue + i * 26, 90, 85], 0.35 + 0.65 * twinkle);
  }

  const labelY = y - ry * 1.15 + Math.sin(t * 2.4) * 4;
  stageCtx.font = `700 30px ${STAGE_FONT}`;
  stageCtx.textAlign = 'center';
  stageCtx.textBaseline = 'middle';
  const label = stageCtx.createLinearGradient(x - 70, labelY, x + 70, labelY);
  for (let i = 0; i <= 6; i += 1) {
    label.addColorStop(i / 6, `hsl(${(hue + i * 60) % 360}, 95%, 72%)`);
  }
  stageCtx.shadowColor = 'rgba(255, 255, 255, 0.95)';
  stageCtx.shadowBlur = 16;
  stageCtx.fillStyle = label;
  stageCtx.fillText('besties', x, labelY);
  stageCtx.restore();
}

// A soft four-pointed twinkle with a glow around it.
function drawTwinkle(x, y, size, color, alpha) {
  stageCtx.save();
  stageCtx.globalAlpha = alpha;
  stageCtx.shadowColor = hsla(color, 1);
  stageCtx.shadowBlur = size * 2;
  stageCtx.fillStyle = hsla([color[0], color[1], 96], 1);
  stageCtx.beginPath();
  stageCtx.moveTo(x, y - size);
  stageCtx.quadraticCurveTo(x, y, x + size, y);
  stageCtx.quadraticCurveTo(x, y, x, y + size);
  stageCtx.quadraticCurveTo(x, y, x - size, y);
  stageCtx.quadraticCurveTo(x, y, x, y - size);
  stageCtx.fill();
  stageCtx.restore();
}

// Solves for a homography (a 3x3 projective transform, with h33 fixed to 1)
// that maps each point's `camera` coordinates onto its `screen` coordinates,
// given the four corner-marker correspondences for this frame.
function computeHomography(points) {
  const A = [];
  const b = [];

  for (const { camera, screen } of points) {
    const { x, y } = camera;
    A.push([x, y, 1, 0, 0, 0, -x * screen.x, -y * screen.x]);
    b.push(screen.x);
    A.push([0, 0, 0, x, y, 1, -x * screen.y, -y * screen.y]);
    b.push(screen.y);
  }

  const [h11, h12, h13, h21, h22, h23, h31, h32] = solveLinearSystem(A, b);
  return [h11, h12, h13, h21, h22, h23, h31, h32, 1];
}

function applyHomography(h, point) {
  const [h11, h12, h13, h21, h22, h23, h31, h32, h33] = h;
  const w = h31 * point.x + h32 * point.y + h33;
  return {
    x: (h11 * point.x + h12 * point.y + h13) / w,
    y: (h21 * point.x + h22 * point.y + h23) / w,
  };
}

// Solves the linear system A * x = b via Gaussian elimination with partial
// pivoting.
function solveLinearSystem(A, b) {
  const n = A.length;
  const rows = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(rows[row][col]) > Math.abs(rows[pivotRow][col])) {
        pivotRow = row;
      }
    }
    [rows[col], rows[pivotRow]] = [rows[pivotRow], rows[col]];

    for (let row = col + 1; row < n; row += 1) {
      const factor = rows[row][col] / rows[col][col];
      for (let c = col; c <= n; c += 1) {
        rows[row][c] -= factor * rows[col][c];
      }
    }
  }

  const x = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let sum = rows[row][n];
    for (let col = row + 1; col < n; col += 1) {
      sum -= rows[row][col] * x[col];
    }
    x[row] = sum / rows[row][row];
  }

  return x;
}

// Decodes every QR code in the current frame in one call (zxing-wasm scans
// the whole image natively, unlike jsQR which only ever returns a single
// symbol per call and previously had to be run across a manual grid of
// overlapping crops to find more than one code). Async and fire-and-forget;
// see the detectionInFlight note above.
const ZXING_READ_OPTIONS = { formats: ['QRCode'], tryHarder: false, maxNumberOfSymbols: 10 };

async function scanForQRCodes() {
  if (detectionInFlight) {
    return;
  }
  detectionInFlight = true;

  try {
    detectionCtx.drawImage(video, 0, 0, detectionCanvas.width, detectionCanvas.height);
    const frame = detectionCtx.getImageData(0, 0, detectionCanvas.width, detectionCanvas.height);
    const results = await ZXingWASM.readBarcodes(frame, ZXING_READ_OPTIONS);

    latestDetections = results.map(scaleUpToFullRes);
    recordScanResult(latestDetections.length > 0);
    updateTrackedTokens(latestDetections.filter((detection) => isOnMonitor(detection.location)));
  } catch (error) {
    console.error('QR decode failed:', error);
    showError(`QR decode: ${error.message || error}`);
  } finally {
    detectionInFlight = false;
  }
}

// Converts a zxing-wasm result (text + 4-corner position, in
// detection-canvas pixel space) into this app's internal detection shape,
// scaled up to full-resolution camera-space coordinates so positions line
// up with the homography, which is built from full-resolution corner
// detections.
function scaleUpToFullRes(result) {
  const scale = (point) => ({ x: point.x / detectionScale, y: point.y / detectionScale });
  const { topLeft, topRight, bottomRight, bottomLeft } = result.position;

  return {
    data: result.text,
    location: {
      topLeftCorner: scale(topLeft),
      topRightCorner: scale(topRight),
      bottomRightCorner: scale(bottomRight),
      bottomLeftCorner: scale(bottomLeft),
    },
  };
}

function centerOf(location) {
  const { topLeftCorner, bottomRightCorner } = location;
  return {
    x: (topLeftCorner.x + bottomRightCorner.x) / 2,
    y: (topLeftCorner.y + bottomRightCorner.y) / 2,
  };
}

// The camera sees the whole table, not just the monitor. A code counts as on
// the monitor while any part of it is within the outer edges of the corner
// markers. One entirely past them is dropped before tracking, as if it
// weren't there: no halo, no name.
function monitorBounds() {
  const topLeft = CORNER_MARKERS[0].element.getBoundingClientRect();
  const bottomRight = CORNER_MARKERS[2].element.getBoundingClientRect();
  return { left: topLeft.left, top: topLeft.top, right: bottomRight.right, bottom: bottomRight.bottom };
}

function isOnMonitor(location) {
  if (!homography) {
    return false;
  }
  const bounds = monitorBounds();
  return Object.values(location).some((corner) => {
    const { x, y } = applyHomography(homography, corner);
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  });
}
