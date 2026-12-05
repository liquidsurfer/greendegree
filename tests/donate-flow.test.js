/**
 * /donate page script (src/scripts/donate/flow.js) in Node with a minimal fake
 * DOM: just what the script touches, recording listeners so tests can fire
 * them. Carries over every guarantee of the old inline-script tests (Yoco
 * returns, the Back-arrow loop, charge body unchanged, keepalive) and adds the
 * step flow and the donation reference.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const REF = 'GD-7K4M';
const SECRET = 'A'.repeat(21) + '_' + 'b'.repeat(20) + '-';
const FLOW_URL = new URL('../src/scripts/donate/flow.js', import.meta.url);
const tick = () => new Promise((resolve) => setImmediate(resolve));
let loads = 0;

async function loadDonate({
  search = '',
  storage = {},
  chargeStatus = 200,
  referenceStatus = 200,
  donorFails = false,
  navigation,
  historyState = null,
  historyLength = 2,
} = {}) {
  const listeners = new Map();
  const on = (target) => (type, fn) => {
    if (!listeners.has(target)) listeners.set(target, {});
    (listeners.get(target)[type] ||= []).push(fn);
  };
  const page = { redirectedTo: '', href: '', fetches: [], focused: '', storage: { ...storage }, history: [] };
  const elements = {};
  const make = (key) => {
    const attrs = {};
    const node = {
      id: key,
      dataset: {},
      style: { setProperty() {} },
      classes: new Set(),
      hidden: false,
      disabled: false,
      value: '',
      textContent: '',
      classList: {
        add: (c) => node.classes.add(c),
        remove: (c) => node.classes.delete(c),
        contains: (c) => node.classes.has(c),
        toggle: (c, force) => ((force ?? !node.classes.has(c)) ? node.classes.add(c) : node.classes.delete(c)),
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      hasAttribute: (k) => k in attrs,
      focus() { page.focused = key; },
      animate: () => ({ cancel() {} }),
      getAnimations: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      appendChild: (child) => child,
      querySelector: (sel) => el(`${key} ${sel}`),
      querySelectorAll: (sel) => [el(`all ${sel}`)],
      closest: (sel) => el(`${key} < ${sel}`),
    };
    node.addEventListener = on(node);
    return node;
  };
  const el = (key) => (elements[key] ||= make(key));
  const root = el('dn');
  Object.assign(root.dataset, { sticker: 'sticker.svg', snapUrl: 'https://pos.snapscan.io/qr/irhy7PWk', snapPrefill: 'false' });
  root.querySelectorAll = (sel) => [el(`all ${sel}`)];

  const historyApi = {
    state: historyState,
    length: historyLength,
    pushState(state) { historyApi.state = state; page.history.push(['pushState', state]); },
    replaceState(state, title, url) { historyApi.state = state; page.history.push(['replaceState', state, url]); },
    back() { page.history.push(['back']); },
    go(delta) { page.history.push(['go', delta]); },
  };
  const window = {
    location: {
      search,
      pathname: '/donate',
      replace: (url) => { page.redirectedTo = url; },
      set href(url) { page.href = url; },
    },
    // reduced motion: the hand-off animation is skipped; everything else is a phone (no fine pointer)
    matchMedia: (query) => ({ matches: query.includes('reduced-motion'), addEventListener() {} }),
    navigation,
    scrollTo() {},
    isSecureContext: true,
  };
  window.addEventListener = on(window);
  const document = {
    getElementById: (id) => el(id),
    querySelector: (sel) => el(sel),
    querySelectorAll: () => [],
    createElement: (tag) => make(`new ${tag}`),
    body: { style: {} },
  };
  document.addEventListener = on(document);

  const pending = [];
  const fetch = (url, init) => {
    page.fetches.push({ url, init });
    let p;
    if (url === '/api/reference') {
      p = referenceStatus === 200
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ reference: REF, secret: SECRET }) })
        : Promise.resolve({ ok: false, status: referenceStatus, json: async () => ({ error: 'x' }) });
    } else if (url === '/api/donor' && donorFails) {
      p = Promise.reject(new Error('offline'));
    } else if (url === '/api/charge' && chargeStatus !== 200) {
      p = Promise.resolve({ ok: false, status: chargeStatus, json: async () => ({ error: 'unavailable' }) });
    } else {
      p = Promise.resolve({ ok: true, status: 200, json: async () => ({ redirectUrl: 'https://c.yoco.com/checkout/ch_abc', attemptId: ATTEMPT }) });
    }
    pending.push(p.catch(() => {}));
    return p;
  };

  Object.assign(globalThis, {
    window,
    document,
    history: historyApi,
    sessionStorage: {
      getItem: (key) => (key in page.storage ? page.storage[key] : null),
      setItem: (key, value) => { page.storage[key] = String(value); },
      removeItem: (key) => { delete page.storage[key]; },
    },
    fetch,
    requestAnimationFrame: () => 0,
    ResizeObserver: class { observe() {} },
    Image: class { decode() { return Promise.resolve(); } },
    getComputedStyle: () => ({ backgroundColor: 'transparent' }),
  });
  Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 0 }, configurable: true, writable: true });

  loads += 1;
  await import(`${FLOW_URL.href}?load=${loads}`);

  return Object.assign(page, {
    el,
    root,
    window,
    document,
    historyApi,
    listenerCount: (target, type) => (listeners.get(target)?.[type] || []).length,
    fire(target, type, event = {}) {
      for (const fn of listeners.get(target)?.[type] || []) fn({ preventDefault() {}, currentTarget: target, ...event });
    },
    click(id) { this.fire(el(id), 'click'); },
    goto(step) {
      this.fire(root, 'click', { target: { closest: (sel) => (sel === '[data-goto]' ? { dataset: { goto: step } } : null) } });
    },
    submit(id) { this.fire(el(id), 'submit'); },
    async settle() {
      for (let i = 0; i < 3; i += 1) {
        await Promise.all(pending);
        for (let j = 0; j < 5; j += 1) await tick();
      }
    },
    /* name → contact → pay, the way a donor walks it */
    async toPay({ name = '', contact = '' } = {}) {
      this.click('dn-next');
      el('dn-name').value = name;
      this.submit('dn-form-name');
      el('dn-contact').value = contact;
      this.submit('dn-form-contact');
      await this.settle();
    },
    text: (sel) => String(el(`all ${sel}`).textContent),
    step: () => root.dataset.step,
    urls() { return this.fetches.map((call) => call.url); },
    body(url) { return JSON.parse(this.fetches.find((call) => call.url === url).init.body); },
  });
}

