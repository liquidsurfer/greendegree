/* /donate — one question per screen.
   amount → name → contact → pay (→ snap | eft → thanks) ; Yoco success → done.

   History: every step is a pushState entry carrying { dn: step, depth }, so the
   phone's back gesture goes back one step, not off the page. A reload restores
   the step and answers from sessionStorage (gd_flow).

   Payments: unchanged contract with /api/charge (card) and /api/confirm (return).
   The donation reference comes from /api/reference when the contact step is
   submitted. If it doesn't arrive in REF_TIMEOUT_MS the donor goes on anyway:
   card still works, SnapScan and EFT fall back to "use your name". */

import { makePileKit, MAX } from './pile.js';

const RATE = 150;
const REF_TIMEOUT_MS = 4000;
const REF_RE = /^GD-[2-9A-HJKMNP-Z]{4}$/;
const FLOW_KEY = 'gd_flow';
const STEPS = ['amount', 'name', 'contact', 'pay', 'snap', 'eft', 'done', 'thanks'];
const FLOW_STEPS = new Set(['name', 'contact', 'pay', 'snap', 'eft']);
const PAY_STEPS = new Set(['pay', 'snap', 'eft']);
const PROGRESS = { name: 50, contact: 75, pay: 100, snap: 100, eft: 100 };
const PREV = { name: 'amount', contact: 'name', pay: 'contact', snap: 'pay', eft: 'pay', thanks: 'pay' };
const BACK_LABEL = { snap: 'other ways to pay', eft: 'other ways to pay' };

const FAIL_DECLINED    = 'Nothing was taken from your account. You can try SnapScan or a bank transfer instead.';
const FAIL_UNAVAILABLE = 'Card payments aren’t available right now and nothing was taken. SnapScan and bank transfer still work.';
const FAIL_NO_REDIRECT = 'We couldn’t open the card payment page, so nothing was taken. Try again, or use SnapScan or a bank transfer.';
const CONTACT_INVALID  = 'That doesn’t look like an email or phone number. Fix it, or clear it to stay anonymous.';

const root = document.getElementById('dn');
const $ = (id) => document.getElementById(id);
const $$ = (sel) => root.querySelectorAll(sel);

const amountScr = root.querySelector('[data-scr="amount"]');
const flowEl = $('dn-flow');
const stageEl = $('dn-stage');
const pstageEl = $('dn-pstage');
const miniPc = $('dn-mini-pc');
const range = $('dn-range');
const nameInput = $('dn-name');
const contactInput = $('dn-contact');
const contactErr = $('dn-contact-error');
const payCardBtn = $('dn-pay-card');
const snapScr = $('dn-snap');

const SNAP_URL = root.dataset.snapUrl || '';
const SNAP_PREFILL = root.dataset.snapPrefill === 'true';

