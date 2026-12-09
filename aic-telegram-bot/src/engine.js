import { ethers } from 'ethers';
import { guardTx, parseMintReceipt } from './chain.js';
import { extractRequestId, extractTxHash, BawError } from './baw/adapter.js';
import { logJob } from './db.js';
import { T } from './texts.js';
import { sleep, fmtUsd, fmtBnb } from './util.js';

export const ACTIVE_STATUSES = [
  'login_pending', 'checking', 'consent_pending', 'queued', 'running',
  'awaiting_payout_address', 'payout_waiting', 'hold', 'minted_sell_failed',
];
const AVG_JOB_SEC = 180;

/** Check baw preview response defensively: fail closed on explicit mismatch. */
export function checkPreview(preview, tx, from) {
  const fail = (m) => { throw new BawError(`প্রিভিউ যাচাই ব্যর্থ: ${m}`, { preBroadcast: true }); };
  if (!preview || typeof preview !== 'object') fail('খালি প্রিভিউ');
  const requestId = extractRequestId(preview);
  if (!requestId) fail('requestId পাওয়া যায়নি');
  const flat = JSON.stringify(preview).toLowerCase();
  if (/"(simulation|simulate|simulated)"\s*:\s*(false|"failed"|"fail"|"revert)/.test(flat)) fail('সিমুলেশন ব্যর্থ');
  if (/"(success|ok)"\s*:\s*false/.test(flat)) fail('প্রিভিউ সফল নয়');
  if (/"(risk|risklevel|risk_level)"\s*:\s*"(high|critical|danger)"/.test(flat)) fail('ঝুঁকি বেশি (high)');
  const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      const key = k.toLowerCase();
      if (typeof v === 'string') {
        if ((key === 'to' || key === 'recipient' || key === 'contractaddress') && /^0x[0-9a-f]{40}$/i.test(v) && !eq(v, tx.to)) fail(`to মিলছে না (${v})`);
        if ((key === 'from' || key === 'sender') && /^0x[0-9a-f]{40}$/i.test(v) && !eq(v, from)) fail('from মিলছে না');
        if ((key === 'inputdata' || key === 'calldata' || key === 'data') && /^0x[0-9a-f]*$/i.test(v)
          && v.length > 2 && !eq(v, tx.data)) fail('calldata মিলছে না');
        if ((key === 'value' || key === 'amountwei') && /^\d+$/.test(v) && BigInt(v) !== BigInt(tx.value)) fail('value মিলছে না');
      }
      walk(v);
    }
  };
  walk(preview);
  return requestId;
}

export class Engine {
  constructor({ cfg, db, baw, chain, notify = async () => {}, notifyAdmins = async () => {} }) {
    this.cfg = cfg; this.db = db; this.baw = baw; this.chain = chain;
    this.notify = notify; this.notifyAdmins = notifyAdmins;
    this.runningJobId = null;
    this.queueTimer = null;
    this.payoutTimers = new Map();
    this.stopping = false;
    this.hashRetryMs = 5000;
  }

  rewardUsd() {
    return Number(this.db.data.settings.rewardUsd ?? this.cfg.rewardUsd);
  }

  queuedJobs() {
    return this.db.allJobs().filter((j) => j.status === 'queued')
      .sort((a, b) => (a.queueAt || a.createdAt) - (b.queueAt || b.createdAt));
  }
  queuePosition(jobId) {
    const q = this.queuedJobs();
    const idx = q.findIndex((j) => j.id === jobId);
    if (idx < 0) return null;
    const ahead = idx + (this.runningJobId && this.runningJobId !== jobId ? 1 : 0);
    return { position: idx, ahead, etaSec: ahead * (AVG_JOB_SEC + this.cfg.jobGapSec) };
  }

  enqueue(job) {
    job.status = 'queued';
    job.queueAt = Date.now();
    logJob(this.db, job, 'লাইনে যোগ করা হয়েছে');
    this.db.saveSync();
    this.pump();
    return this.queuePosition(job.id);
  }

  pump() {
    if (this.runningJobId || this.stopping) return;
    const [next] = this.queuedJobs();
    if (!next) return;
    this.runningJobId = next.id;
    // Fire-and-forget: never block grammY's update loop.
    this.runJob(next)
      .catch((e) => console.error('runJob error', e))
      .finally(async () => {
        this.runningJobId = null;
        if (!this.stopping && this.queuedJobs().length) {
          await sleep(this.cfg.jobGapSec * 1000);
        }
        this.pump();
      });
  }

