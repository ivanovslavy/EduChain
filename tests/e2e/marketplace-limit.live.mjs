// Browser e2e against the LIVE site: marketplace daily limit (ok / limit / whitelist / timer / purchase).
//
// Read-only. The wallet is a stub EIP-1193 provider that answers with a fixed address and forwards reads
// to the public RPC; every signing method is REFUSED and counted — the test fails if the page asks for one.
// No private key is used anywhere.
//
//   PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs node tests/e2e/marketplace-limit.live.mjs
//   env: BASE (default https://educhain.gembait.com), LIMITED (wallet at the listing limit, default 0x8eB8…e298),
//        FREE (whitelisted wallet under the limit, default the deployer 0x5578…a5dC)
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');

const BASE = process.env.BASE || 'https://educhain.gembait.com';
const LIMITED = process.env.LIMITED || '0x8eB8Bf106EbC9834a2586D04F73866C7436Ce298';
const FREE = process.env.FREE || '0x5578c75F22dE0bf1caA4BdD46BA28406C696a5dC';
const OUTSIDER = '0x000000000000000000000000000000000000dEaD';
const RPC = 'https://rpc2.gembascan.io';
const MARKET = '0xF446BF11aB9Fb4f717155f4dc6C3F1445F5C27c1';
const NFT_PREDEFINED = '0x8c05d9Ff72a1053b838BC7a945Aa203d700F0371';
const APPROVE = '0x095ea7b3';
const CREATE721 = '0x4e71b5e3';
const SEL = { canUserList: '0xe39f337a', canUserPurchase: '0x9f45b237', stats: '0x8e58e4a2' };

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!ok) failed++; };

function walletStub({ addr, rpc }) {
  window.__sent = [];   // signing requests (all refused)
  window.__wallet = []; // estimateGas + signing: { method, to, sel } — shows WHICH transaction the page prepared
  const listeners = {};
  let n = 0;
  const forward = async (method, params) => {
    const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params: params || [] }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
    return j.result;
  };
  const SIGN = ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sign', 'personal_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4'];
  const provider = {
    isMetaMask: true,
    async request({ method, params }) {
      if (method === 'eth_estimateGas' || method === 'eth_sendTransaction') {
        const tx = params?.[0] || {};
        window.__wallet.push({ method, to: String(tx.to || '').toLowerCase(), sel: String(tx.data || tx.input || '').slice(0, 10) });
      }
      if (SIGN.includes(method)) { window.__sent.push(method); const e = new Error('e2e stub: signing refused'); e.code = 4001; throw e; }
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return [addr];
        case 'eth_chainId': return '0xc87d7';
        case 'net_version': return '821207';
        case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
        case 'wallet_requestPermissions': case 'wallet_getPermissions': return [{ parentCapability: 'eth_accounts' }];
        default: return forward(method, params);
      }
    },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return provider; },
    removeListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); return provider; },
  };
  window.ethereum = provider;
  const info = { uuid: '00000000-0000-4000-8000-00000000e2e0', name: 'E2E Wallet', icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E', rdns: 'io.educhain.e2e' };
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
}

const word = (v) => BigInt(v).toString(16).padStart(64, '0');

/** Optionally rewrite the marketplace's own limit answers (to test the timer and the purchase limit). */
async function fakeLimits(page, fake) {
  await page.route(/https:\/\/rpc[123]\.gembascan\.io\/?$/, async (route) => {
    const req = route.request().postDataJSON();
    const resp = await route.fetch();
    let body = await resp.json();
    const list = Array.isArray(req) ? req : [req];
    const out = Array.isArray(body) ? body : [body];
    for (const q of list) {
      if (q.method !== 'eth_call') continue;
      const data = String(q.params?.[0]?.data || '').slice(0, 10);
      const r = fake(data, Math.floor(Date.now() / 1000));
      if (r == null) continue;
      const a = out.find((x) => x.id === q.id);
      if (a) { delete a.error; a.result = r; }
    }
    await route.fulfill({ response: resp, json: Array.isArray(body) ? out : out[0] });
  });
}