const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
const desk = window.matchMedia('(min-width: 900px)');
const finePointer = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/* refSecret: proves to /api/donor that this tab made the reference. Never shown. */
const st = { count: 5, name: '', contact: '', kind: 'email', ref: '', refSecret: '', step: 'amount' };
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/* ---------- storage (sessionStorage: this tab only) ---------- */
function store(key, value) { try { sessionStorage.setItem(key, value); } catch (e) { /* private mode */ } }
function read(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
function drop(key) { try { sessionStorage.removeItem(key); } catch (e) { /* private mode */ } }

function saveFlow() {
  store(FLOW_KEY, JSON.stringify({ count: st.count, name: st.name, contact: st.contact, kind: st.kind, ref: st.ref, refSecret: st.refSecret }));
}
function loadFlow() {
  let saved;
  try { saved = JSON.parse(read(FLOW_KEY) || 'null'); } catch (e) { saved = null; }
  if (!saved || typeof saved !== 'object') return null;
  return saved;
}
function restore(saved) {
  if (!saved) return;
  const c = Number(saved.count);
  if (Number.isInteger(c) && c >= 1 && c <= MAX) st.count = c;
  if (typeof saved.name === 'string') st.name = saved.name.slice(0, 80);
  if (typeof saved.contact === 'string') st.contact = saved.contact.slice(0, 254);
  if (saved.kind === 'cell' || saved.kind === 'email') st.kind = saved.kind;
  if (typeof saved.ref === 'string' && REF_RE.test(saved.ref)) {
    st.ref = saved.ref;
    st.refSecret = typeof saved.refSecret === 'string' && SECRET_RE.test(saved.refSecret) ? saved.refSecret : '';
  }
}

/* ---------- painting ---------- */
const fmt = (n) => 'R' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const cases = (n) => (n === 1 ? 'pencil case' : 'pencil cases');
const each = (sel, fn) => $$(sel).forEach(fn);

const kit = makePileKit({ src: root.dataset.sticker, frames: 3, aspect: 130 / 200 });
const pile = new kit.Pile(stageEl);
let panelPile = null;
miniPc.style.backgroundImage = kit.bgImage;
miniPc.style.backgroundSize = kit.bgSize;

function ensurePanelPile() {
  if (panelPile || !desk.matches) return;
  panelPile = new kit.Pile(pstageEl, { animate: false });
  panelPile.set(st.count);
}

function snapHref() {
  if (!SNAP_PREFILL || !SNAP_URL) return SNAP_URL;
  const q = new URLSearchParams();
  if (st.ref) q.set('id', st.ref);
  q.set('amount', String(st.count * RATE * 100));
  return SNAP_URL + (SNAP_URL.indexOf('?') === -1 ? '?' : '&') + q.toString();
}

function paint() {
  const c = st.count, amount = fmt(c * RATE);
  each('[data-count]', (e) => { e.textContent = c; });
  each('[data-label]', (e) => { e.textContent = cases(c); });
  each('[data-amt]', (e) => { e.textContent = amount; });
  each('[data-equips]', (e) => { e.textContent = c === 1 ? 'equips 1 child' : `equips ${c} children`; });
  each('[data-ref]', (e) => { e.textContent = st.ref; });
  each('[data-from]', (e) => { e.textContent = st.name ? `from ${st.name}` : 'anonymous'; });
  each('[data-snap-link]', (a) => { a.setAttribute('href', snapHref()); });
  root.classList.toggle('is-noref', !st.ref);

  range.value = String(c);
  range.setAttribute('aria-valuetext', `${c} ${cases(c)}, ${amount}`);
  range.style.setProperty('--p', `${((c - 1) / (MAX - 1)) * 100}%`);
  $('dn-mini').setAttribute('aria-label', `change amount, now ${c} ${cases(c)}, ${amount}`);
  $('dn-donesub').textContent = c === 1 ? 'Your 1 pencil case is on its way.' : `Your ${c} pencil cases are on their way.`;

  pile.set(c);
  if (panelPile) panelPile.set(c);
}

/* ---------- steps ---------- */
function depth() { return (history.state && Number.isInteger(history.state.depth)) ? history.state.depth : 0; }

function show(step, mode, { focus = true } = {}) {
  if (STEPS.indexOf(step) === -1) step = 'amount';
  st.step = step;
  root.dataset.step = step;
  each('[data-scr]', (s) => { s.classList.toggle('is-on', s.dataset.scr === step); });
  flowEl.classList.toggle('is-on', FLOW_STEPS.has(step));
  if (FLOW_STEPS.has(step)) {
    $('dn-progress').style.width = `${PROGRESS[step]}%`;
    $('dn-back-label').textContent = BACK_LABEL[step] || 'back';
    ensurePanelPile();
  }
  if (mode === 'push') history.pushState({ dn: step, depth: depth() + 1 }, '');
  else if (mode === 'replace') history.replaceState({ dn: step, depth: depth() }, '');
  window.scrollTo(0, 0);
  saveFlow();
  paint();
  if (PAY_STEPS.has(step) && !st.ref) ensureRef();
  if (focus) focusStep(step);
}

/* Keyboard rule: never autofocus a field on touch (the iOS keyboard would
   cover half the screen before the donor has read the question). Desktop
   gets the field; everyone else gets the heading, for screen readers. */
function focusStep(step) {
  const scr = root.querySelector(`[data-scr="${step}"]`);
  if (!scr) return;
  const input = scr.querySelector('input');
  if (input && finePointer()) { input.focus({ preventScroll: true }); return; }
  const h = scr.querySelector('h1');
  if (h) h.focus({ preventScroll: true });
}

window.addEventListener('popstate', (e) => {
  const step = e.state && e.state.dn;
  if (!step) return;
  /* after a success, never reopen the pay step with the button live */
  if (st.step === 'done' && step !== 'done') { show('amount', 'replace'); return; }
  show(step, null);
});

/* "← back" in the bar: one history step when there is one, else the previous screen */
$('dn-back').addEventListener('click', () => {
  if (depth() > 0) history.back();
  else show(PREV[st.step] || 'amount', 'replace');
});

/* the round ← on step 1 leaves the flow, past every step entry */
let leaving = false;
window.addEventListener('pagehide', () => { leaving = true; });
root.querySelector('[data-leave]').addEventListener('click', () => {
  const d = depth();
  document.body.style.transition = 'opacity 110ms ease';
  document.body.style.opacity = '0';
  setTimeout(() => {
    if (history.length > d + 1) history.go(-(d + 1));
    else window.location.href = '/';
    /* nothing behind us after all (opened in a new tab, say): go home */
    setTimeout(() => { if (!leaving) window.location.href = '/'; }, 800);
  }, 110);
});

root.addEventListener('click', (e) => {
  const t = e.target.closest('[data-goto]');
  if (!t) return;
  e.preventDefault();
  show(t.dataset.goto, 'push');
});

/* ---------- step 1: amount ---------- */
let lastBuzz = 0;
function buzz(c) {
  /* Android Chrome. iOS Safari has no vibrate API: silent there. */
  if (!navigator.vibrate) return;
  const now = performance.now();
  if (c === MAX) { navigator.vibrate([10, 40, 14]); lastBuzz = now; return; }
  if (now - lastBuzz > 35) { navigator.vibrate(6); lastBuzz = now; }
}

function setCount(n, fromButton) {
  n = Math.max(1, Math.min(MAX, n));
  if (n === st.count) return;
  st.count = n;
  paint();
  buzz(n);
  saveFlow();
  /* the slider announces itself (aria-valuetext); −/+ speak through a polite live region */
  if (fromButton) $('dn-live').textContent = `${n} ${cases(n)}, ${fmt(n * RATE)}`;
}

range.addEventListener('input', () => setCount(parseInt(range.value, 10), false));

/* −/+ : one step per click (mouse, touch or keyboard); hold to repeat. */
function holdRepeat(btn, dir) {
  let timer, interval, repeated = false;
  const start = () => {
    repeated = false;
    clearTimeout(timer);
    clearInterval(interval);
    timer = setTimeout(() => {
      repeated = true;
      interval = setInterval(() => setCount(st.count + dir, true), 80);
    }, 500);
  };
  const stop = () => { clearTimeout(timer); clearInterval(interval); };
  btn.addEventListener('click', () => {
    if (repeated) { repeated = false; return; }
    setCount(st.count + dir, true);
  });
  btn.addEventListener('mousedown', start);
  btn.addEventListener('mouseup', stop);
  btn.addEventListener('mouseleave', stop);
  btn.addEventListener('touchstart', (e) => {
    e.preventDefault();
    setCount(st.count + dir, true);
    start();
  }, { passive: false });
  btn.addEventListener('touchend', stop);
  btn.addEventListener('touchcancel', stop);
}
holdRepeat($('dn-inc'), 1);
holdRepeat($('dn-dec'), -1);

/* "next": the tray flies to where the amount lives on the next screen.
   Phone: into the sticker in the "N · R___ change" badge. Desktop: onto the
   left panel's tray. The next screen is switched on underneath first, so the
   target is measured for real. Step 1 lifts out as a transparent fixed layer
   while the tray travels. Transform and opacity only. */
let collapsing = false;
function collapse(done) {
  if (reduce.matches || !stageEl.animate) { done(); return; }
  collapsing = true;
  window.scrollTo(0, 0);
  amountScr.classList.add('is-leaving');
  const r = stageEl.getBoundingClientRect();
  done();
  const onDesk = desk.matches;
  const target = onDesk ? pstageEl : miniPc;
  const t = target.getBoundingClientRect();
  if (!r.width || !t.width) { finish(); return; }
  const sc = onDesk ? Math.min(t.width / r.width, t.height / r.height) : (t.width / r.width) * 1.6;
  const dx = (t.left + t.width / 2) - (r.left + r.width / 2);
  const dy = (t.top + t.height / 2) - (r.top + r.height / 2);
  const land = onDesk ? null : miniPc;
  const landPile = onDesk && panelPile ? panelPile.layer : null;
  if (land) land.style.opacity = '0';
  if (landPile) landPile.style.opacity = '0';
  amountScr.querySelectorAll('.dn-top, .dn-readout, .dn-right').forEach((el) => {
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, fill: 'forwards' });
  });
  stageEl.animate(
    [{ backgroundColor: getComputedStyle(stageEl).backgroundColor }, { backgroundColor: 'rgba(0,0,0,0)' }],
    { duration: 200, fill: 'forwards' },
  );
  const a = stageEl.animate(
    [{ transform: 'none' }, { transform: `translate(${dx}px, ${dy}px) scale(${sc})`, opacity: onDesk ? 1 : 0.85 }],
    { duration: onDesk ? 380 : 440, easing: 'cubic-bezier(.55,0,.15,1)', fill: 'forwards' },
  );
  a.onfinish = finish;
  a.oncancel = finish;

  function finish() {
    if (!collapsing) return;
    collapsing = false;
    amountScr.classList.remove('is-leaving');
    amountScr.getAnimations({ subtree: true }).forEach((x) => x.cancel());
    if (landPile) landPile.style.opacity = '';
    if (land) {
      land.style.opacity = '';
      land.animate(
        [{ transform: 'scale(1.7) rotate(-14deg)' }, { transform: 'scale(.88) rotate(-4deg)', offset: 0.55 }, { transform: 'scale(1) rotate(-6deg)' }],
        { duration: 320, easing: 'ease-out' },
      );
    }
  }
}

