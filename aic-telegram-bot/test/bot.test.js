import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ethers } from 'ethers';

import { loadConfig } from '../src/config.js';
import { Db, stringifySafe, parseSafe } from '../src/db.js';
import { validateAddress } from '../src/util.js';
import { Chain, guardTx, parseMintReceipt, mintIface, tokenIface } from '../src/chain.js';
import { BawAdapter, BawError } from '../src/baw/adapter.js';
import { Engine, checkPreview } from '../src/engine.js';

const execFileP = promisify(execFile);
const USER = '0x1111111111111111111111111111111111111111';
const REF = '0x2222222222222222222222222222222222222222';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aic-test-'));

function makeCfg(dir, extra = {}) {
  const cfg = loadConfig({
    TELEGRAM_BOT_TOKEN: 'test-token-not-real',
    REFERRER_ADDRESS: REF,
    DRY_RUN: 'false',
    DATA_DIR: dir,
    JOB_GAP_SEC: '0',
    ...extra,
  }, { envFile: path.join(dir, '.env') });
  cfg.dataDir = dir;
  cfg.envFile = path.join(dir, '.env');
  return cfg;
}

function mintReceipt(cfg, { owed = false, hash = '0x' + 'a'.repeat(64) } = {}) {
  const agentId = 12345n;
  const logs = [
    {
      address: cfg.project.tokenContract,
      topics: tokenIface.encodeEventLog('Transfer', [ethers.ZeroAddress, USER, 1000n]).topics,
      data: tokenIface.encodeEventLog('Transfer', [ethers.ZeroAddress, USER, 1000n]).data,
    },
    {
      address: cfg.project.mintContract,
      ...mintIface.encodeEventLog('InviteQuota', [REF, USER, 2n, 12n]),
    },
    {
      address: cfg.project.mintContract,
      ...mintIface.encodeEventLog('Minted', [USER, agentId, 1n, 10n, 43600000000000000n, REF, 872000000000000n, 218000000000000n]),
    },
  ];
  return { status: 1, hash, logs };
}

class FakeBaw {
  constructor(cfg) {
    this.cfg = cfg; this.activeTx = 0; this.calls = [];
    this.previewError = null; this.executeNoHash = false; this.sellFails = false;
    this.loggedOutDirs = new Set();
  }
  walletDirFor(id) { return path.join(this.cfg.dataDir, 'wallets', String(id)); }
  ownerDir() { return path.join(this.cfg.dataDir, 'wallets', '_owner'); }
  async isLoggedIn(dir) { return !this.loggedOutDirs.has(dir); }
  async status(dir) { return this.loggedOutDirs.has(dir) ? 'UNCONNECTED' : 'CONNECTED'; }
  async signout(dir) { this.loggedOutDirs.add(dir); return { status: 'LOGGED_OUT' }; }
  async contractPreview(dir, { from, to, valueWei, inputData }) {
    this.calls.push(['preview', to, inputData.slice(0, 10)]);
    if (this.previewError) throw this.previewError;
    return { requestId: `req-${this.calls.length}`, to, from, inputData, value: valueWei.toString() };
  }
  async contractExecute(dir, requestId) {
    this.calls.push(['execute', requestId]);
    // sell selector
    const preview = this.calls.filter((c) => c[0] === 'preview').at(-1);
    if (this.sellFails && preview?.[2] === '0x791ac947') {
      throw new BawError('sell revert', { preBroadcast: true });
    }
    if (this.executeNoHash) return { status: 'submitted' };
    return { txHash: '0x' + 'b'.repeat(64) };
  }
  async txHistory() { return []; }
}

