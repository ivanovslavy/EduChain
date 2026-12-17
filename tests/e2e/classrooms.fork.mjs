// Browser e2e for /classrooms on an anvil FORK of GembaBlockchain testnet — the real Whitelist, the real
// TrackingContract and the real learners, with ClassroomRegistry deployed on the fork only.
//
// The wallet is a stub EIP-1193 provider that forwards EVERYTHING to the fork, including
// eth_sendTransaction: anvil accepts it for impersonated accounts, so no private key exists anywhere.
// Message signing is refused (the page never needs it).
//
//   anvil --fork-url https://rpc1.gembascan.io --port 8546
//   IMPERSONATE=1 RPC_URL=http://127.0.0.1:8546 node blockchain/scripts/deploy-classrooms.cjs   → REGISTRY
//   build the site against the fork:  VITE_RPC_URLS=http://127.0.0.1:8546 + classroomRegistry=REGISTRY in addresses.json
//   npx vite preview --port 4173
//   REGISTRY=0x… PLAYWRIGHT=/path/to/playwright/index.mjs node tests/e2e/classrooms.fork.mjs
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const { ethers } = await import(new URL('../../blockchain/node_modules/ethers/lib.esm/index.js', import.meta.url));

const BASE = process.env.BASE || 'http://127.0.0.1:4173';
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8546';
const REGISTRY = process.env.REGISTRY;
const FOUNDER = '0x5578c75F22dE0bf1caA4BdD46BA28406C696a5dC';
const WHITELIST = '0x76D8ddb79F91df2FB494Ef5375A67F778860AcFE';
const TEACHER = ethers.getAddress('0x7eac4e2000000000000000000000000000000001');
const TEACHER2 = ethers.getAddress('0x7eac4e2000000000000000000000000000000002');
const OUTSIDER = '0x000000000000000000000000000000000000dEaD';
// five arena agents (live, whitelisted, with points) + one who will leave
const LEARNERS = [
  '0x01638ca637e2716643ffdd65c99cBD6De44C69ad', '0xDcF6c12C41D518813Bb4ba486C714130927116b1',
  '0x4cc0430f874fc8f3b31C413B26E33Cc516a860D0', '0x8D49a5beAeEFE3BaEDBB3836687b5983bFFddD6E',
  '0xbaEfe8Aa0D6D4Cb975502Ca2AEa116D53299866d',
];

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!ok) failed++; };

const provider = new ethers.JsonRpcProvider(RPC, 821207, { staticNetwork: true, cacheTimeout: -1 });
if (!/anvil/i.test(await provider.send('web3_clientVersion', []))) throw new Error('refusing: not an anvil fork');
if (!REGISTRY || (await provider.getCode(REGISTRY)) === '0x') throw new Error('REGISTRY missing on the fork');
const REG = new ethers.Contract(REGISTRY, [
  'function isTeacher(address) view returns (bool)', 'function classroomExists(uint256) view returns (bool)',
  'function isMember(uint256,address) view returns (bool)', 'function memberCount(uint256) view returns (uint256)',
  'function getClassroom(uint256) view returns ((uint256 id,address teacher,uint64 createdAt,bool archived,uint256 memberCount))',
], provider);

// ── setup on the fork: two teachers via the REAL Whitelist (signed by the impersonated founder) ────
for (const a of [FOUNDER, TEACHER, TEACHER2, OUTSIDER, ...LEARNERS]) {
  await provider.send('anvil_impersonateAccount', [a]);
  await provider.send('anvil_setBalance', [a, '0x56BC75E2D63100000']);
}
const founder = await provider.getSigner(FOUNDER);
const wl = new ethers.Contract(WHITELIST, ['function addAdmin(address)', 'function isAdmin(address) view returns (bool)'], founder);
for (const t of [TEACHER, TEACHER2]) if (!(await wl.isAdmin(t))) await (await wl.addAdmin(t)).wait();
check('setup: both teachers are teachers in the registry', (await REG.isTeacher(TEACHER)) && (await REG.isTeacher(TEACHER2)));

function walletStub({ addr, rpc }) {
  window.__signed = [];
  const listeners = {};
  let n = 0;
  const forward = async (method, params) => {
    const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params: params || [] }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
    return j.result;
  };
  const SIGN = ['eth_sign', 'personal_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4'];
  const provider = {
    isMetaMask: true,
    async request({ method, params }) {
      if (SIGN.includes(method)) { window.__signed.push(method); const e = new Error('e2e stub: message signing refused'); e.code = 4001; throw e; }
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return [addr];
        case 'eth_chainId': return '0xc87d7';
        case 'net_version': return '821207';
        case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
        case 'wallet_requestPermissions': case 'wallet_getPermissions': return [{ parentCapability: 'eth_accounts' }];
        case 'eth_sendTransaction': { const tx = { ...(params?.[0] || {}), from: addr }; return forward(method, [tx]); }
        default: return forward(method, params);
      }
    },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return provider; },
    removeListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); return provider; },
  };
  window.ethereum = provider;
  const info = { uuid: '00000000-0000-4000-8000-00000000e2e1', name: 'E2E Wallet', icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E', rdns: 'io.educhain.e2e' };
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
}