async function open(browser, { addr, lang = 'en', tz = 'Europe/Sofia', fake }) {
  const ctx = await browser.newContext({ timezoneId: tz, locale: lang === 'bg' ? 'bg-BG' : 'en-GB' });
  const page = await ctx.newPage();
  await page.addInitScript(walletStub, { addr, rpc: RPC });
  if (fake) await fakeLimits(page, fake);
  await page.goto(`${BASE}/${lang}/marketplace`, { waitUntil: 'domcontentloaded' });
  // wagmi reconnects to the announced (EIP-6963) stub by itself; only if it did not, use the site's button.
  const pill = page.getByRole('button', { name: new RegExp(addr.slice(0, 6), 'i') }).first();
  if (!(await pill.waitFor({ timeout: 10000 }).then(() => true).catch(() => false))) {
    await page.locator('header button, nav button').filter({ hasText: /Connect|Свържи|Conectar/i }).first().click();
    const pick = page.getByRole('button', { name: 'E2E Wallet', exact: true });
    await pick.waitFor({ timeout: 15000 });
    await pick.click({ force: true });
    await pill.waitFor({ timeout: 15000 });
  }
  return { ctx, page };
}

const gotoCreate = async (page, lang) => {
  const tab = { en: 'New listing', bg: 'Нова обява', es: 'Nuevo listado' }[lang];
  await page.getByRole('button', { name: tab }).click({ timeout: 30000 });
};