function makeChain(cfg, { netUsd = 0.5, paidOnce = false, balanceAfter = null, costBnb = null } = {}) {
  const chain = new Chain(cfg, null);
  cfg.project.tokenContract = '0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD';
  let balanceCalls = 0;
  chain.verifyContracts = async () => ({ token: cfg.project.tokenContract });
  chain.eligibility = async () => ({
    opened: true, hasAgent: true, handle: 'user.ai',
    agentId: 12345n, minted: paidOnce ? 10n : 0n, quota: 20n,
    paidOnce, remaining: 10n,
  });
  chain.agentInfo = async () => ({ hasAgent: true, handle: 'ref.ai', agentId: 999n });
  chain.mintParameters = async () => ({ expectedStart: 1n, minTokens: 0n, deadline: 2000000000n });
  chain.estimate = async () => ({
    costBnb: costBnb ?? ethers.parseEther('0.0436'), estTokens: 1000n,
    sellBnb: ethers.parseEther('0.042'), netBnb: ethers.parseEther('0.0016'),
    bnbPriceUsd: 450, netUsd, costUsd: 19.62,
  });
  chain.balanceBnb = async () => {
    balanceCalls++;
    if (balanceAfter !== null && balanceCalls > 1) return balanceAfter;
    return ethers.parseEther('1');
  };
  chain.tokenBalance = async () => 1000n;
  chain.quoteSell = async () => ethers.parseEther('0.042');
  chain.bnbPriceUsd = async () => 450;
  chain.simulate = async () => '0x';
  chain.isContract = async () => false;
  chain.receipt = async (hash) => mintReceipt(cfg, { hash });
  chain.waitReceipt = async (hash) => mintReceipt(cfg, { hash });
  return chain;
}

function makeJob(db, cfg, extra = {}) {
  const job = {
    id: db.nextId('job'), userId: 42, chatId: 42, createdAt: Date.now(),
    status: 'queued', kind: 'normal', mode: 'normal',
    walletAddress: USER, referrer: REF, payout: { status: 'NONE' }, logs: [],
    consentMaxCostWei: ((ethers.parseEther('0.0436') * 102n) / 100n).toString(),
    ...extra,
  };
  db.putJob(job); db.saveSync();
  return job;
}

test('db: atomic save + BigInt round-trip', () => {
  const dir = tmp();
  const db = new Db(dir); db.load();
  db.data.jobs.x = { id: 'x', amount: 123n };
  db.saveSync();
  const db2 = new Db(dir); db2.load();
  assert.equal(db2.data.jobs.x.amount, 123n);
  assert.equal(parseSafe(stringifySafe({ a: 5n })).a, 5n);
});

test('config: project addresses changeable via env, token blank allowed', () => {
  const cfg = loadConfig({
    MINT_CONTRACT_ADDRESS: '0x3333333333333333333333333333333333333333',
    TOKEN_CONTRACT_ADDRESS: '', SHARES_PER_JOB: '10', PROJECT_NAME: 'Test ($TST)',
  }, { envFile: '/nonexistent/.env' });
  assert.equal(cfg.project.mintContract, '0x3333333333333333333333333333333333333333');
  assert.equal(cfg.project.tokenContract, '0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD');
  const defaults = loadConfig({}, { envFile: '/nonexistent/.env' });
  assert.equal(defaults.project.mintContract, '0x028Eeea180c2Bc0174e3599D2E5f2532a49854C6');
  assert.equal(cfg.project.sharesPerJob, 10);
  assert.equal(cfg.dryRun, true);
});

test('validateAddress: checksum enforced, zero refused', () => {
  const good = ethers.getAddress('0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae');
  assert.equal(validateAddress(good).ok, true);
  assert.equal(validateAddress(good.toLowerCase()).ok, true);
  assert.equal(validateAddress('0x123').ok, false);
  assert.equal(validateAddress(ethers.ZeroAddress).ok, false);
});

test('guardTx + checkPreview fail closed on mismatch/risk', () => {
  const cfg = makeCfg(tmp());
  cfg.project.tokenContract = '0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD';
  const chain = new Chain(cfg, null);
  const tx = chain.buildMint({ shares: 10, referrer: REF, maxCost: 100n, value: 100n, expectedStart: 55617n, minTokens: 0n, deadline: 2000000000n });
  assert.equal(mintIface.getFunction('mint').selector, '0xb2aed6f9');
  assert.equal(guardTx(tx, tx, cfg.project), true);
  const bad = { ...tx, to: REF };
  assert.throws(() => guardTx(bad, tx, cfg.project));
  assert.equal(checkPreview({ requestId: 'r1', to: tx.to, inputData: tx.data }, tx, USER), 'r1');
  assert.throws(() => checkPreview({ requestId: 'r1', to: REF }, tx, USER));
  assert.throws(() => checkPreview({ requestId: 'r1', riskLevel: 'high' }, tx, USER));
  assert.throws(() => checkPreview({ simulation: false, requestId: 'r1' }, tx, USER));
});