async function open(browser, addr, path = '/en/classrooms', lang = 'en') {
  const ctx = await browser.newContext({ locale: lang === 'bg' ? 'bg-BG' : 'en-GB' });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(walletStub, { addr, rpc: RPC });
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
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

const rowsOf = async (page) => page.locator('[data-testid="cls-row"]').evaluateAll((els) => els.map((e) => ({ a: e.dataset.address, p: BigInt(e.dataset.points) })));
const waitRows = (page, n) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="cls-row"]').length === k, n, { timeout: 60000 });

const browser = await chromium.launch();
let id;
try {
  // 1) teacher: create, add (with junk), ranking, remove, archive, unarchive
  {
    const { ctx, page } = await open(browser, TEACHER);
    await page.getByTestId('cls-create').click({ timeout: 30000 });
    await page.getByTestId('cls-number').waitFor({ timeout: 60000 });
    id = (await page.getByTestId('cls-number').innerText()).trim();
    check('teacher: the contract gave a six-digit number', /^[1-9]\d{5}$/.test(id), id);
    check('teacher: the URL carries the number', page.url().includes(`c=${id}`));
    check('teacher: the number exists on-chain, managed by the teacher',
      (await REG.classroomExists(BigInt(id))) && (await REG.getClassroom(BigInt(id))).teacher === TEACHER);

    await page.getByTestId('cls-add-text').fill([...LEARNERS, OUTSIDER, 'not-an-address', LEARNERS[0].toLowerCase()].join('\n'));
    const btn = await page.getByTestId('cls-add').innerText();
    check('teacher: the add button counts 6 valid, de-duplicated addresses', /\(6\)/.test(btn), btn);
    check('teacher: the junk token is shown as ignored', (await page.getByText('not-an-address').count()) > 0);
    await page.getByTestId('cls-add').click();
    await waitRows(page, LEARNERS.length);
    const rows = await rowsOf(page);
    check('teacher: 5 learners in the ranking (outsider skipped by the contract)', rows.length === 5 && !rows.some((r) => r.a === OUTSIDER));
    check('teacher: ranking is sorted by points', rows.every((r, i) => i === 0 || rows[i - 1].p >= r.p), rows.map((r) => r.p).join(' ≥ '));
    check('teacher: each row shows a global rank', (await page.locator('[data-testid="cls-row"]').filter({ hasText: /Global #\d+/ }).count()) === 5);
    check('chain: memberCount is 5', (await REG.memberCount(BigInt(id))) === 5n);

    const last = rows[rows.length - 1].a;
    await page.locator(`[data-testid="cls-row"][data-address="${last}"] input[type="checkbox"]`).check();
    await page.getByTestId('cls-remove').click();
    await waitRows(page, 4);
    check('teacher: removed one learner', !(await REG.isMember(BigInt(id), last)));

    await page.getByTestId('cls-archive').click();
    await page.getByTestId('cls-unarchive').waitFor({ timeout: 60000 });
    check('teacher: archived — the add box is gone', (await page.getByTestId('cls-add-text').count()) === 0);
    check('chain: archived', (await REG.getClassroom(BigInt(id))).archived === true);
    await page.getByTestId('cls-unarchive').click();
    await page.getByTestId('cls-archive').waitFor({ timeout: 60000 });
    check('teacher: reopened', (await REG.getClassroom(BigInt(id))).archived === false);
    check('teacher: no message signature was asked for', (await page.evaluate(() => window.__signed.length)) === 0);
    await ctx.close();
  }

  // 2) learner (a live arena agent): sees the classroom under "My classrooms", sees themself, leaves
  {
    const me = LEARNERS[0];
    const { ctx, page } = await open(browser, me, '/bg/classrooms', 'bg');
    const chip = page.getByTestId(`cls-chip-${id}`);
    await chip.waitFor({ timeout: 60000 });
    check('learner (bg): the classroom is listed under „Моите класни стаи“', await chip.isVisible());
    await chip.click();
    await waitRows(page, 4);
    check('learner: own row is marked', (await page.locator(`[data-testid="cls-row"][data-address="${me}"]`).filter({ hasText: /Ти|You/ }).count()) === 1);
    check('learner: no management section', (await page.getByTestId('cls-manage').count()) === 0);
    check('learner: no create button', (await page.getByTestId('cls-create').count()) === 0);
    await page.getByTestId('cls-leave').click();
    await waitRows(page, 3);
    check('learner: left the classroom', !(await REG.isMember(BigInt(id), me)));
    await ctx.close();
  }

  // 3) another teacher: can open by number, cannot manage
  {
    const { ctx, page } = await open(browser, TEACHER2);
    await page.getByTestId('cls-lookup').fill(id);
    await page.getByTestId('cls-open').click();
    await waitRows(page, 3);
    check('other teacher: sees the ranking', (await rowsOf(page)).length === 3);
    check('other teacher: cannot manage it', (await page.getByTestId('cls-manage').count()) === 0);
    await page.getByTestId('cls-lookup').fill('100000');
    await page.getByTestId('cls-open').click();
    await page.getByText('There is no classroom with this number.').waitFor({ timeout: 30000 }).catch(() => {});
    check('unknown number: friendly "not found"', (await page.getByText('There is no classroom with this number.').count()) === 1);
    await ctx.close();
  }

  // 4) not whitelisted: the page is gated
  {
    const { ctx, page } = await open(browser, OUTSIDER);
    await page.waitForTimeout(4000);
    check('outsider: gated — no classroom tools', (await page.getByTestId('cls-lookup').count()) === 0);
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