const browser = await chromium.launch();
try {
  // 1) LIVE limit: Slavy's wallet, read-only, in Bulgarian, Sofia time.
  {
    const { ctx, page } = await open(browser, { addr: LIMITED, lang: 'bg' });
    await gotoCreate(page, 'bg');
    const notice = page.getByTestId('limit-list');
    await notice.waitFor({ timeout: 30000 });
    const text = await notice.innerText();
    const disabled = await page.getByTestId('create-listing').isDisabled();
    const now = Math.floor(Date.now() / 1000);
    const live = now < 1796506730;
    if (live) {
      check('limit (live, bg): message shows 3/3 and 23:38:50', /3\/3/.test(text) && /23:38:50/.test(text), JSON.stringify(text));
      check('limit (live, bg): "Create listing" is disabled', disabled);
    } else {
      check('limit window already over — no block expected', false, 'run before 05.12.2026 21:38:50 UTC or set LIMITED');
    }
    check('limit (live): no signature was asked for', (await page.evaluate(() => window.__sent.length)) === 0);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }

  // 2) LIVE ok: a whitelisted wallet under the limit.
  {
    const { ctx, page } = await open(browser, { addr: FREE, lang: 'en' });
    await gotoCreate(page, 'en');
    const btn = page.getByTestId('create-listing');
    await page.waitForFunction(() => { const b = document.querySelector('[data-testid="create-listing"]'); return b && !b.disabled; }, null, { timeout: 30000 }).catch(() => {});
    check('ok (live): "Create listing" is enabled', !(await btn.isDisabled()));
    check('ok (live): no limit message', (await page.getByTestId('limit-list').count()) === 0);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }

  // 3) LIVE not whitelisted: the page gate refuses before the form exists.
  {
    const { ctx, page } = await open(browser, { addr: OUTSIDER, lang: 'en' });
    const denied = await page.getByText('Access denied').first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
    check('whitelist (live): page shows "Access denied", no form', denied && (await page.getByTestId('create-listing').count()) === 0);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }

  // 4) Timer: limit ends in 15 s → the button enables itself, without a reload.
  {
    const T = Math.floor(Date.now() / 1000) + 15;
    const fake = (sel, now) => {
      if (sel === SEL.canUserList) return now < T ? '0x' + word(0) + word(2) : '0x' + word(1) + word(0);
      if (sel === SEL.stats) return now < T ? '0x' + [3, 0, 0, 3, T, 0].map(word).join('') : '0x' + [0, 0, 3, 3, 0, 0].map(word).join('');
      return null;
    };
    const { ctx, page } = await open(browser, { addr: FREE, lang: 'en', fake });
    await gotoCreate(page, 'en');
    await page.getByTestId('limit-list').waitFor({ timeout: 30000 });
    const before = await page.getByTestId('create-listing').isDisabled();
    const text = await page.getByTestId('limit-list').innerText();
    const t0 = Date.now();
    const enabled = await page.waitForFunction(() => { const b = document.querySelector('[data-testid="create-listing"]'); return b && !b.disabled; }, null, { timeout: 40000 }).then(() => true).catch(() => false);
    check('timer: disabled while at the limit, "today at" shown', before && /today at \d\d:\d\d:\d\d/.test(text), JSON.stringify(text));
    check('timer: enabled by itself after the window ends (no reload)', enabled, `${Math.round((Date.now() - t0) / 1000)} s`);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }

  // 5) Purchase limit: "Buy now" is disabled with the message (needs at least one listing by someone else).
  {
    const T = Math.floor(Date.now() / 1000) + 3600 * 30; // tomorrow → date shown too
    const fake = (sel) => {
      if (sel === SEL.canUserPurchase) return '0x' + word(0) + word(2);
      if (sel === SEL.stats) return '0x' + [0, 3, 3, 0, 0, T].map(word).join('');
      return null;
    };
    const { ctx, page } = await open(browser, { addr: FREE, lang: 'en', fake });
    const card = page.locator('button.card.clickable').first();
    const has = await card.waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
    if (!has) check('purchase limit: no listing on the market to open', false);
    else {
      await card.click();
      const notice = page.getByTestId('limit-purchase');
      const shown = await notice.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
      const text = shown ? await notice.innerText() : '';
      check('purchase limit: message 3/3 purchases + date', /3\/3 purchases/.test(text) && /on \d\d\/\d\d\/\d{4} at/.test(text), JSON.stringify(text));
      check('purchase limit: "Buy now" is disabled', await page.getByTestId('buy-now').isDisabled());
    }
    check('purchase limit: no signature was asked for', (await page.evaluate(() => window.__sent.length)) === 0);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }

  // 6) Approve is skipped when the marketplace is already approved: #31 (getApproved == marketplace).
  //    The page must go straight to createERC721Listing (it reverts in estimateGas — FREE is not the owner — so nothing is signed).
  // 7) …and is still asked for when it is not: #5 of FREE, getApproved == 0 → approve (refused by the stub).
  for (const [id, expectApprove] of [['31', false], ['5', true]]) {
    const { ctx, page } = await open(browser, { addr: FREE, lang: 'en' });
    await gotoCreate(page, 'en');
    await page.waitForFunction(() => { const b = document.querySelector('[data-testid="create-listing"]'); return b && !b.disabled; }, null, { timeout: 30000 });
    await page.getByRole('button', { name: 'Predefined NFTs' }).click();
    await page.locator('input[type="number"]').first().fill(id);
    await page.locator('input[type="number"]').nth(1).fill('0.01');
    await page.getByTestId('create-listing').click();
    await page.waitForFunction(() => window.__wallet.length > 0, null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const log = await page.evaluate(() => window.__wallet);
    const first = log[0] || {};
    if (expectApprove) {
      check(`approve needed (#${id}, not approved): first wallet request is approve on the NFT`, first.sel === APPROVE && first.to === NFT_PREDEFINED.toLowerCase(), JSON.stringify(log));
    } else {
      check(`approve skipped (#${id}, already approved): no approve, straight to createERC721Listing`, !log.some((x) => x.sel === APPROVE) && first.sel === CREATE721 && first.to === MARKET.toLowerCase(), JSON.stringify(log));
    }
    const sent = await page.evaluate(() => window.__sent.length);
    check(`#${id}: signing requests = ${expectApprove ? 1 : 0} (refused by the stub, nothing broadcast)`, sent === (expectApprove ? 1 : 0), `${sent}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
