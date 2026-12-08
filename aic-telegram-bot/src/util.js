import { ethers } from 'ethers';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Date.now();
export const fmtUsd = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);
export const fmtBnb = (wei) => {
  const s = ethers.formatEther(BigInt(wei));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '.0') : s;
};
export const shortAddr = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '-');

/** Validate a BEP-20 payout address: format + EIP-55 checksum when mixed-case. */
export function validateAddress(input) {
  const raw = String(input || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return { ok: false, reason: 'format' };
  let checksummed;
  try { checksummed = ethers.getAddress(raw); } catch { return { ok: false, reason: 'checksum' }; }
  // If the user supplied mixed case, it must already be the correct checksum.
  const body = raw.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixed && raw !== checksummed) return { ok: false, reason: 'checksum' };
  if (checksummed === ethers.ZeroAddress) return { ok: false, reason: 'zero' };
  return { ok: true, address: checksummed };
}

export class Semaphore {
  constructor(max) { this.max = max; this.active = 0; this.waiters = []; }
  async run(fn) {
    if (this.active >= this.max) await new Promise((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); }
    finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function deepFind(obj, predicate, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return undefined;
  seen.add(obj);
  for (const [k, v] of Object.entries(obj)) {
    if (predicate(k, v)) return v;
    const found = deepFind(v, predicate, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}