describe('donate flow: steps', () => {
  it('starts on step 1 with a clean entry and no requests', async () => {
    const page = await loadDonate();
    assert.equal(page.step(), 'amount');
    assert.deepEqual(page.fetches, []);
    assert.deepEqual(page.historyApi.state, { dn: 'amount', depth: 0 });
  });

  it('each step is a history entry, so phone back goes one step back', async () => {
    const page = await loadDonate();
    page.click('dn-next');
    assert.equal(page.step(), 'name');
    assert.deepEqual(page.historyApi.state, { dn: 'name', depth: 1 });
    page.submit('dn-form-name');
    assert.deepEqual(page.historyApi.state, { dn: 'contact', depth: 2 });
    page.click('dn-back');
    assert.deepEqual(page.history.at(-1), ['back']);
    page.fire(page.window, 'popstate', { state: { dn: 'name', depth: 1 } });
    assert.equal(page.step(), 'name');
  });

  it('touch devices never get the keyboard pushed at them: the heading takes focus', async () => {
    const page = await loadDonate();
    page.click('dn-next');
    assert.equal(page.focused, 'dn [data-scr="name"] h1');
  });

  it('wheel and arrow keys belong to the page, not the count', async () => {
    const page = await loadDonate();
    page.fire(page.document, 'keydown', { key: 'ArrowUp' });
    page.fire(page.document, 'wheel', { deltaY: 400 });
    assert.equal(page.text('[data-count]'), '5');
    assert.equal(page.listenerCount(page.document, 'wheel'), 0);
  });

  it('a −/+ click moves one step (mousedown does not double it)', async () => {
    const page = await loadDonate();
    page.fire(page.el('dn-inc'), 'mousedown');
    page.fire(page.el('dn-inc'), 'mouseup');
    page.click('dn-inc');
    assert.equal(page.text('[data-count]'), '6');
    assert.equal(page.text('[data-amt]'), 'R900');
  });

  it('a reload on a step carries on there with the answers', async () => {
    const page = await loadDonate({
      historyState: { dn: 'eft', depth: 3 },
      storage: { gd_flow: JSON.stringify({ count: 12, name: 'Thandi', contact: '', kind: 'email', ref: REF }) },
    });
    assert.equal(page.step(), 'eft');
    assert.equal(page.text('[data-amt]'), 'R1 800');
    assert.equal(page.text('[data-ref]'), REF);
    assert.equal(page.el('dn-name').value, 'Thandi');
    assert.deepEqual(page.fetches, [], 'the reference is not made twice');
  });

  it('a stale saved count or flow is ignored on a plain visit', async () => {
    const page = await loadDonate({ storage: { gd_count: '30', gd_flow: JSON.stringify({ count: 30 }) } });
    assert.equal(page.text('[data-count]'), '5');
    assert.equal(page.storage.gd_count, undefined);
    assert.equal(page.storage.gd_flow, JSON.stringify({ count: 5, name: '', contact: '', kind: 'email', ref: '', refSecret: '' }));
  });
});