test('parseMintReceipt: Neiro Minted event proves referrer and payment', () => {
  const cfg = makeCfg(tmp());
  cfg.project.tokenContract = '0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD';
  const parsed = parseMintReceipt(mintReceipt(cfg, { owed: true }), cfg.project);
  assert.equal(parsed.minted.minter, USER);
  assert.equal(parsed.referral.referrer, REF);
  assert.equal(parsed.referral.referrerPaid, 872000000000000n);
  assert.equal(parsed.inviteQuota.quotaAdded, 2n);
  assert.equal(parsed.tokenReceived, 1000n);
});

test('keyring hook blocks @napi-rs/keyring import', async () => {
  const hook = path.resolve('src/baw/block-keyring.mjs');
  const { stdout } = await execFileP(process.execPath, [
    '-e', "import('@napi-rs/keyring').then(()=>console.log('NOT BLOCKED')).catch(e=>console.log('blocked:'+(e.code||e.message)))",
  ], { env: { ...process.env, NODE_OPTIONS: `--import=${hook}` } });
  assert.match(stdout, /blocked:/);
});

test('baw adapter: fake runner parsing + login wait uses no slot', async () => {
  const cfg = makeCfg(tmp(), { MAX_PARALLEL_BAW: '1' });
  let concurrent = 0; let maxConcurrent = 0;
  const runner = async (args) => {
    concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((r) => setTimeout(r, 20));
    concurrent--;
    if (args[1] === 'signin') return { code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: { qrCodeId: 'P-1', urlForWeb: 'https://example.com/qr' } }) };
    if (args[1] === 'agent-id') return { code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: { claimed: true, agentId: 'x.ai' } }) };
    if (args[1] === 'settings') return { code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: { devMode: { enabled: true, expiresAt: '2027-01-01' } } }) };
    return { code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: { status: 'CONNECTED' } }) };
  };
  const baw = new BawAdapter(cfg, { runner });
  const dir = baw.walletDirFor('job1');
  const login = await baw.signin(dir);
  assert.equal(login.qrCodeId, 'P-1');
  assert.equal((await baw.agentId(dir)).agentId, 'x.ai');
  assert.equal((await baw.settings(dir)).devMode.enabled, true);
  // Two long login waits in parallel despite MAX_PARALLEL_BAW=1
  await Promise.all([baw.verifyWait(dir, 'P-1'), baw.verifyWait(dir, 'P-1')]);
  assert.equal(maxConcurrent, 2);
  // env isolation
  const env = baw.envFor(dir);
  assert.equal(env.HOME, dir);
  assert.match(env.BINANCE_BAW_DIR, /wallets\/job1\/\.baw$/);
  assert.match(env.NODE_OPTIONS, /block-keyring/);
});

test('engine: normal flow mint->approve->sell->payout, double payout blocked', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  db.data.owner.address = REF;
  const baw = new FakeBaw(cfg);
  const chain = makeChain(cfg, { balanceAfter: ethers.parseEther('0.999') });
  const messages = [];
  const engine = new Engine({ cfg, db, baw, chain, notify: async (j, t) => messages.push(t) });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'awaiting_payout_address');
  assert.ok(job.mintTx && job.sellTx && job.approveTx);
  assert.equal(await baw.isLoggedIn(baw.walletDirFor(job.id)), false); // logged out after job
  job.payout.address = USER;
  await engine.payOut(job);
  assert.equal(job.payout.status, 'SENT');
  assert.equal(job.status, 'completed');
  const callsBefore = baw.calls.length;
  await engine.payOut(job); // second click: no new send
  assert.equal(baw.calls.length, callsBefore);
  assert.ok(messages.some((m) => /কোন ওয়ালেট ঠিকানায়/.test(m)));
});


test('engine: refreshed mint quote cannot exceed the user-approved max BNB', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  const baw = new FakeBaw(cfg);
  const higherCost = ethers.parseEther('0.05');
  const engine = new Engine({ cfg, db, baw, chain: makeChain(cfg, { costBnb: higherCost }), notify: async () => {} });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /সম্মত সর্বোচ্চ BNB value/);
  assert.equal(baw.calls.length, 0);
});