$('dn-next').addEventListener('click', () => {
  if (collapsing) return;
  collapse(() => show('name', 'push'));
});

/* ---------- steps 2 and 3: one button, "skip" while empty, "next" once typed ---------- */
function syncToggle(input) {
  const btn = input.closest('form').querySelector('[data-toggle]');
  const has = input.value.trim() !== '';
  btn.classList.toggle('is-ghost', !has);
  btn.querySelector('[data-toggle-l]').textContent = has ? 'next' : 'skip';
}
[nameInput, contactInput].forEach((input) => {
  input.addEventListener('input', () => {
    syncToggle(input);
    if (input === contactInput) setContactError('');
  });
});

$('dn-form-name').addEventListener('submit', (e) => {
  e.preventDefault();
  st.name = nameInput.value.trim().slice(0, 80);
  show('contact', 'push');
});

function setKind(kind) {
  st.kind = kind;
  each('[data-kind]', (b) => { b.setAttribute('aria-pressed', b.dataset.kind === kind ? 'true' : 'false'); });
  $('dn-kind-label').textContent = kind === 'cell' ? 'cell number' : 'email';
  if (kind === 'cell') {
    contactInput.type = 'tel'; contactInput.inputMode = 'tel'; contactInput.autocomplete = 'tel';
  } else {
    contactInput.type = 'email'; contactInput.inputMode = 'email'; contactInput.autocomplete = 'email';
  }
  setContactError('');
}
each('[data-kind]', (b) => b.addEventListener('click', () => { setKind(b.dataset.kind); contactInput.focus(); }));

