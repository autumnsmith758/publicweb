/* Hand landmarks in, semantic gestures out.
 *
 * This file is the seam for a native tracker. index.html only ever sees these events, so
 * anything that can emit them (e.g. a Rust process sending JSON over a local
 * WebSocket) can replace startCamera() without touching the rest of the app:
 *
 *   {type:'cursor', x, y, pinched}   x,y in 0..1 screen space, already mirrored
 *   {type:'lost'}                    no hand in view
 *   {type:'tap', x, y}               short pinch
 *   {type:'drag', x, y, dx, dy}      pinch held and moved (dx,dy in screen fractions)
 *   {type:'dragend', vx, vy}         release velocity, screen fractions per second
 *   {type:'swipe', dir}              open hand flicked 'left' or 'right'
 *   {type:'palm'}                    open hand held still ("stop")
 */

const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export const TUNING = {
  pinchOn: 0.28, pinchOff: 0.42,     // thumb-index gap relative to hand size (hysteresis)
  reach: 0.6,                        // share of the camera frame that maps to the whole screen
  tapMs: 450, tapMove: 0.035,
  swipeMs: 280, swipeDist: 0.2, swipeCooldownMs: 900,
  palmMs: 700, palmMove: 0.03,
  lostMs: 250,
};

/* One Euro filter: heavy smoothing when the hand is still, little lag when it moves. */
class OneEuro {
  constructor(minCutoff = 1.2, beta = 3) { this.min = minCutoff; this.beta = beta; this.x = null; this.dx = 0; }
  next(x, dt) {
    if (this.x === null) { this.x = x; return x; }
    const a = c => 1 / (1 + 1 / (2 * Math.PI * c * dt));
    this.dx += a(1) * ((x - this.x) / dt - this.dx);
    this.x += a(this.min + this.beta * Math.abs(this.dx)) * (x - this.x);
    return this.x;
  }
}

const clamp = v => Math.min(1, Math.max(0, v));

/* Pure state machine: no camera, no DOM. t is in milliseconds. */
export class GestureMachine {
  constructor(emit, tuning = {}) { this.emit = emit; this.k = { ...TUNING, ...tuning }; this.reset(); }

  reset() {
    this.fx = new OneEuro(); this.fy = new OneEuro();
    this.t = null; this.seen = null; this.pinch = null; this.trail = [];
    this.palmFired = false; this.swipeAt = -1e9;
  }

  /* lm: 21 normalised landmarks (unmirrored camera image) or null. aspect: width / height. */
  update(lm, t, aspect = 16 / 9) {
    const k = this.k;
    if (!lm) {
      if (this.seen !== null && t - this.seen > k.lostMs) {
        const swipeAt = this.swipeAt;
        if (this.pinch?.dragging) this.emit({ type: 'dragend', vx: 0, vy: 0 });
        this.reset(); this.swipeAt = swipeAt;
        this.emit({ type: 'lost' });
      }
      return;
    }
    const dt = this.t === null ? 1 / 30 : Math.max(0.001, (t - this.t) / 1000);
    this.t = this.seen = t;
    const d = (a, b) => Math.hypot((lm[a].x - lm[b].x) * aspect, lm[a].y - lm[b].y);
    const size = Math.max(d(0, 9), d(5, 17) * 1.3, 1e-6);   // survives the hand tilting either way

    // Track the knuckles, not the fingertip: closing a pinch then doesn't move the cursor.
    const rawX = 1 - (lm[5].x + lm[17].x) / 2, rawY = (lm[5].y + lm[17].y) / 2;
    const x = clamp((this.fx.next(rawX, dt) - 0.5) / k.reach + 0.5);
    const y = clamp((this.fy.next(rawY, dt) - 0.5) / k.reach + 0.5);

    const gap = d(4, 8) / size;
    const extended = [[8, 6], [12, 10], [16, 14], [20, 18]].filter(([tip, pip]) => d(0, tip) > d(0, pip) * 1.12).length;
    const wasPinched = !!this.pinch;
    const pinched = wasPinched ? gap < k.pinchOff : gap < k.pinchOn;

    this.emit({ type: 'cursor', x, y, pinched });

    if (pinched && !wasPinched) {
      this.pinch = { t, x0: x, y0: y, x, y, vx: 0, vy: 0, dragging: false };
      this.trail = [];
    } else if (pinched) {
      const p = this.pinch, dx = x - p.x, dy = y - p.y;
      if (!p.dragging && Math.hypot(x - p.x0, y - p.y0) > k.tapMove) p.dragging = true;
      if (p.dragging) this.emit({ type: 'drag', x: p.x0, y: p.y0, dx, dy });
      p.vx += 0.4 * (dx / dt - p.vx); p.vy += 0.4 * (dy / dt - p.vy);
      p.x = x; p.y = y;
    } else if (wasPinched) {
      const p = this.pinch; this.pinch = null;
      if (p.dragging) this.emit({ type: 'dragend', vx: p.vx, vy: p.vy });
      else if (t - p.t < k.tapMs) this.emit({ type: 'tap', x: p.x0, y: p.y0 });
    }
    if (pinched) { this.palmFired = false; return; }

    if (extended < 4) { this.trail = []; this.palmFired = false; return; }
    this.trail.push({ t, x: rawX, y: rawY });
    const span = Math.max(k.swipeMs, k.palmMs) + 100;
    while (this.trail[0].t < t - span) this.trail.shift();

    const recent = this.trail.filter(p => p.t >= t - k.swipeMs);
    const mx = rawX - recent[0].x, my = rawY - recent[0].y;
    if (t - this.swipeAt > k.swipeCooldownMs && Math.abs(mx) > k.swipeDist && Math.abs(mx) > 2 * Math.abs(my)) {
      this.swipeAt = t; this.trail = [];                    // cooldown swallows the return stroke
      this.emit({ type: 'swipe', dir: mx > 0 ? 'right' : 'left' });
      return;
    }
    const held = this.trail.filter(p => p.t >= t - k.palmMs);
    const still = held.every(p => Math.hypot(p.x - rawX, p.y - rawY) < k.palmMove);
    if (!still) this.palmFired = false;
    else if (!this.palmFired && t - this.trail[0].t >= k.palmMs) {
      this.palmFired = true;
      this.emit({ type: 'palm' });
    }
  }
}

/* Webcam + MediaPipe hand tracking. Frames never leave the page. Returns stop(). */
export async function startCamera(video, emit, onLandmarks = () => {}) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
  let hands;
  try {
    const { FilesetResolver, HandLandmarker } = await import(`${MP}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${MP}/wasm`);
    const make = delegate => HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: 'VIDEO', numHands: 1,
    });
    hands = await make('GPU').catch(() => make('CPU'));
    video.srcObject = stream;
    await video.play();
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    hands?.close();
    throw e;
  }

  const machine = new GestureMachine(emit);
  let live = true, last = -1;
  const tick = () => {
    if (!live) return;
    if (video.currentTime !== last && video.videoWidth) {
      last = video.currentTime;
      const now = performance.now();
      const lm = hands.detectForVideo(video, now).landmarks[0] || null;
      machine.update(lm, now, video.videoWidth / video.videoHeight);
      onLandmarks(lm);
    }
    requestAnimationFrame(tick);
  };
  tick();
  return () => {
    live = false;
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
    hands.close();
    emit({ type: 'lost' });
  };
}