describe('donate flow: the reference', () => {
  it('is made when the contact step is submitted, with the amount and the optional details', async () => {
    const page = await loadDonate();
    page.click('dn-inc');
    await page.toPay({ name: '  Thandi  ', contact: 'thandi@example.org' });
    assert.deepEqual(page.urls(), ['/api/reference']);
    assert.deepEqual(page.body('/api/reference'), { amountInCents: 90000, name: 'Thandi', contact: 'thandi@example.org' });
    assert.equal(page.step(), 'pay');
    assert.equal(page.text('[data-ref]'), REF);
    assert.ok(!page.root.classes.has('is-noref'));
  });

  it('a mistyped contact asks to fix or clear it; clearing it goes on', async () => {
    const page = await loadDonate();
    page.click('dn-next');
    page.submit('dn-form-name');
    page.el('dn-contact').value = 'not a contact';
    page.submit('dn-form-contact');
    assert.deepEqual(page.fetches, []);
    assert.match(page.el('dn-contact-error').textContent, /clear it to stay anonymous/);
    assert.equal(page.step(), 'contact');
    page.el('dn-contact').value = '';
    page.submit('dn-form-contact');
    await page.settle();
    assert.equal(page.step(), 'pay');
  });

  it('cell numbers are checked as phone numbers', async () => {
    const page = await loadDonate();
    page.click('dn-next');
    page.submit('dn-form-name');
    page.el('all [data-kind]').dataset.kind = 'cell';
    page.click('all [data-kind]');
    page.el('dn-contact').value = '082 123 4567';
    page.submit('dn-form-contact');
    await page.settle();
    assert.equal(page.body('/api/reference').contact, '082 123 4567');
    assert.equal(page.el('dn-contact').type, 'tel');
  });

  it('when it fails the donor still reaches the pay step, with the "use your name" fallback', async () => {
    const page = await loadDonate({ referenceStatus: 503 });
    await page.toPay();
    assert.equal(page.step(), 'pay');
    assert.ok(page.root.classes.has('is-noref'));
    assert.equal(page.text('[data-ref]'), '');
  });
});