/* Same rules as lib/donor-details.js. Checked on submit only; never blocks "skip". */
function contactLooksValid(value, kind) {
  if (kind === 'email' || value.indexOf('@') !== -1) {
    return value.length <= 254 && /^[^\s@<>"]+@[^\s@<>".]+(?:\.[^\s@<>".]+)*\.[^\s@<>".]{2,}$/.test(value);
  }
  const digits = value.replace(/\D/g, '').length;
  return value.length <= 32 && /^\+?[0-9 ().-]+$/.test(value) && digits >= 7 && digits <= 15;
}
function setContactError(message) {
  contactErr.textContent = message;
  contactInput.setAttribute('aria-invalid', message ? 'true' : 'false');
}

$('dn-form-contact').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = contactInput.value.trim();
  if (value && !contactLooksValid(value, st.kind)) {
    setContactError(CONTACT_INVALID);
    contactInput.focus();
    return;
  }
  setContactError('');
  st.contact = value;
  const btn = e.currentTarget.querySelector('[data-toggle]');
  const label = btn.querySelector('[data-toggle-l]');
  btn.disabled = true;
  label.textContent = 'one moment…';
  ensureRef().then(() => {
    btn.disabled = false;
    syncToggle(contactInput);
    show('pay', 'push');
  });
});