test('engine: realized net cost over cap holds payout after mint and sell', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  const baw = new FakeBaw(cfg);
  const engine = new Engine({ cfg, db, baw, chain: makeChain(cfg, { balanceAfter: ethers.parseEther('0.99') }), notify: async () => {} });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'hold');
  assert.equal(job.payout.status, 'HOLD');
  assert.ok(job.mintTx && job.sellTx);
});

test('engine: repeat mint gets no payout', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  const baw = new FakeBaw(cfg);
  const engine = new Engine({
    cfg, db, baw, chain: makeChain(cfg, { paidOnce: true, balanceAfter: ethers.parseEther('0.999') }),
    notify: async () => {},
  });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.kind, 'repeat');
  assert.equal(job.status, 'completed');
  assert.equal(job.payout.status, 'SKIPPED_REPEAT');
});

test('engine: HOLD when final net cost over limit, no auto payout', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  const baw = new FakeBaw(cfg);
  const engine = new Engine({
    cfg, db, baw, chain: makeChain(cfg, { balanceAfter: ethers.parseEther('0.99') }),
    notify: async () => {},
  });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'hold');
  assert.equal(job.payout.status, 'HOLD');
  await engine.payOut(job); // not admin-approved: stays HOLD
  assert.equal(job.payout.status, 'HOLD');
});

test('engine: sell failure -> sell-retry succeeds without new mint', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load(); db.data.owner.address = REF;
  const baw = new FakeBaw(cfg); baw.sellFails = true;
  const chain = makeChain(cfg, { balanceAfter: ethers.parseEther('0.999') });
  const engine = new Engine({ cfg, db, baw, chain, notify: async () => {} });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'minted_sell_failed');
  const mintTx = job.mintTx;
  baw.sellFails = false; baw.loggedOutDirs.delete(baw.walletDirFor(job.id));
  job.mode = 'sell_retry'; job.status = 'queued';
  await engine.runJob(job);
  assert.equal(job.mintTx, mintTx);
  assert.equal(job.slippagePercentUsed, 8); // doubled, max 10
  assert.equal(job.status, 'awaiting_payout_address');
});

test('engine: payout UNKNOWN on missing hash, NONE on preview failure', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load(); db.data.owner.address = REF;
  const baw = new FakeBaw(cfg);
  const chain = makeChain(cfg, { balanceAfter: ethers.parseEther('0.999') });
  const engine = new Engine({ cfg, db, baw, chain, notify: async () => {}, notifyAdmins: async () => {} });
  engine.hashRetryMs = 10;
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  job.payout.address = USER;
  baw.previewError = new BawError('preview failed: address book', { preBroadcast: true });
  await assert.rejects(() => engine.payOut(job));
  assert.equal(job.payout.status, 'NONE'); // retryable
  baw.previewError = null;
  baw.executeNoHash = true;
  await engine.payOut(job);
  assert.equal(job.payout.status, 'UNKNOWN'); // never auto-resend
  const calls = baw.calls.length;
  await engine.payOut(job);
  assert.equal(baw.calls.length, calls);
});

test('engine: queue runs one at a time, position/ETA reported', async () => {
  const dir = tmp(); const cfg = makeCfg(dir);
  const db = new Db(dir); db.load();
  const baw = new FakeBaw(cfg);
  const engine = new Engine({ cfg, db, baw, chain: makeChain(cfg), notify: async () => {} });
  const a = makeJob(db, cfg); const b = makeJob(db, cfg);
  a.status = 'queued'; a.queueAt = 1; b.status = 'queued'; b.queueAt = 2;
  db.saveSync();
  const pos = engine.queuePosition(b.id);
  assert.equal(pos.ahead, 1);
  assert.ok(pos.etaSec > 0);
});

test('engine: DRY_RUN previews only, no payout lock consumed', async () => {
  const dir = tmp(); const cfg = makeCfg(dir, { DRY_RUN: 'true' });
  const db = new Db(dir); db.load(); db.data.owner.address = REF;
  const baw = new FakeBaw(cfg);
  const engine = new Engine({ cfg, db, baw, chain: makeChain(cfg), notify: async () => {} });
  const job = makeJob(db, cfg);
  await engine.runJob(job);
  assert.equal(job.status, 'completed');
  assert.equal(job.payout.status, 'DRY_RUN');
  assert.equal(Object.keys(db.data.payoutLocks.agentWallet).length, 0);
  assert.ok(baw.calls.every((c) => c[0] === 'preview'));
});