describe('donate flow: card (Yoco)', () => {
  it('charge first (body unchanged), then /api/donor with details and reference, then Yoco', async () => {
    const page = await loadDonate();
    await page.toPay({ name: 'Thandi', contact: 'thandi@example.org' });
    page.click('dn-pay-card');
    await page.settle();
    assert.deepEqual(page.urls(), ['/api/reference', '/api/charge', '/api/device', '/api/donor']);
    assert.deepEqual(page.body('/api/charge'), { amountInCents: 75000 }, 'charge body is unchanged');
    assert.deepEqual(page.body('/api/donor'), { attemptId: ATTEMPT, name: 'Thandi', contact: 'thandi@example.org', reference: REF, referenceSecret: SECRET });
    assert.equal(page.fetches.find((call) => call.url === '/api/donor').init.keepalive, true);
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('an anonymous donor with a reference sends only the reference', async () => {
    const page = await loadDonate();
    await page.toPay();
    page.click('dn-pay-card');
    await page.settle();
    assert.deepEqual(page.body('/api/donor'), { attemptId: ATTEMPT, name: '', contact: '', reference: REF, referenceSecret: SECRET });
  });

  it('anonymous with no reference goes straight to Yoco, no donor call', async () => {
    const page = await loadDonate({ referenceStatus: 503 });
    await page.toPay();
    page.click('dn-pay-card');
    await page.settle();
    assert.ok(!page.urls().includes('/api/donor'));
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('saves the count, answers and step depth before leaving for Yoco', async () => {
    const page = await loadDonate();
    page.click('dn-inc');
    await page.toPay({ name: 'Sipho' });
    page.click('dn-pay-card');
    await page.settle();
    assert.equal(page.storage.gd_count, '6');
    assert.equal(page.storage.gd_depth, '3');
    assert.equal(page.storage.gd_attempt, ATTEMPT);
    assert.deepEqual(JSON.parse(page.storage.gd_flow), { count: 6, name: 'Sipho', contact: '', kind: 'email', ref: REF, refSecret: SECRET });
  });

  it('Back from Yoco (pageshow) re-enables a button the click had disabled', async () => {
    const page = await loadDonate();
    await page.toPay();
    const btn = page.el('dn-pay-card');
    page.click('dn-pay-card');
    assert.equal(btn.disabled, true, 'click disables while /api/charge runs');
    await page.settle();
    assert.equal(btn.disabled, true, 'still disabled as the page is left for Yoco');
    page.fire(page.window, 'pageshow', { persisted: true });
    assert.equal(btn.disabled, false);
  });

  it('a 503 from /api/charge shows the card-unavailable note on the pay step', async () => {
    const page = await loadDonate({ chargeStatus: 503 });
    await page.toPay();
    page.click('dn-pay-card');
    await page.settle();
    assert.ok(page.root.classes.has('is-failed'));
    assert.match(page.el('dn-fail-sub').textContent, /^Card payments aren’t available right now/);
    assert.equal(page.el('dn-pay-card').disabled, false);
    assert.equal(page.el('dn-yoco').hidden, true, 'SnapScan and EFT lead');
    assert.equal(page.el('dn-or').textContent, 'pay another way');
  });

  it('a failing /api/donor still goes to Yoco', async () => {
    const page = await loadDonate({ donorFails: true });
    await page.toPay({ name: 'Sipho' });
    page.click('dn-pay-card');
    await page.settle();
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });
});

describe('donate flow: Yoco returns', () => {
  const flow = JSON.stringify({ count: 8, name: 'Sipho', contact: '', kind: 'email', ref: REF, refSecret: SECRET });

  it('?failed=true: the pay step with the declined note, answers restored, focus on the note', async () => {
    const page = await loadDonate({ search: '?failed=true', storage: { gd_count: '12', gd_flow: flow } });
    assert.equal(page.step(), 'pay');
    assert.ok(page.root.classes.has('is-failed'));
    assert.match(page.el('dn-fail-sub').textContent, /^Nothing was taken from your account/);
    assert.equal(page.text('[data-amt]'), 'R1 800');
    assert.equal(page.text('[data-ref]'), REF, 'same reference');
    assert.ok(!page.text('[data-ref]').includes(SECRET), 'the secret is never painted');
    assert.equal(page.focused, 'dn-fail-title');
    assert.equal(page.storage.gd_count, undefined, 'saved count is cleared once read');
    page.click('dn-retry');
    assert.ok(!page.root.classes.has('is-failed'));
    assert.equal(page.focused, 'dn-pay-card');
  });

  it('?cancelled=true: the pay step, no failure, focus not moved, then "No payment was made."', async () => {
    const page = await loadDonate({ search: '?cancelled=true', storage: { gd_count: '20', gd_flow: flow } });
    assert.equal(page.step(), 'pay');
    assert.equal(page.text('[data-count]'), '20');
    assert.ok(!page.root.classes.has('is-failed'));
    assert.equal(page.focused, '');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(page.el('dn-cancelnote').textContent, 'No payment was made.');
  });

  it('?donated=true: thank you with the restored count; the saved answers are forgotten', async () => {
    const one = await loadDonate({ search: '?donated=true', storage: { gd_count: '1', gd_flow: flow } });
    assert.equal(one.step(), 'done');
    assert.equal(one.el('dn-donesub').textContent, 'Your 1 pencil case is on its way.');
    assert.equal(one.storage.gd_flow, undefined);

    const many = await loadDonate({ search: '?donated=true', storage: { gd_count: '7' } });
    assert.equal(many.el('dn-donesub').textContent, 'Your 7 pencil cases are on their way.');

    const lost = await loadDonate({ search: '?donated=true' });
    assert.equal(lost.el('dn-donesub').textContent, 'Your donation is on its way.');
  });

  it('a card retry after a failed return still links with the restored secret', async () => {
    const page = await loadDonate({ search: '?failed=true', storage: { gd_flow: flow } });
    page.click('dn-retry');
    page.click('dn-pay-card');
    await page.settle();
    assert.equal(page.body('/api/donor').referenceSecret, SECRET);
  });

  it('after success, back to a step entry never reopens the pay step', async () => {
    const page = await loadDonate({ search: '?donated=true', storage: { gd_count: '3' } });
    page.fire(page.window, 'popstate', { state: { dn: 'pay', depth: 2 } });
    assert.equal(page.step(), 'amount');
  });

  describe('Back-arrow loop (Yoco sits behind the return page)', () => {
    const YOCO_BEHIND = { canGoBack: false, canGoForward: false };
    const returnUrl = (flag) => `?${flag}=true&attempt=${ATTEMPT}`;
    const confirms = (page) => page.fetches.filter((call) => call.url === '/api/confirm');
    const went = (page) => page.history.filter(([kind]) => kind === 'go');
    const replaced = (page) => page.history.filter(([kind]) => kind === 'replaceState');

    for (const [flag, signal] of [['cancelled', 'cancel'], ['failed', 'failure'], ['donated', 'success']]) {
      it(`?${flag}: first return confirms once, cleans the URL and stays put`, async () => {
        const page = await loadDonate({ search: returnUrl(flag), navigation: YOCO_BEHIND });
        assert.equal(confirms(page).length, 1);
        assert.deepEqual(JSON.parse(confirms(page)[0].init.body), { attemptId: ATTEMPT, signal });
        assert.equal(replaced(page).length, 1);
        assert.equal(replaced(page)[0][2], '/donate');
        assert.deepEqual(went(page), [], 'a fresh return never navigates');
        assert.deepEqual(JSON.parse(page.storage.gd_returns), [`${ATTEMPT}:${signal}`]);
      });

      it(`?${flag}: Yoco bouncing Back to the same return steps over Yoco, no second confirm, no charge`, async () => {
        const first = await loadDonate({ search: returnUrl(flag), navigation: YOCO_BEHIND });
        const again = await loadDonate({ search: returnUrl(flag), storage: first.storage, navigation: YOCO_BEHIND });
        assert.equal(confirms(again).length, 0);
        assert.ok(!again.fetches.some((call) => call.url === '/api/charge'), 'never starts a payment');
        assert.deepEqual(went(again), [['go', -2]]);
        assert.equal(again.redirectedTo, '');
      });
    }

    it('the skip also steps over the step entries left before Yoco', async () => {
      const first = await loadDonate({ search: returnUrl('cancelled'), storage: { gd_depth: '3' }, navigation: YOCO_BEHIND });
      const again = await loadDonate({ search: returnUrl('cancelled'), storage: first.storage, navigation: YOCO_BEHIND });
      assert.deepEqual(went(again), [['go', -5]]);
    });

    it('cancel then a real payment on the same checkout: both outcomes are recorded, no skip', async () => {
      const cancelled = await loadDonate({ search: returnUrl('cancelled'), navigation: YOCO_BEHIND });
      const paid = await loadDonate({ search: returnUrl('donated'), storage: cancelled.storage, navigation: YOCO_BEHIND });
      assert.equal(confirms(paid).length, 1);
      assert.equal(JSON.parse(confirms(paid)[0].init.body).signal, 'success');
      assert.deepEqual(went(paid), []);
      assert.equal(paid.step(), 'done');
    });

    it('a repeat return stays put when the history shape is not certain', async () => {
      const first = await loadDonate({ search: returnUrl('cancelled') });
      for (const navigation of [undefined, { canGoBack: false, canGoForward: true }, { canGoBack: true, canGoForward: false }]) {
        const again = await loadDonate({ search: returnUrl('cancelled'), storage: first.storage, navigation });
        assert.deepEqual(went(again), [], JSON.stringify(navigation));
        assert.equal(confirms(again).length, 0);
      }
    });

    it('a bounce still shows the outcome and restores the amount, in case the skip is a no-op', async () => {
      const first = await loadDonate({ search: returnUrl('failed'), storage: { gd_count: '9' }, navigation: YOCO_BEHIND });
      const again = await loadDonate({ search: returnUrl('failed'), storage: { ...first.storage, gd_count: '9' }, navigation: YOCO_BEHIND });
      assert.ok(again.root.classes.has('is-failed'));
      assert.equal(again.text('[data-count]'), '9');
    });

    it('a plain visit or a bfcache restore never navigates or charges', async () => {
      const page = await loadDonate({ storage: { gd_returns: JSON.stringify([`${ATTEMPT}:cancel`]) }, navigation: YOCO_BEHIND });
      page.fire(page.window, 'pageshow', { persisted: true });
      assert.deepEqual(went(page), []);
      assert.deepEqual(page.fetches, []);
      assert.equal(page.redirectedTo, '');
    });

    it('keeps only the last 10 handled returns and survives junk in storage', async () => {
      const junk = await loadDonate({ search: returnUrl('cancelled'), storage: { gd_returns: '{oops' } });
      assert.deepEqual(JSON.parse(junk.storage.gd_returns), [`${ATTEMPT}:cancel`]);
      const full = Array.from({ length: 10 }, (_, i) => `old-${i}:cancel`);
      const page = await loadDonate({ search: returnUrl('cancelled'), storage: { gd_returns: JSON.stringify(full) } });
      const kept = JSON.parse(page.storage.gd_returns);
      assert.equal(kept.length, 10);
      assert.equal(kept.at(-1), `${ATTEMPT}:cancel`);
    });
  });
});

describe('donate flow: offline payments', () => {
  it('"I\'ve paid" only shows a thank-you: no request, nothing recorded as received', async () => {
    const page = await loadDonate();
    await page.toPay();
    const before = page.fetches.length;
    page.goto('eft');
    assert.equal(page.step(), 'eft');
    page.goto('thanks');
    assert.equal(page.step(), 'thanks');
    assert.equal(page.fetches.length, before);
  });

  it('copying the reference copies the reference', async () => {
    const page = await loadDonate();
    await page.toPay();
    let copied = '';
    globalThis.navigator = { clipboard: { writeText: async (text) => { copied = text; } }, maxTouchPoints: 0 };
    const btn = page.el('copy-ref');
    btn.setAttribute('data-copy-ref', '');
    btn.setAttribute('data-copy-label', 'reference');
    page.fire(page.root, 'click', { target: { closest: (sel) => (sel.includes('[data-copy-ref]') ? btn : null) } });
    await page.settle();
    assert.equal(copied, REF);
    assert.equal(btn.textContent, 'copied');
  });
});