  async sendTx(job, dir, from, tx, label) {
    guardTx(tx, tx, this.cfg.project);
    logJob(this.db, job, `${label}: গার্ড ঠিক আছে, সিমুলেশন চলছে`);
    await this.chain.simulate({ from, to: tx.to, value: tx.value, data: tx.data });
    const preview = await this.baw.contractPreview(dir, {
      from, to: tx.to, valueWei: tx.value, inputData: tx.data,
    });
    const requestId = checkPreview(preview, tx, from);
    logJob(this.db, job, `${label}: প্রিভিউ ঠিক আছে${this.cfg.dryRun ? ' (DRY_RUN — পাঠানো হবে না)' : ''}`);
    if (this.cfg.dryRun) return { dryRun: true, txHash: null, preview };
    const result = await this.baw.contractExecute(dir, requestId);
    let txHash = extractTxHash(result);
    if (!txHash) {
      logJob(this.db, job, `${label}: execute থেকে হ্যাশ পাওয়া যায়নি, tx-history খোঁজা হচ্ছে`);
      txHash = await this.findHashInHistory(dir, tx);
    }
    if (!txHash) throw new Error(`${label}: লেনদেনের হ্যাশ পাওয়া যায়নি`);
    const receipt = await this.chain.waitReceipt(txHash);
    if (receipt.status !== 1) throw new Error(`${label}: লেনদেন ব্যর্থ হয়েছে (${txHash})`);
    logJob(this.db, job, `${label}: সফল ${txHash}`);
    return { dryRun: false, txHash, receipt };
  }