/* ---------- the reference ---------- */
let refPromise = null;
let refTries = 0;
/* Made once per visit. Resolves either way, never rejects, within REF_TIMEOUT_MS. */
function ensureRef() {
  if (st.ref) return Promise.resolve();
  if (refPromise) return refPromise;
  if (refTries >= 3) return Promise.resolve();
  refTries += 1;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, REF_TIMEOUT_MS);
  const request = fetch('/api/reference', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amountInCents: st.count * RATE * 100, name: st.name, contact: st.contact }),
    signal: ctrl ? ctrl.signal : undefined,
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && typeof data.reference === 'string' && REF_RE.test(data.reference)) {
        st.ref = data.reference;
        st.refSecret = typeof data.secret === 'string' && SECRET_RE.test(data.secret) ? data.secret : '';
        saveFlow();
        paint();
      }
    })
    .catch(() => {});
  const timeout = new Promise((resolve) => { setTimeout(resolve, REF_TIMEOUT_MS + 50); });
  refPromise = Promise.race([request, timeout]).then(() => {
    clearTimeout(timer);
    refPromise = null;
  });
  return refPromise;
}

/* ---------- card (Yoco) ---------- */
function setLoading(on) {
  payCardBtn.disabled = on;
}

function setFailed(on, message) {
  root.classList.toggle('is-failed', on);
  $('dn-failnote').hidden = !on;
  $('dn-retry').hidden = !on;
  $('dn-yoco').hidden = on;
  $('dn-or').textContent = on ? 'pay another way' : 'or pay yourself';
  if (on) {
    $('dn-fail-sub').textContent = message || FAIL_DECLINED;
    $('dn-cancelnote').textContent = '';
    $('dn-fail-title').focus({ preventScroll: true });
  }
}
$('dn-retry').addEventListener('click', () => {
  setFailed(false);
  payCardBtn.focus();
});

function cleanAttempt(value) {
  if (!value) return '';
  const cut = String(value).split('?')[0].split('&')[0];
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cut) ? cut : '';
}

/* After /api/charge: name, contact and the reference, keyed by its attemptId.
   keepalive lets it finish after we leave for Yoco; we wait at most 1.5s so it
   never holds up payment. */
function saveDetails(attemptId) {
  const sent = fetch('/api/donor', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId, name: st.name, contact: st.contact, reference: st.ref || undefined, referenceSecret: st.refSecret || undefined }),
  }).catch(() => {});
  const timeout = new Promise((resolve) => { setTimeout(resolve, 1500); });
  return Promise.race([sent, timeout]);
}

