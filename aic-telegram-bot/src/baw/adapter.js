import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Semaphore, deepFind } from '../util.js';
import { redactSecrets } from '../config.js';

/**
 * ALL baw CLI calls live in this one file.
 *
 * Isolation model (verified against @binance/agentic-wallet 1.13.1):
 *  - each wallet gets its own folder: HOME=<dir>, BINANCE_BAW_DIR=<dir>/.baw
 *  - baw tries @napi-rs/keyring (global "baw"/"agentSessionId") and falls
 *    back to encrypted session.json in BINANCE_BAW_DIR when keyring fails;
 *  - we force that fallback on macOS *and* Linux by injecting
 *    NODE_OPTIONS=--import=block-keyring.mjs, whose ESM loader hooks throw
 *    on '@napi-rs/keyring' and 'keytar' imports.
 * Long login waits do NOT consume the MAX_PARALLEL_BAW semaphore.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BLOCK_HOOK = path.join(HERE, 'block-keyring.mjs');

export class BawError extends Error {
  constructor(message, { code = '', stdout = '', stderr = '', preBroadcast = false } = {}) {
    super(message);
    this.code = code; this.stdout = stdout; this.stderr = stderr;
    // true when the failure surely happened before any broadcast
    // (preview failed, address-book block, not logged in, bad params…)
    this.preBroadcast = preBroadcast;
  }
}

const PRE_BROADCAST_HINTS = [
  'not logged in', 'not_logged_in', 'session expired', 'address book', 'addressbook',
  'preview', 'invalid', 'insufficient', 'developer mode', 'devmode', 'quota',
  'simulation failed', 'revert', 'unauthorized', 'permission',
];
export function looksPreBroadcast(text) {
  const t = String(text || '').toLowerCase();
  return PRE_BROADCAST_HINTS.some((h) => t.includes(h));
}

export function resolveBawBin(cfg) {
  if (cfg.bawBin) return cfg.bawBin;
  const local = path.join(cfg.root, 'node_modules', '.bin', 'baw');
  if (fs.existsSync(local)) return local;
  return 'baw'; // global install on PATH
}

export class BawAdapter {
  constructor(cfg, { runner = null } = {}) {
    this.cfg = cfg;
    this.bin = resolveBawBin(cfg);
    this.semaphore = new Semaphore(cfg.maxParallelBaw);
    this.runner = runner; // injectable for tests: async (args, opts) => {stdout, stderr, code}
    this.activeTx = 0;    // contract-call executes in flight (for graceful stop)
  }

  walletDirFor(jobId) {
    return path.join(this.cfg.dataDir, 'wallets', String(jobId));
  }
  ownerDir() { return path.join(this.cfg.dataDir, 'wallets', '_owner'); }
  ownerStagingDir() { return path.join(this.cfg.dataDir, 'wallets', '_owner_staging'); }

  envFor(dir) {
    fs.mkdirSync(path.join(dir, '.baw'), { recursive: true });
    const hookUrl = pathToFileURL(BLOCK_HOOK).href;
    return {
      ...process.env,
      HOME: dir,
      BINANCE_BAW_DIR: path.join(dir, '.baw'),
      NODE_OPTIONS: `--import=${hookUrl}`,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    };
  }

  async _spawn(args, { dir, timeoutMs = 60_000 } = {}) {
    if (this.runner) return this.runner(args, { dir, timeoutMs, env: this.envFor(dir) });
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { env: this.envFor(dir), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(new BawError(`baw চালানো যায়নি: ${e.message}`, { preBroadcast: true })); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? 1 });
      });
    });
  }

  parseJson(stdout) {
    const text = String(stdout || '').trim();
    // baw --json prints {"success":true,"data":{...}} / {"success":false,"error":{...}}
    const start = text.indexOf('{');
    if (start < 0) return null;
    try { return JSON.parse(text.slice(start)); } catch { return null; }
  }

  /**
   * Run baw with --json. useSlot=false for long login waits so they never
   * consume MAX_PARALLEL_BAW slots.
   */
  async run(args, { dir, timeoutMs = 60_000, useSlot = true } = {}) {
    const exec = async () => {
      const { stdout, stderr, code } = await this._spawn([...args, '--json'], { dir, timeoutMs });
      const parsed = this.parseJson(stdout);
      if (parsed && parsed.success === false) {
        const msg = parsed.error?.message || parsed.error?.code || 'baw ত্রুটি';
        throw new BawError(redactSecrets(msg, this.cfg), {
          code: parsed.error?.code || '', stdout, stderr,
          preBroadcast: looksPreBroadcast(`${msg} ${parsed.error?.code || ''}`),
        });
      }
      if (code !== 0 && !parsed) {
        const msg = (stderr || stdout || `baw exit ${code}`).trim().slice(0, 500);
        throw new BawError(redactSecrets(msg, this.cfg), {
          stdout, stderr, preBroadcast: looksPreBroadcast(msg),
        });
      }
      return parsed ? (parsed.data ?? parsed) : { raw: stdout };
    };
    return useSlot ? this.semaphore.run(exec) : exec();
  }

  // ---- auth -------------------------------------------------------------
  async signin(dir) {
    const data = await this.run(['auth', 'signin'], { dir, useSlot: false, timeoutMs: 60_000 });
    if (data?.status === 'ALREADY_CONNECTED') return { alreadyConnected: true, raw: data };
    const qrCodeId = data?.qrCodeId || deepFind(data, (k, v) => /qrcodeid/i.test(k) && typeof v === 'string');
    const url = data?.urlForWeb || data?.qrCodeUrl || data?.url
      || deepFind(data, (k, v) => /(urlforweb|qrcodeurl|^url$)/i.test(k) && typeof v === 'string' && v.startsWith('http'));
    if (!qrCodeId || !url) throw new BawError('baw লগইন QR পাওয়া যায়নি।', { preBroadcast: true });
    return { qrCodeId, url, expireAt: data?.expireAt || null, raw: data };
  }

  /** Wait until pairing code is required / already paired. Long wait: no slot. */
  async verifyWait(dir, qrCodeId, timeoutMs = 10 * 60_000) {
    return this.run(['auth', 'verify', '--qrCodeId', qrCodeId], { dir, useSlot: false, timeoutMs });
  }

  async verifyCode(dir, qrCodeId, code) {
    return this.run(['auth', 'verify', '--qrCodeId', qrCodeId, '--code', String(code).trim().toUpperCase()],
      { dir, useSlot: false, timeoutMs: 120_000 });
  }

  async signout(dir) {
    try { return await this.run(['auth', 'signout'], { dir, timeoutMs: 30_000 }); }
    catch { return { status: 'LOGGED_OUT' }; } // local cleanup still counts; status re-checked by caller
  }

  // ---- wallet -----------------------------------------------------------
  async status(dir) {
    try {
      const d = await this.run(['wallet', 'status'], { dir, timeoutMs: 30_000 });
      return d?.status || 'UNCONNECTED';
    } catch { return 'UNCONNECTED'; }
  }
  async isLoggedIn(dir) { return (await this.status(dir)) === 'CONNECTED'; }

  async address(dir) {
    const d = await this.run(['wallet', 'address'], { dir });
    const found = deepFind(d, (k, v) =>
      typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)
      && /(bsc|bnb|56|evm|address)/i.test(k));
    const any = found || deepFind(d, (_k, v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v));
    if (!any) throw new BawError('ওয়ালেট ঠিকানা পাওয়া যায়নি।', { preBroadcast: true });
    return any;
  }

  async agentId(dir) {
    const d = await this.run(['wallet', 'agent-id'], { dir });
    return { claimed: d?.claimed === true, agentId: d?.agentId || null, raw: d };
  }

  async settings(dir) {
    const d = await this.run(['wallet', 'settings'], { dir });
    const dev = d?.devMode || d?.developerMode || null;
    return {
      raw: d,
      devMode: dev ? {
        enabled: dev.enabled === true,
        expiresAt: dev.expiresAt ?? null,
        dailyLimit: dev.dailyLimit ?? null,
        balanceExceeded: dev.balanceExceeded === true,
      } : { enabled: false, expiresAt: null, dailyLimit: null, balanceExceeded: false },
    };
  }

  async txHistory(dir, { size = 20 } = {}) {
    const d = await this.run(['wallet', 'tx-history', '--binanceChainId', '56', '--size', String(size)], { dir });
    const list = Array.isArray(d) ? d : (d?.list || d?.transactions || d?.items || []);
    return Array.isArray(list) ? list : [];
  }

  // ---- contract-call ------------------------------------------------------
  async contractPreview(dir, { from, to, valueWei, inputData }) {
    const args = ['contract-call', 'preview', '--binanceChainId', '56',
      '--from', from, '--to', to, '--value', BigInt(valueWei).toString(), '--inputData', inputData || '0x'];
    try {
      return await this.run(args, { dir, timeoutMs: 90_000 });
    } catch (e) {
      e.preBroadcast = true; // preview failure surely precedes broadcast
      throw e;
    }
  }

  async contractExecute(dir, requestId) {
    this.activeTx++;
    try {
      return await this.run(['contract-call', 'execute', '--requestId', String(requestId)],
        { dir, timeoutMs: 180_000 });
    } finally { this.activeTx--; }
  }
}

/** Extract requestId / txHash defensively from baw responses of unknown shape. */
export function extractRequestId(data) {
  return data?.requestId || data?.request_id || data?.id
    || deepFind(data, (k, v) => /request_?id/i.test(k) && (typeof v === 'string' || typeof v === 'number')) || null;
}
export function extractTxHash(data) {
  const direct = data?.txHash || data?.transactionHash || data?.hash;
  if (typeof direct === 'string' && /^0x[0-9a-fA-F]{64}$/.test(direct)) return direct;
  return deepFind(data, (_k, v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)) || null;
}