  async findHashInHistory(dir, tx) {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const list = await this.baw.txHistory(dir, { size: 20 });
        for (const item of list) {
          const hash = extractTxHash(item);
          if (!hash) continue;
          const to = item.to || item.toAddress || item.contractAddress;
          if (to && String(to).toLowerCase() !== tx.to.toLowerCase()) continue;
          const receipt = await this.chain.receipt(hash);
          if (receipt) return hash;
        }
      } catch { /* retry */ }
      await sleep(this.hashRetryMs);
    }
    return null;
  }

  async logoutJobWallet(job) {
    const dir = this.baw.walletDirFor(job.id);
    await this.baw.signout(dir);
    const status = await this.baw.status(dir);
    job.walletLoggedOut = status !== 'CONNECTED';
    logJob(this.db, job, `ওয়ালেট লগআউট: ${status}`);
    this.db.saveSync();
    return job.walletLoggedOut;
  }

  async runJob(job) {
    const dir = this.baw.walletDirFor(job.id);
    job.status = 'running';
    job.startedAt = Date.now();
    this.db.saveSync();
    await this.notify(job, T.running);
    let mintedOk = !!job.mintTx;
    try {
      await this.chain.verifyContracts();
      const wallet = job.walletAddress;
      if (!wallet) throw new Error('ওয়ালেট ঠিকানা নেই');
      if (!(await this.baw.isLoggedIn(dir))) throw new Error('ওয়ালেট লগইন নেই');

      if (job.mode !== 'sell_retry') {
        // Re-check cost + eligibility right before minting.
        const [elig, est, balance] = await Promise.all([
          this.chain.eligibility(wallet), this.chain.estimate(this.cfg.project.sharesPerJob),
          this.chain.balanceBnb(wallet),
        ]);
        job.estimate = serializeEstimate(est);
        // Do not use opened() as a mint gate: it describes sale/pool state, while
        // the contract's own mint eligibility is confirmed by the exact eth_call simulation below.
        if (!elig.hasAgent) throw new Error(T.noAgentId);
        if (elig.remaining < BigInt(this.cfg.project.sharesPerJob)) throw new Error(T.quotaFull);
        const refInfo = await this.chain.agentInfo(job.referrer).catch(() => ({ hasAgent: false }));
        if (!refInfo.hasAgent) throw new Error(T.referrerInvalid);
        const isRepeat = elig.paidOnce === true;
        job.kind = isRepeat ? 'repeat' : 'normal';
        const userApprovedMax = BigInt(job.consentMaxCostWei || '0');
        if (userApprovedMax <= 0n) throw new Error('এই কাজের জন্য অনুমোদিত সর্বোচ্চ BNB value সংরক্ষিত নেই; নতুন করে /start করুন।');
        if (est.costBnb > userApprovedMax) throw new Error('বর্তমান Mint quote ব্যবহারকারীর সম্মত সর্বোচ্চ BNB value ছাড়িয়ে গেছে; নতুন quote ও consent নিতে /start করুন।');
        // Match the successful reference transaction: msg.value == maxCost ==
        // the freshly-read costOf(shares). The user's approved ceiling is a
        // separate guard; do not send the unused 2% headroom as extra BNB.
        const maxCost = est.costBnb;
        const need = maxCost + ethers.parseEther(this.cfg.gasReserveBnb);
        if (balance < need) throw new Error(T.insufficientBnb(fmtBnb(need), fmtBnb(balance)));

        job.bnbBefore = balance.toString();
        // Record the pre-mint token balance so fallback verification never sells pre-existing holdings.
        job.tokenBalanceBeforeMint = (await this.chain.tokenBalance(wallet)).toString();
        const mintParams = await this.chain.mintParameters({
          shares: this.cfg.project.sharesPerJob,
        });
        const mintTx = this.chain.buildMint({
          shares: this.cfg.project.sharesPerJob, referrer: job.referrer, maxCost, value: maxCost, ...mintParams,
        });
        const mintRes = await this.sendTx(job, dir, wallet, mintTx, 'মিন্ট');
        if (mintRes.dryRun) {
          job.mintedTokens = '0';
          job.mintTx = 'DRY_RUN';
          mintedOk = true;
          job.status = 'completed';
          job.payout = { ...(job.payout || {}), status: 'DRY_RUN' };
          await this.logoutJobWallet(job);
          this.db.saveSync();
          await this.notify(job, `${T.dryRunNote}\nMint calldata simulation সফল হয়েছে। DRY_RUN-এ কোনো Mint, Sell বা Payout পাঠানো হয়নি।\n${T.walletDisconnected}`);
          return;
        } else {
          job.mintTx = mintRes.txHash;
          mintedOk = true;
          const parsed = parseMintReceipt(mintRes.receipt, this.cfg.project);
          this.verifyMintParsed(job, parsed, wallet);
          let received = parsed.tokenReceived;
          if (received <= 0n) {
            const before = BigInt(job.tokenBalanceBeforeMint || '0');
            const after = await this.chain.tokenBalance(wallet);
            received = after > before ? after - before : 0n;
          }
          if (received <= 0n) throw new Error('Minted ইভেন্ট বা balance delta থেকে নতুন Neiro টোকেন নিশ্চিত করা যায়নি; নিরাপত্তার জন্য Sell বন্ধ রাখা হয়েছে।');
          job.mintedTokens = received.toString();
          job.referral = parsed.referral ? {
            referrer: parsed.referral.referrer,
            referrerPaidWei: parsed.referral.referrerPaid.toString(),
            marketingPaidWei: parsed.referral.marketingPaid.toString(),
            quotaAdded: parsed.inviteQuota?.quotaAdded?.toString() || '0',
          } : null;
        }
        this.db.saveSync();
      }

      // Approve exactly minted amount, then sell all of it.
      const amount = BigInt(job.mintedTokens || '0');
      if (amount <= 0n) throw new Error('বিক্রির জন্য টোকেন পাওয়া যায়নি');
      const balTokens = this.cfg.dryRun ? amount : await this.chain.tokenBalance(wallet);
      const sellAmount = balTokens < amount ? balTokens : amount;
      if (sellAmount <= 0n) throw new Error('ওয়ালেটে টোকেন ব্যালেন্স নেই');
      job.mintedTokens = sellAmount.toString();

      const approveTx = this.chain.buildApprove({ amount: sellAmount });
      const approveRes = await this.sendTx(job, dir, wallet, approveTx, 'অ্যাপ্রুভ');
      job.approveTx = approveRes.txHash || 'DRY_RUN';

      const slippage = job.mode === 'sell_retry'
        ? Math.min(10, this.cfg.slippagePercent * 2) : this.cfg.slippagePercent;
      job.slippagePercentUsed = slippage;
      const quote = await this.chain.quoteSell(sellAmount);
      const amountOutMin = (quote * BigInt(Math.round((100 - slippage) * 100))) / 10000n;
      const sellTx = this.chain.buildSell({
        amountIn: sellAmount, amountOutMin, to: wallet,
        deadline: Math.floor(Date.now() / 1000) + 20 * 60,
      });
      let sellRes;
      try {
        sellRes = await this.sendTx(job, dir, wallet, sellTx, 'বিক্রি');
      } catch (e) {
        if (mintedOk && !this.cfg.dryRun) {
          job.status = 'minted_sell_failed';
          job.error = e.message;
          await this.logoutJobWallet(job);
          await this.notify(job, T.mintOkSellFailed, { buttons: ['trySellAgain'] });
          return;
        }
        throw e;
      }
      job.sellTx = sellRes.txHash || 'DRY_RUN';
      job.mode = 'normal';

      const bnbAfter = this.cfg.dryRun ? BigInt(job.bnbBefore || '0') : await this.chain.balanceBnb(wallet);
      job.bnbAfter = bnbAfter.toString();
      const before = BigInt(job.bnbBefore || bnbAfter.toString());
      const netWei = before > bnbAfter ? before - bnbAfter : 0n;
      const price = await this.chain.bnbPriceUsd().catch(() => job.estimate?.bnbPriceUsd || 0);
      job.netCostBnb = netWei.toString();
      job.netCostUsd = Number(ethers.formatEther(netWei)) * price;
      job.finishedAt = Date.now();
      await this.logoutJobWallet(job);

      if (this.cfg.dryRun) {
        job.status = 'completed';
        job.payout = { ...(job.payout || {}), status: 'DRY_RUN' };
        this.db.saveSync();
        await this.notify(job, `${T.dryRunNote}\n${T.jobDone(fmtUsd(job.estimate?.netUsd || 0))}\n${T.walletDisconnected}`);
        return;
      }
      if (job.kind === 'repeat') {
        job.status = 'completed';
        job.payout = { ...(job.payout || {}), status: 'SKIPPED_REPEAT' };
        this.db.saveSync();
        await this.notify(job, `${T.repeatDone}\n${T.walletDisconnected}`);
        return;
      }
      if (job.netCostUsd > this.cfg.maxNetCostUsd) {
        job.status = 'hold';
        job.payout = { ...(job.payout || {}), status: 'HOLD' };
        this.db.saveSync();
        await this.notify(job, `${T.hold}\n${T.walletDisconnected}`);
        await this.notifyAdmins(`HOLD কাজ: ${job.id} নেট খরচ $${fmtUsd(job.netCostUsd)}`);
        return;
      }
      job.status = 'awaiting_payout_address';
      job.payout = { ...(job.payout || {}), status: 'NONE', askExpiresAt: Date.now() + this.cfg.payoutAskTimeoutMin * 60_000 };
      this.db.saveSync();
      await this.notify(job, `${T.jobDone(fmtUsd(job.netCostUsd))}\n\n${T.askPayoutAddress}`, { buttons: ['skipPayout'] });
      this.schedulePayoutTimeout(job);
    } catch (e) {
      job.status = mintedOk && job.mintTx && job.mintTx !== 'DRY_RUN' && !job.sellTx
        ? 'minted_sell_failed' : 'failed';
      job.error = e.message;
      logJob(this.db, job, `ব্যর্থ: ${e.message}`);
      try { await this.logoutJobWallet(job); } catch { /* ignore */ }
      this.db.saveSync();
      if (job.status === 'minted_sell_failed') {
        await this.notify(job, T.mintOkSellFailed, { buttons: ['trySellAgain'] });
      } else {
        await this.notify(job, `${T.jobFailed(e.message)}\n${T.walletDisconnected}`, { buttons: ['tryAgain'] });
      }
    }
  }

  verifyMintParsed(job, parsed, wallet) {
    if (!parsed.minted) throw new Error('মিন্ট রসিদে Minted ইভেন্ট পাওয়া যায়নি');
    if (parsed.minted.minter.toLowerCase() !== wallet.toLowerCase()) throw new Error('মিন্টার ওয়ালেট মিলছে না');
    if (parsed.minted.shares !== BigInt(this.cfg.project.sharesPerJob)) throw new Error('মিন্ট শেয়ার সংখ্যা মিলছে না');
    if (job.kind !== 'repeat') {
      if (!parsed.referral || parsed.referral.referrer.toLowerCase() !== String(job.referrer).toLowerCase()) {
        throw new Error('Minted ইভেন্টে Neiro referrer মিলছে না');
      }
    }
  }

  schedulePayoutTimeout(job) {
    this.clearPayoutTimer(job.id);
    if (!this.cfg.autoPayout) return;
    const delay = Math.max(0, (job.payout?.askExpiresAt || Date.now()) - Date.now());
    const timer = setTimeout(() => {
      this.payoutTimers.delete(job.id);
      const fresh = this.db.getJob(job.id);
      if (fresh && fresh.status === 'awaiting_payout_address') {
        fresh.payout.address = fresh.walletAddress;
        this.payOut(fresh).catch((e) => console.error('auto payout', e));
      }
    }, delay);
    timer.unref?.();
    this.payoutTimers.set(job.id, timer);
  }
  clearPayoutTimer(jobId) {
    const t = this.payoutTimers.get(jobId);
    if (t) clearTimeout(t);
    this.payoutTimers.delete(jobId);
  }

  /** Verify mint on-chain again before any payout. */
  async verifyPayoutEligibility(job) {
    if (job.kind === 'repeat') throw new Error('repeat mint-এ পুরস্কার নেই');
    if (!job.mintTx || job.mintTx === 'DRY_RUN') throw new Error('মিন্ট লেনদেন নেই');
    const receipt = await this.chain.receipt(job.mintTx);
    if (!receipt || receipt.status !== 1) throw new Error('মিন্ট লেনদেন সফল নয়');
    const parsed = parseMintReceipt(receipt, this.cfg.project);
    this.verifyMintParsed(job, parsed, job.walletAddress);
    return parsed;
  }

  async payOut(job, { adminApproved = false } = {}) {
    job.payout = job.payout || { status: 'NONE' };
    if (['SENDING', 'SENT', 'UNKNOWN'].includes(job.payout.status)) return job.payout;
    if (job.payout.status === 'HOLD' && !adminApproved) return job.payout;
    if (job.kind === 'repeat') { job.payout.status = 'SKIPPED_REPEAT'; this.db.saveSync(); return job.payout; }
    const to = job.payout.address || job.walletAddress;
    if (!to) throw new Error('পেমেন্টের ঠিকানা নেই');

    // Owner login check BEFORE locking.
    const ownerDir = this.baw.ownerDir();
    if (!this.cfg.dryRun && !(await this.baw.isLoggedIn(ownerDir))) {
      throw new BawError('মালিকের ওয়ালেট লগইন নেই। /ownerwallet দিয়ে লগইন করুন।', { preBroadcast: true });
    }
    // Referrer must be the owner/payout Agentic Wallet with a .ai Agent ID.
    const ownerAddr = this.db.data.owner.address || this.cfg.referrerAddress;
    if (!ownerAddr || ownerAddr.toLowerCase() !== String(job.referrer || '').toLowerCase()) {
      throw new BawError(T.referrerInvalid, { preBroadcast: true });
    }
    const refInfo = await this.chain.agentInfo(job.referrer).catch(() => ({ hasAgent: false }));
    if (!refInfo.hasAgent && !this.cfg.dryRun) {
      throw new BawError(T.referrerInvalid, { preBroadcast: true });
    }
    await this.verifyPayoutEligibility(job).catch((e) => {
      if (this.cfg.dryRun) return null;
      throw e;
    });

    const price = await this.chain.bnbPriceUsd();
    const rewardUsd = this.rewardUsd();
    const amountWei = ethers.parseUnits((rewardUsd / price).toFixed(18), 18);
    job.payout.address = to;
    job.payout.amountUsd = rewardUsd;
    job.payout.amountBnb = amountWei.toString();

    if (this.cfg.dryRun) {
      const owner = this.db.data.owner.address || this.cfg.referrerAddress || to;
      const tx = this.chain.buildPayout({ to, amountWei });
      guardTx(tx, tx, this.cfg.project);
      await this.chain.simulate({ from: owner, to: tx.to, value: tx.value, data: tx.data }).catch(() => {});
      const preview = await this.baw.contractPreview(ownerDir, {
        from: owner, to: tx.to, valueWei: tx.value, inputData: '0x',
      }).catch((e) => ({ dryRunPreviewError: e.message, requestId: 'dry-run' }));
      if (!preview.dryRunPreviewError) checkPreview(preview, tx, owner);
      job.payout.status = 'DRY_RUN';
      job.status = 'completed';
      this.db.saveSync();
      await this.notify(job, `${T.dryRunNote}\n${T.payoutPending}\n${T.walletDisconnected}`);
      return job.payout;
    }

    // Double-payout protection: locks + SENDING saved to disk BEFORE sending.
    const locks = this.db.data.payoutLocks;
    const mintKey = String(job.mintTx).toLowerCase();
    const walletKey = String(job.walletAddress).toLowerCase();
    if ((locks.mintTx[mintKey] && locks.mintTx[mintKey] !== job.id)
      || (locks.agentWallet[walletKey] && locks.agentWallet[walletKey] !== job.id)) {
      job.payout.status = 'HOLD';
      job.status = 'hold';
      this.db.saveSync();
      throw new Error('এই মিন্ট/ওয়ালেটের জন্য আগেই পেমেন্ট লক আছে (HOLD)।');
    }
    locks.mintTx[mintKey] = job.id;
    locks.agentWallet[walletKey] = job.id;
    job.payout.status = 'SENDING';
    job.payout.lockMintTx = mintKey;
    job.payout.lockAgentWallet = walletKey;
    job.status = 'payout_waiting';
    this.db.saveSync(); // <-- before broadcast, always

    const owner = this.db.data.owner.address || this.cfg.referrerAddress;
    const tx = this.chain.buildPayout({ to, amountWei });
    try {
      guardTx(tx, tx, this.cfg.project);
      await this.chain.simulate({ from: owner, to: tx.to, value: tx.value, data: tx.data });
      const preview = await this.baw.contractPreview(ownerDir, {
        from: owner, to: tx.to, valueWei: tx.value, inputData: '0x',
      });
      const requestId = checkPreview(preview, tx, owner);
      const result = await this.baw.contractExecute(ownerDir, requestId);
      let hash = extractTxHash(result);
      if (!hash) hash = await this.findHashInHistory(ownerDir, tx);
      if (!hash) {
        job.payout.status = 'UNKNOWN';
        this.db.saveSync();
        await this.notify(job, T.payoutUnknown);
        await this.notifyAdmins(`পেমেন্ট UNKNOWN: ${job.id} — স্বয়ংক্রিয়ভাবে আবার পাঠানো হবে না।`);
        return job.payout;
      }
      const receipt = await this.chain.waitReceipt(hash);
      if (receipt.status !== 1) {
        job.payout.status = 'UNKNOWN';
        job.payout.tx = hash;
        this.db.saveSync();
        await this.notify(job, T.payoutUnknown);
        return job.payout;
      }
      job.payout.status = 'SENT';
      job.payout.tx = hash;
      job.payout.sentAt = Date.now();
      job.status = 'completed';
      this.db.saveSync();
      // Re-check user wallet is disconnected after payout.
      const dir = this.baw.walletDirFor(job.id);
      const st = await this.baw.status(dir).catch(() => 'UNCONNECTED');
      if (st === 'CONNECTED') await this.baw.signout(dir);
      await this.notify(job, `${T.payoutSent(fmtBnb(amountWei), hash)}\n${T.walletDisconnected}`);
      return job.payout;
    } catch (e) {
      if (e.preBroadcast || looksPreBroadcastError(e)) {
        // Surely before broadcast -> back to NONE so it can be retried.
        job.payout.status = 'NONE';
        job.payout.error = e.message;
        job.status = 'payout_waiting';
        this.db.saveSync();
        throw e;
      }
      job.payout.status = 'UNKNOWN';
      job.payout.error = e.message;
      this.db.saveSync();
      await this.notify(job, T.payoutUnknown);
      await this.notifyAdmins(`পেমেন্ট UNKNOWN: ${job.id} (${e.message})`);
      return job.payout;
    }
  }

  /** Restart recovery. */
  recover() {
    for (const job of this.db.allJobs()) {
      if (job.status === 'running') {
        job.status = job.mintTx && !job.sellTx ? 'minted_sell_failed' : 'failed';
        job.error = job.error || 'বোট রিস্টার্টের সময় কাজ চলছিল';
        logJob(this.db, job, 'রিস্টার্টে running কাজ ব্যর্থ হিসেবে চিহ্নিত');
      }
      if (job.payout?.status === 'SENDING') {
        job.payout.status = 'UNKNOWN'; // never auto-resend after restart
        logJob(this.db, job, 'রিস্টার্টে SENDING পেমেন্ট UNKNOWN করা হয়েছে');
      }
      if (job.status === 'awaiting_payout_address' && this.cfg.autoPayout) {
        this.schedulePayoutTimeout(job);
      }
    }
    this.db.saveSync();
    this.pump(); // re-queue queued jobs
  }
}

function looksPreBroadcastError(e) {
  return /preview|address book|not logged in|insufficient|invalid|simulation|revert|developer mode/i.test(e?.message || '');
}

export function serializeEstimate(est) {
  return {
    costBnb: est.costBnb.toString(), estTokens: est.estTokens.toString(),
    sellBnb: est.sellBnb.toString(), netBnb: est.netBnb.toString(),
    bnbPriceUsd: est.bnbPriceUsd, netUsd: est.netUsd, costUsd: est.costUsd, at: Date.now(),
  };
}
export { fmtUsd };
