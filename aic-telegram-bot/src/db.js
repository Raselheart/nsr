import fs from 'node:fs';
import path from 'node:path';

// BigInt-safe JSON: BigInts are stored as {"__bigint":"123"} and revived on load.
export function stringifySafe(value, space = 2) {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? { __bigint: v.toString() } : v), space);
}
export function parseSafe(text) {
  return JSON.parse(text, (_k, v) =>
    v && typeof v === 'object' && Object.keys(v).length === 1 && typeof v.__bigint === 'string'
      ? BigInt(v.__bigint) : v);
}

const EMPTY = () => ({
  version: 1,
  jobs: {},          // id -> job
  admins: {},        // telegram userId -> true
  owner: { address: '', walletDir: '', updatedAt: null },
  settings: {},      // e.g. rewardUsd override (also written to .env)
  payoutLocks: { mintTx: {}, agentWallet: {} }, // key -> jobId
  seq: 0,
});

/**
 * Tiny restart-safe store in data/db.json with atomic writes
 * (write temp file in same dir -> fsync -> rename).
 */
export class Db {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.data = EMPTY();
    this._saveChain = Promise.resolve();
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = parseSafe(fs.readFileSync(this.file, 'utf8'));
        this.data = { ...EMPTY(), ...parsed };
        this.data.payoutLocks = { mintTx: {}, agentWallet: {}, ...(parsed.payoutLocks || {}) };
      } catch (e) {
        // Keep a corrupt file for inspection instead of silently losing jobs/payout locks.
        const bak = `${this.file}.corrupt-${Date.now()}`;
        fs.renameSync(this.file, bak);
        throw new Error(`db.json পড়া যায়নি, ব্যাকআপ রাখা হয়েছে: ${bak} (${e.message})`);
      }
    }
    return this.data;
  }

  /** Synchronous atomic save — used before any irreversible step (payout SENDING lock). */
  saveSync() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = path.join(this.dir, `.db.json.tmp-${process.pid}-${Date.now()}`);
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, stringifySafe(this.data));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.file);
  }

  save() {
    // Serialize async saves; each still ends in the same atomic rename.
    this._saveChain = this._saveChain.then(() => this.saveSync()).catch(() => {});
    return this._saveChain;
  }

  nextId(prefix = 'job') {
    this.data.seq = (this.data.seq || 0) + 1;
    return `${prefix}_${Date.now().toString(36)}${this.data.seq.toString(36)}`;
  }

  putJob(job) { this.data.jobs[job.id] = job; return job; }
  getJob(id) { return this.data.jobs[id] || null; }
  allJobs() { return Object.values(this.data.jobs).sort((a, b) => a.createdAt - b.createdAt); }
  jobsByUser(userId) { return this.allJobs().filter((j) => String(j.userId) === String(userId)); }
}

export function logJob(db, job, message) {
  job.logs = job.logs || [];
  job.logs.push({ at: Date.now(), message: String(message) });
  if (job.logs.length > 500) job.logs = job.logs.slice(-500);
  job.updatedAt = Date.now();
  if (db) db.save();
}
