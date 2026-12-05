/* Pencil-case pile for /donate: one sticker per pencil case (R150 each, 1–50).
   Ported from the approved prototype (zbot design/greendegree/donate-flow-v2/pile.js).

   Cost model (keep it this way):
   - ONE image, decoded once, shared by every node and the canvas.
   - At most LIVE (24) sticker nodes + GHOSTS (4) exit nodes per pile, ever.
     They are reused, never created while dragging.
   - Older stickers (index < count - 24) are stamped into ONE <canvas> under
     the nodes. z-order stays exact because the canvas only ever holds the
     oldest (lowest) ones. Redraw = at most 26 drawImage calls.
   - Movement is transform / opacity only. No layout reads while dragging:
     the stage is measured by ResizeObserver, slots are precomputed fractions,
     input is coalesced to one requestAnimationFrame.
   - prefers-reduced-motion: no keyframes; stickers simply are or aren't there. */

const LIVE = 24;
const GHOSTS = 4;
export const MAX = 50;
const ANIM_LAST = 8;

const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');

/* keyframes are full transform strings (position + own tilt + effect), so the
   scale pivots on the sticker's centre and it all stays one composited transform */
function popIn(d) {
  const b = d.pos, r = d.rot;
  return [
    { transform: `${b} translateY(-14px) rotate(${r - 9}deg) scale(1.7)`, opacity: 0 },
    { transform: `${b} translateY(1px) rotate(${r + 1.5}deg) scale(.93)`, opacity: 1, offset: 0.55 },
    { transform: `${b} rotate(${r}deg) scale(1.03)`, offset: 0.8 },
    { transform: `${b} rotate(${r}deg) scale(1)`, opacity: 1 },
  ];
}
function peel(d) {
  const b = d.pos, r = d.rot;
  return [
    { transform: `${b} rotate(${r}deg) scale(1)`, opacity: 1 },
    { transform: `${b} translateY(-12px) rotate(${r + 6}deg) scale(1.18)`, opacity: 0 },
  ];
}

/* deterministic: the same count always looks the same */
function rng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildSlots(frames) {
  const r = rng(150), out = [], K = 12;
  /* 46–49: the last four tumble off the sides of the stage */
  const spill = { 46: [-0.06, 0.62, -31], 47: [1.06, 0.30, 24], 48: [1.04, 0.80, -18], 49: [-0.04, 0.16, 34] };
  for (let i = 0; i < MAX; i++) {
    let x, y, rot;
    if (spill[i]) { [x, y, rot] = spill[i]; }
    else if (i < K) {
      /* 1..12: an even golden-angle scatter from the centre; 1 sits alone in the middle */
      const rr = i === 0 ? 0 : 0.95 * Math.sqrt(i / K), th = i * 2.39996 + (r() - 0.5) * 0.5;
      x = 0.5 + rr * Math.cos(th) * 0.40; y = 0.5 + rr * Math.sin(th) * 0.36;
      rot = (r() - 0.5) * 24;
    } else {
      /* 13..46: a pile, dense everywhere, sinking slightly, pushing past the edges as it grows */
      const t = (i - K) / (MAX - K), rr2 = Math.sqrt(r()) * (0.95 + 0.4 * t), th2 = r() * Math.PI * 2;
      x = 0.5 + rr2 * Math.cos(th2) * 0.40; y = Math.min(0.9, 0.52 + rr2 * Math.sin(th2) * 0.33 + 0.05 * t);
      rot = (r() - 0.5) * (30 + 26 * t);
    }
    out.push({ x, y, r: rot, f: Math.floor(r() * frames) });
  }
  return out;
}