/* Coarse device note for fixing payment problems (lib/client-device.js). Fire and forget. */
function saveDevice(attemptId) {
  let applePay = null;
  try { applePay = window.ApplePaySession ? !!window.ApplePaySession.canMakePayments() : false; } catch (e) { /* unknown */ }
  fetch('/api/device', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId, applePay, touch: navigator.maxTouchPoints > 1 }),
  }).catch(() => {});
}

payCardBtn.addEventListener('click', () => {
  setLoading(true);
  $('dn-cancelnote').textContent = '';
  fetch('/api/charge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amountInCents: st.count * RATE * 100 }),
  })
    .then((r) => r.json().then((data) => ({ ok: r.ok, status: r.status, data })))
    .then((res) => {
      const data = res.data || {};
      if (res.ok && data.redirectUrl) {
        /* replace(), not href: pushing a history entry here leaves /donate
           sandwiched inside Yoco's own redirect chain, so pressing back
           bounces between the two instead of leaving the site.
           Keep the referrer: Yoco matches it against the verified domain.
           Do not switch this navigation to noreferrer. */
        const go = () => { window.location.replace(data.redirectUrl); };
        /* So the amount, answers and reference survive the trip to Yoco,
           and the bounce guard knows how many step entries sit behind us. */
        store('gd_count', String(st.count));
        store('gd_depth', String(depth()));
        saveFlow();
        const attemptId = cleanAttempt(data.attemptId);
        if (attemptId) {
          store('gd_attempt', attemptId);
          try { saveDevice(attemptId); } catch (e) { /* never block payment */ }
          if (st.name || st.contact || st.ref) {
            saveDetails(attemptId).then(go, go);
            return;
          }
        }
        go();
        return;
      }
      setLoading(false);
      setFailed(true, res.status === 503 ? FAIL_UNAVAILABLE : FAIL_NO_REDIRECT);
    })
    .catch(() => {
      setLoading(false);
      setFailed(true, FAIL_NO_REDIRECT);
    });
});

/* Back from Yoco can restore this page from the back/forward cache with the
   button still disabled from the click that left. Re-enable it. */
window.addEventListener('pageshow', () => {
  setLoading(false);
  document.body.style.opacity = '';
  leaving = false;
});

/* ---------- SnapScan QR on touch ---------- */
const showQrBtn = $('dn-show-qr');
showQrBtn.addEventListener('click', () => {
  const open = !snapScr.classList.contains('is-qr');
  snapScr.classList.toggle('is-qr', open);
  showQrBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  showQrBtn.textContent = open ? 'hide QR code' : 'show QR code instead';
});

/* ---------- copy buttons: "copied" for 1.6s, announced politely ---------- */
const copyLive = $('dn-copylive');
function announce(message) {
  copyLive.textContent = '';
  setTimeout(() => { copyLive.textContent = message; }, 50);
}
root.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy], [data-copy-ref], [data-copy-amt]');
  if (!btn) return;
  let value = btn.getAttribute('data-copy') || '';
  if (btn.hasAttribute('data-copy-ref')) value = st.ref;
  if (btn.hasAttribute('data-copy-amt')) value = String(st.count * RATE);
  if (!value) return;
  const label = btn.getAttribute('data-copy-label') || 'value';
  const copied = () => {
    btn.textContent = 'copied';
    btn.classList.add('is-copied');
    announce(`${label} copied`);
    clearTimeout(btn.dnTimer);
    btn.dnTimer = setTimeout(() => { btn.textContent = 'copy'; btn.classList.remove('is-copied'); }, 1600);
  };
  const selectInstead = () => {
    const node = document.getElementById(btn.getAttribute('data-copy-target'));
    if (!node || !window.getSelection) return;
    const r = document.createRange();
    r.selectNodeContents(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    announce(`${label} selected`);
  };
  const clip = navigator.clipboard;
  if (clip && window.isSecureContext) clip.writeText(value).then(copied, selectInstead);
  else selectInstead();
});

desk.addEventListener('change', () => { if (FLOW_STEPS.has(st.step)) ensurePanelPile(); });

/* ============================================================
   Start: a Yoco return, a reload on a step, or a fresh visit.
   The query string is only a hint: /api/confirm checks the checkout
   with Yoco and writes the outcome.
   ============================================================ */
const params = new URLSearchParams(window.location.search);

/* Returns this tab has already handled, as "attempt:signal" (last 10). */
function handledReturns() {
  let list;
  try { list = JSON.parse(read('gd_returns') || '[]'); } catch (e) { list = []; }
  return Array.isArray(list) ? list : [];
}

/* Set when Yoco sends us a return we've already handled: see the end. */
let bounced = false;

function recordReturn(signal) {
  let attempt = cleanAttempt(params.get('attempt'));
  if (!attempt) attempt = cleanAttempt(read('gd_attempt'));
  if (!attempt) return;
  drop('gd_attempt');
  const key = `${attempt}:${signal}`;
  const seen = handledReturns();
  if (seen.indexOf(key) !== -1) { bounced = true; return; }
  seen.push(key);
  store('gd_returns', JSON.stringify(seen.slice(-10)));
  fetch('/api/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: attempt, signal }),
  }).catch(() => {});
}

function fillInputs() {
  nameInput.value = st.name;
  contactInput.value = st.contact;
  setKind(st.kind);
  syncToggle(nameInput);
  syncToggle(contactInput);
}

/* The count saved before leaving for Yoco. Read once, then cleared, on every load. */
const savedCount = parseInt(read('gd_count'), 10) || 0;
drop('gd_count');

const donated = params.get('donated') === 'true';
const failed = params.get('failed') === 'true';
const cancelled = params.get('cancelled') === 'true';

if (donated || failed || cancelled) {
  /* Every Yoco return lands on the pay step (or done), never on step 1. */
  restore(loadFlow());
  if (savedCount >= 1 && savedCount <= MAX) st.count = savedCount;
  const savedDepth = parseInt(read('gd_depth'), 10) || 0;
  fillInputs();

  if (donated) {
    show('done', null, { focus: false });
    if (!savedCount) $('dn-donesub').textContent = 'Your donation is on its way.';
    recordReturn('success');
    /* after success, back must not reopen the pay step: forget the answers */
    drop(FLOW_KEY);
    history.replaceState({ dn: 'done', depth: 0 }, '', window.location.pathname);
  } else {
    show('pay', null, { focus: false });
    if (failed) {
      setFailed(true, FAIL_DECLINED);
      recordReturn('failure');
    } else {
      /* Also what an expired Yoco checkout looks like. Announce, don't move focus. */
      setTimeout(() => { $('dn-cancelnote').textContent = 'No payment was made.'; }, 300);
      recordReturn('cancel');
    }
    history.replaceState({ dn: 'pay', depth: 0 }, '', window.location.pathname);
  }

  /* Back-arrow loop. The Yoco checkout sits right behind this page in history
     (we left with replace(), Yoco came back with a new entry), and behind
     Yoco sit the step entries from before we left. Back loads Yoco, and Yoco
     sends a finished checkout straight back to its return URL, so the donor
     lands here again with a return we've already handled. Step over Yoco and
     the step entries to the page before /donate. Only when the Navigation API
     confirms the shape: no forward entry (Yoco's redirect cut it off) and
     nothing same-origin behind us (Yoco is). Otherwise stay: no harm, just no
     skip. Navigation only: nothing here ever starts a payment. */
  const nav = window.navigation;
  if (bounced && nav && nav.canGoForward === false && nav.canGoBack === false) {
    history.go(-(savedDepth + 2));
  }
} else {
  const step = history.state && history.state.dn;
  const saved = loadFlow();
  if (step && step !== 'done' && saved) {
    /* a reload (or back/forward) on a step: carry on where they were */
    restore(saved);
    fillInputs();
    show(step, null, { focus: false });
  } else {
    drop(FLOW_KEY);
    history.replaceState({ dn: 'amount', depth: 0 }, '');
    show('amount', null, { focus: false });
  }
}