/** sticker: { src, frames, aspect } where aspect = height / width of one frame. */
export function makePileKit(sticker) {
  const SLOTS = buildSlots(sticker.frames);
  const IMG = new Image();
  IMG.decoding = 'async';
  IMG.src = sticker.src;
  const ready = IMG.decode ? IMG.decode().catch(() => {}) : new Promise((res) => { IMG.onload = res; });
  const bgImage = `url("${sticker.src}")`;
  const bgSize = `${sticker.frames * 100}% 100%`;

  class Pile {
    constructor(stage, opts = {}) {
      this.stage = stage; this.n = 0; this.target = 0; this.drawn = -1; this.raf = 0;
      this.animate = opts.animate !== false;
      const layer = document.createElement('div');
      layer.className = 'dn-pile';
      layer.setAttribute('aria-hidden', 'true');
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'dn-pile__canvas';
      layer.appendChild(this.canvas);
      this.nodes = []; this.ghosts = [];
      for (let i = 0; i < LIVE + GHOSTS; i++) {
        const d = document.createElement('i');
        d.className = 'dn-pc'; d.hidden = true; d.idx = -1;
        d.style.backgroundImage = bgImage;
        d.style.backgroundSize = bgSize;
        layer.appendChild(d);
        (i < LIVE ? this.nodes : this.ghosts).push(d);
      }
      stage.appendChild(layer);
      this.layer = layer;
      new ResizeObserver((en) => { const r = en[0].contentRect; this.measure(r.width, r.height); }).observe(stage);
    }

    measure(W, H) {
      if (!W || !H) return;
      this.W = W; this.H = H;
      this.w = Math.max(60, Math.min(Math.min(W, H * 1.3) * 0.28, 170));
      this.h = this.w * sticker.aspect;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      /* the canvas bleeds past each edge so spilled stickers aren't clipped */
      this.bx = this.w * 0.6; this.by = this.h * 0.6;
      this.canvas.width = Math.round((W + 2 * this.bx) * dpr);
      this.canvas.height = Math.round((H + 2 * this.by) * dpr);
      this.canvas.style.cssText = `left:${-this.bx}px;top:${-this.by}px;width:${W + 2 * this.bx}px;height:${H + 2 * this.by}px`;
      this.dpr = dpr;
      this.layer.style.setProperty('--w', `${this.w}px`);
      this.layer.style.setProperty('--h', `${this.h}px`);
      this.nodes.concat(this.ghosts).forEach((d) => { d.idx = -1; });
      this.drawn = -1;
      const n = this.n; this.n = 0; this.render(n, false);
    }

    place(d, i) {
      const s = SLOTS[i];
      d.pos = `translate3d(${(s.x * this.W - this.w / 2).toFixed(1)}px,${(s.y * this.H - this.h / 2).toFixed(1)}px,0)`;
      d.rot = +s.r.toFixed(1);
      d.style.transform = `${d.pos} rotate(${d.rot}deg)`;
      d.style.backgroundPosition = sticker.frames > 1 ? `${(s.f / (sticker.frames - 1)) * 100}% 0` : '0 0';
      d.style.zIndex = i + 1; d.idx = i;
    }

    set(n) {
      this.target = Math.max(0, Math.min(MAX, n | 0));
      if (!this.W) { this.n = this.target; return; }
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.render(this.target, this.animate && !reduce.matches);
      });
    }

    render(n, anim) {
      const prev = this.n, start = Math.max(0, n - LIVE);
      /* canvas: the oldest ones */
      if (start !== this.drawn) {
        const c = this.canvas.getContext('2d');
        const fw = (IMG.naturalWidth || 600) / sticker.frames, fh = IMG.naturalHeight || 130;
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, this.canvas.width, this.canvas.height);
        if (start && IMG.complete && IMG.naturalWidth) {
          c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
          for (let j = 0; j < start; j++) {
            const s = SLOTS[j];
            c.save();
            c.translate(this.bx + s.x * this.W, this.by + s.y * this.H);
            c.rotate((s.r * Math.PI) / 180);
            c.drawImage(IMG, s.f * fw, 0, fw, fh, -this.w / 2, -this.h / 2, this.w, this.h);
            c.restore();
          }
        } else if (start) {
          ready.then(() => { this.drawn = -1; this.render(this.n, false); });
        }
        this.drawn = start;
      }
      /* live nodes: pool slot = index % LIVE */
      const firstAnim = Math.max(prev, n - ANIM_LAST);
      for (let k = 0; k < LIVE; k++) {
        const d = this.nodes[k], i = start + (((k - (start % LIVE)) + LIVE) % LIVE);
        if (i >= n) {
          if (!d.hidden) { d.hidden = true; d.idx = -1; if (d.a) d.a.cancel(); }
          continue;
        }
        if (d.idx !== i) { if (d.a) d.a.cancel(); this.place(d, i); }
        d.hidden = false;
        /* slapped down: comes in big and tilted, squashes, settles */
        if (anim && i >= firstAnim && i >= prev) {
          d.a = d.animate(popIn(d), { duration: 340, delay: (i - firstAnim) * 22, easing: 'cubic-bezier(.2,.9,.3,1)', fill: 'backwards' });
        }
      }
      /* exits: peel the top few off with ghost nodes */
      if (anim && n < prev) {
        for (let g = 0, i2 = prev - 1; i2 >= n && g < GHOSTS; i2--, g++) {
          const gh = this.ghosts[g];
          if (gh.a) gh.a.cancel();
          this.place(gh, i2);
          gh.style.zIndex = 99; gh.hidden = false;
          gh.a = gh.animate(peel(gh), { duration: 200, delay: g * 18, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
          gh.a.onfinish = () => { gh.hidden = true; gh.a.cancel(); };
        }
      }
      this.n = n;
    }
  }

  return { Pile, bgImage, bgSize };
}
