import fs from 'node:fs';
import path from 'node:path';
import { Bot, InlineKeyboard, Keyboard, InputFile } from 'grammy';
import QRCode from 'qrcode';
import { ethers } from 'ethers';
import { T, consentText } from './texts.js';
import { fmtUsd, fmtBnb, validateAddress, csvEscape, sleep } from './util.js';
import { logJob } from './db.js';
import { serializeEstimate } from './engine.js';
import { updateEnvFile, redactSecrets } from './config.js';

export function createBot({ cfg, db, baw, chain, engine }) {
  const bot = new Bot(cfg.botToken);
  const pendingLogins = new Map(); // userId -> {jobId, qrCodeId, dir, kind}
  const consentTimers = new Map();

  const isAdmin = (ctx) => !!db.data.admins[String(ctx.from?.id)];
  const bg = (fn) => { Promise.resolve().then(fn).catch((e) => console.error(redactSecrets(e.stack || e.message, cfg))); };

  async function send(job, text, { buttons = [] } = {}) {
    const kb = new InlineKeyboard();
    for (const b of buttons) {
      if (b === 'tryAgain') kb.text(T.tryAgain, `tryagain:${job.id}`).row();
      if (b === 'trySellAgain') kb.text(T.trySellAgain, `sellretry:${job.id}`).row();
      if (b === 'skipPayout') kb.text(T.skip, `skippayout:${job.id}`).row();
      if (b === 'checkLine') kb.text(T.checkLine, `line:${job.id}`).row();
    }
    await bot.api.sendMessage(job.chatId, text, {
      reply_markup: buttons.length ? kb : undefined,
    }).catch((e) => console.error('sendMessage', e.message));
  }
  engine.notify = send;
  engine.notifyAdmins = async (text) => {
    for (const id of Object.keys(db.data.admins)) {
      await bot.api.sendMessage(id, `🛠️ ${text}`).catch(() => {});
    }
  };

  function newJob(ctx) {
    const job = {
      id: db.nextId('job'), userId: ctx.from.id, username: ctx.from.username || '',
      chatId: ctx.chat.id, createdAt: Date.now(), updatedAt: Date.now(),
      status: 'created', kind: 'normal', mode: 'normal', shares: cfg.project.sharesPerJob,
      referrer: db.data.owner.address || cfg.referrerAddress,
      payout: { status: 'NONE' }, logs: [],
    };
    db.putJob(job); db.saveSync();
    return job;
  }

  async function cancelJob(job, reason = 'বাতিল') {
    clearConsentTimer(job.id);
    pendingLogins.delete(String(job.userId));
    job.status = 'cancelled'; job.error = reason;
    logJob(db, job, reason);
    try { await baw.signout(baw.walletDirFor(job.id)); } catch { /* ignore */ }
    db.saveSync();
  }

  async function startFlow(ctx, { sellRetryJob = null } = {}) {
    const userId = String(ctx.from.id);
    if (!sellRetryJob) {
      const mine = db.jobsByUser(userId);
      const busy = mine.find((j) => ['queued', 'running'].includes(j.status));
      if (busy) {
        const pos = engine.queuePosition(busy.id);
        await ctx.reply(pos ? T.queued(pos.ahead) : T.running, {
          reply_markup: new InlineKeyboard().text(T.checkLine, `line:${busy.id}`),
        });
        return;
      }
      // Repeated /start must not lock the user out: cancel stale logins/consents.
      const stale = mine.filter((j) => ['login_pending', 'checking', 'consent_pending', 'channel_pending'].includes(j.status));
      // At the per-user wallet limit, cancel oldest unused login first (below covers all stale).
      for (const j of stale) await cancelJob(j, 'নতুন /start-এর কারণে আগের অসম্পূর্ণ লগইন বাতিল');
      const walletCount = mine.filter((j) => fs.existsSync(baw.walletDirFor(j.id))
        && !['cancelled', 'failed', 'completed'].includes(j.status)).length;
      if (walletCount >= cfg.maxWalletsPerUser) {
        const oldest = mine.find((j) => j.status === 'login_pending');
        if (oldest) await cancelJob(oldest, 'ওয়ালেট সীমার কারণে সবচেয়ে পুরোনো অব্যবহৃত লগইন বাতিল');
      }
    }
    const job = sellRetryJob || newJob(ctx);
    job.chatId = ctx.chat.id;
    job.status = 'channel_pending';
    if (sellRetryJob) job.mode = 'sell_retry';
    db.saveSync();
    if (!cfg.requiredChannels.length) { await beginLogin(job); return; }
    const kb = new InlineKeyboard();
    for (const ch of cfg.requiredChannels) {
      const name = ch.replace(/^@/, '');
      kb.url(`📢 ${ch}`, `https://t.me/${name}`).row();
    }
    kb.text(T.confirm, `confirm:${job.id}`);
    await ctx.reply(T.joinChannels(cfg.requiredChannels), { reply_markup: kb });
  }

  async function checkChannels(userId) {
    for (const ch of cfg.requiredChannels) {
      const member = await bot.api.getChatMember(ch, userId);
      if (!['member', 'administrator', 'creator'].includes(member.status)) return false;
    }
    return true;
  }

  async function beginLogin(job) {
    const dir = baw.walletDirFor(job.id);
    job.status = 'login_pending';
    db.saveSync();
    let login;
    try {
      login = await baw.signin(dir);
    } catch (e) {
      job.status = job.mode === 'sell_retry' ? 'minted_sell_failed' : 'failed';
      job.error = e.message; db.saveSync();
      await send(job, T.loginFailed, { buttons: [job.mode === 'sell_retry' ? 'trySellAgain' : 'tryAgain'] });
      return;
    }
    if (login.alreadyConnected) { await afterLogin(job); return; }
    job.loginQrCodeId = login.qrCodeId;
    db.saveSync();
    pendingLogins.set(String(job.userId), { jobId: job.id, qrCodeId: login.qrCodeId, dir, kind: 'user' });
    const qr = await QRCode.toBuffer(login.url, { width: 512, margin: 2 });
    await bot.api.sendPhoto(job.chatId, new InputFile(qr, 'login-qr.png'), {
      caption: T.walletLogin,
      reply_markup: new InlineKeyboard().url(T.login, login.url),
    }).catch(async () => {
      await send(job, `${T.walletLogin}\n${login.url}`);
    });
    // Background wait (no baw slot consumed). If app confirms without code, proceed.
    bg(async () => {
      try {
        const res = await baw.verifyWait(dir, login.qrCodeId, 10 * 60_000);
        const text = JSON.stringify(res || {}).toLowerCase();
        if ((text.includes('connected') || text.includes('paired') || text.includes('success'))
          && pendingLogins.get(String(job.userId))?.jobId === job.id
          && job.status === 'login_pending') {
          pendingLogins.delete(String(job.userId));
          await afterLogin(job);
        }
      } catch { /* code path may still succeed; expiry handled there */ }
    });
  }

  async function failAfterLogin(job, message) {
    logJob(db, job, message);
    if (job.mode === 'sell_retry') {
      job.status = 'minted_sell_failed';
      await engine.logoutJobWallet(job).catch(() => {});
      db.saveSync();
      await send(job, message, { buttons: ['trySellAgain'] });
    } else {
      job.status = 'failed'; job.error = message;
      await engine.logoutJobWallet(job).catch(() => {});
      db.saveSync();
      await send(job, `${message}\n${T.walletDisconnected}`, { buttons: ['tryAgain'] });
    }
  }

  async function afterLogin(job) {
    job.status = 'checking'; db.saveSync();
    await send(job, T.loginOk);
    const dir = baw.walletDirFor(job.id);
    try {
      await chain.verifyContracts();
      const wallet = ethers.getAddress(await baw.address(dir));
      if (job.mode === 'sell_retry' && job.walletAddress
        && wallet.toLowerCase() !== job.walletAddress.toLowerCase()) {
        await failAfterLogin(job, T.sellRetryWrongWallet);
        return;
      }
      job.walletAddress = wallet;
      job.referrer = db.data.owner.address || cfg.referrerAddress;
      const [agent, settings, elig] = await Promise.all([
        baw.agentId(dir), baw.settings(dir), chain.eligibility(wallet),
      ]);
      job.agentHandle = elig.handle || agent.agentId || null;
      job.agentId = elig.agentId ? elig.agentId.toString() : null;
      if (!agent.claimed || !elig.hasAgent) return failAfterLogin(job, T.noAgentId);
      if (!settings.devMode.enabled) return failAfterLogin(job, T.devModeOff);
      // opened() can describe public pool/trading state; do not assume it disables minting.
      // The mint contract's own eth_call simulation in Engine is the final gate.

      if (job.mode !== 'sell_retry') {
        // Neiro referral address must own a Binance .ai Agent ID.
        if (!job.referrer || !validateAddress(job.referrer).ok) return failAfterLogin(job, T.referrerInvalid);
        const refInfo = await chain.agentInfo(ethers.getAddress(job.referrer));
        if (!refInfo.hasAgent) return failAfterLogin(job, T.referrerInvalid);
        if (wallet.toLowerCase() === job.referrer.toLowerCase()) return failAfterLogin(job, T.referrerInvalid);

        const other = db.allJobs().find((j) => j.id !== job.id
          && j.walletAddress?.toLowerCase() === wallet.toLowerCase()
          && ['queued', 'running', 'consent_pending', 'checking'].includes(j.status));
        if (other) return failAfterLogin(job, T.walletBusy);

        const shares = BigInt(cfg.project.sharesPerJob);
        if (elig.remaining < shares) {
          return failAfterLogin(job, elig.paidOnce ? T.alreadyMintedNoQuota : T.quotaFull);
        }
        job.kind = elig.paidOnce ? 'repeat' : 'normal';
      }

      const est = await chain.estimate(cfg.project.sharesPerJob);
      job.estimate = serializeEstimate(est);
      const balance = await chain.balanceBnb(wallet);
      const consentMaxCost = (est.costBnb * 102n) / 100n;
      if (job.mode !== 'sell_retry') {
        const need = consentMaxCost + ethers.parseEther(cfg.gasReserveBnb);
        if (balance < need) return failAfterLogin(job, T.insufficientBnb(fmtBnb(need), fmtBnb(balance)));
      }
      job.status = 'consent_pending';
      // Persist the exact BNB ceiling shown to the user. Engine refuses to mint
      // later if the refreshed quote exceeds this approved ceiling.
      job.consentMaxCostWei = consentMaxCost.toString();
      job.consentQuotedCostWei = est.costBnb.toString();
      job.consentQuotedAt = Date.now();
      job.consentExpiresAt = Date.now() + cfg.consentTimeoutMin * 60_000;
      db.saveSync();
      const text = consentText({
        estimatedCostUsd: fmtUsd(est.costUsd),
        maxMintBnb: fmtBnb(consentMaxCost),
        rewardUsd: fmtUsd(job.kind === 'repeat' || job.mode === 'sell_retry' ? 0 : engine.rewardUsd()),
        project: `${cfg.project.name} — ${cfg.project.website}`,
        mintContract: cfg.project.mintContract,
        tokenContract: cfg.project.tokenContract,
        wallet, shares: cfg.project.sharesPerJob,
        repeat: job.kind === 'repeat',
      }) + (cfg.dryRun ? `\n\n${T.dryRunNote}` : '');
      await bot.api.sendMessage(job.chatId, text, {
        parse_mode: 'Markdown',
        reply_markup: new InlineKeyboard()
          .text(T.agree, `agree:${job.id}`).text(T.cancel, `cancel:${job.id}`),
      });
      scheduleConsentTimeout(job);
    } catch (e) {
      await failAfterLogin(job, e.message);
    }
  }

  function clearConsentTimer(jobId) {
    const t = consentTimers.get(jobId);
    if (t) clearTimeout(t);
    consentTimers.delete(jobId);
  }
  function scheduleConsentTimeout(job) {
    clearConsentTimer(job.id);
    const delay = Math.max(0, (job.consentExpiresAt || Date.now()) - Date.now());
    const timer = setTimeout(() => bg(async () => {
      const fresh = db.getJob(job.id);
      if (fresh?.status === 'consent_pending') {
        fresh.status = 'cancelled';
        await engine.logoutJobWallet(fresh).catch(() => {});
        db.saveSync();
        await send(fresh, `${T.consentTimeout}\n${T.walletDisconnected}`);
      }
    }), delay);
    timer.unref?.();
    consentTimers.set(job.id, timer);
  }

  // ---- admin -------------------------------------------------------------
  function jobSummary(j) {
    return [
      `কাজ: ${j.id}`, `অবস্থা: ${j.status}`, `ধরন: ${j.kind}/${j.mode}`,
      `ব্যবহারকারী: ${j.userId} ${j.username ? '@' + j.username : ''}`,
      `ওয়ালেট: ${j.walletAddress || '-'}`, `Agent ID: ${j.agentHandle || '-'}`,
      `রেফারার: ${j.referrer || '-'}`, `মিন্ট TX: ${j.mintTx || '-'}`,
      `বিক্রি TX: ${j.sellTx || '-'}`, `নেট খরচ: ${j.netCostUsd != null ? '$' + fmtUsd(j.netCostUsd) : '-'}`,
      `পেমেন্ট: ${j.payout?.status || '-'} ${j.payout?.tx || ''}`,
      `ত্রুটি: ${j.error || '-'}`,
    ].join('\n');
  }
  async function showJob(ctx, job) {
    const kb = new InlineKeyboard()
      .text('✅ অনুমোদন', `adm:approve:${job.id}`).text('🚫 প্রত্যাখ্যান', `adm:reject:${job.id}`).row()
      .text('🔓 ছেড়ে দিন (Release)', `adm:release:${job.id}`).text('♻️ পেমেন্ট রিসেট', `adm:preset:${job.id}`).row()
      .text('🔁 বিক্রি আবার (ব্যবহারকারীকে পাঠান)', `adm:sellretry:${job.id}`).row()
      .text('📄 পুরো লগ ফাইল', `adm:log:${job.id}`).text('🔄 রিফ্রেশ', `adm:job:${job.id}`);
    await ctx.reply(jobSummary(job), { reply_markup: kb });
  }
  async function showJobList(ctx, jobs, title) {
    if (!jobs.length) { await ctx.reply(`${title}: কোনো কাজ নেই।`); return; }
    const kb = new InlineKeyboard();
    for (const j of jobs.slice(-20)) kb.text(`${j.id} — ${j.status}`, `adm:job:${j.id}`).row();
    await ctx.reply(title, { reply_markup: kb });
  }
  async function panel(ctx) {
    if (!isAdmin(ctx)) { await ctx.reply(T.adminOnly); return; }
    const kb = new InlineKeyboard()
      .text('📋 সব কাজ', 'adm:all').text('▶️ চলমান', 'adm:running').row()
      .text('✅ সম্পন্ন', 'adm:completed').text('❌ ব্যর্থ', 'adm:failed').row()
      .text('💸 পেমেন্ট অপেক্ষমাণ', 'adm:payouts').text('🎁 পুরস্কার', 'adm:reward').row()
      .text('👛 মালিকের ওয়ালেট', 'adm:owner').text('🔐 মালিকের ওয়ালেট লগইন/বদল', 'adm:ownerlogin').row()
      .text('🔌 অলস ওয়ালেট লগআউট', 'adm:logoutidle').row()
      .text('⚠️ সব ওয়ালেট লগআউট (চলমানসহ)', 'adm:logoutall');
    await ctx.reply('🛠️ অ্যাডমিন প্যানেল', { reply_markup: kb });
  }
  async function ownerInfoText() {
    const address = db.data.owner.address || cfg.referrerAddress || '';
    const dir = baw.ownerDir();
    const loggedIn = address ? await baw.isLoggedIn(dir).catch(() => false) : false;
    let balance = null; let dev = null; let covers = '-';
    if (address && validateAddress(address).ok) {
      balance = await chain.balanceBnb(address).catch(() => null);
      if (balance !== null) {
        const price = await chain.bnbPriceUsd().catch(() => 0);
        const rewardBnb = price ? engine.rewardUsd() / price : 0;
        covers = rewardBnb ? String(Math.floor(Number(ethers.formatEther(balance)) / rewardBnb)) : '-';
      }
    }
    if (loggedIn) dev = (await baw.settings(dir).catch(() => null))?.devMode;
    return [
      '👛 মালিকের ওয়ালেট',
      `ঠিকানা: ${address || 'সেট করা নেই'}`,
      `ব্যালেন্স: ${balance !== null ? fmtBnb(balance) + ' BNB' : '-'}`,
      `এই ব্যালেন্সে পেমেন্ট হবে: প্রায় ${covers}টি`,
      `লগইন অবস্থা: ${loggedIn ? 'লগইন আছে' : 'লগইন নেই'}`,
      `Developer Mode: ${dev ? (dev.enabled ? 'চালু' : 'বন্ধ') : '-'}`,
      `Developer Mode মেয়াদ: ${dev?.expiresAt || '-'}`,
      `পুরস্কার: $${fmtUsd(engine.rewardUsd())}`,
      `DRY_RUN: ${cfg.dryRun ? 'চালু (আসল লেনদেন হবে না)' : 'বন্ধ (লাইভ)'}`,
    ].join('\n');
  }
  async function beginOwnerLogin(ctx) {
    const dir = baw.ownerStagingDir();
    fs.rmSync(dir, { recursive: true, force: true });
    const login = await baw.signin(dir);
    if (login.alreadyConnected) { await finalizeOwnerLogin(ctx); return; }
    pendingLogins.set(String(ctx.from.id), { jobId: null, qrCodeId: login.qrCodeId, dir, kind: 'owner', chatId: ctx.chat.id });
    const qr = await QRCode.toBuffer(login.url, { width: 512, margin: 2 });
    await bot.api.sendPhoto(ctx.chat.id, new InputFile(qr, 'owner-qr.png'), {
      caption: T.ownerLogin,
      reply_markup: new InlineKeyboard().url(T.login, login.url),
    });
  }
  async function finalizeOwnerLogin(ctx) {
    const staging = baw.ownerStagingDir();
    const ownerDir = baw.ownerDir();
    try {
      const address = ethers.getAddress(await baw.address(staging));
      const [agent, settings] = await Promise.all([baw.agentId(staging), baw.settings(staging)]);
      await chain.verifyContracts();
      const info = await chain.agentInfo(address);
      if (!agent.claimed || !info.hasAgent) throw new Error(T.noAgentId);
      if (!settings.devMode.enabled) throw new Error(T.devModeOff);
      // Switch atomically-ish: keep backup until new dir is in place.
      const backup = `${ownerDir}.bak-${Date.now()}`;
      if (fs.existsSync(ownerDir)) fs.renameSync(ownerDir, backup);
      try {
        fs.mkdirSync(path.dirname(ownerDir), { recursive: true });
        fs.renameSync(staging, ownerDir);
      } catch (e) {
        if (fs.existsSync(backup)) fs.renameSync(backup, ownerDir);
        throw e;
      }
      fs.rmSync(backup, { recursive: true, force: true });
      db.data.owner = { address, walletDir: ownerDir, updatedAt: Date.now() };
      cfg.referrerAddress = address;
      updateEnvFile(cfg.envFile, 'REFERRER_ADDRESS', address);
      db.saveSync();
      await ctx.reply(`✅ মালিকের ওয়ালেট সেট হয়েছে: ${address}\nREFERRER_ADDRESS .env-তে আপডেট হয়েছে।`);
    } catch (e) {
      fs.rmSync(staging, { recursive: true, force: true }); // full rollback
      await ctx.reply(`মালিকের ওয়ালেট লগইন ব্যর্থ, আগের অবস্থাই রাখা হয়েছে।\nকারণ: ${e.message}`);
    }
  }
  async function logoutIdle() {
    let count = 0;
    for (const j of db.allJobs()) {
      if (['running', 'queued'].includes(j.status)) continue;
      const dir = baw.walletDirFor(j.id);
      if (!fs.existsSync(dir)) continue;
      await baw.signout(dir); count++;
    }
    return count;
  }
  async function logoutAllForce(ctx) {
    // Never break a transaction in progress: wait for executes to finish.
    bg(async () => {
      while (baw.activeTx > 0) await sleep(2000);
      let count = 0;
      for (const j of db.allJobs()) {
        const dir = baw.walletDirFor(j.id);
        if (fs.existsSync(dir)) { await baw.signout(dir); count++; }
        if (['queued', 'consent_pending', 'login_pending'].includes(j.status)) {
          j.status = 'cancelled'; j.error = 'অ্যাডমিন সব ওয়ালেট লগআউট করেছেন';
        }
      }
      db.saveSync();
      await ctx.reply(`সব ওয়ালেট লগআউট করা হয়েছে (${count}টি)। চলমান লেনদেন ভাঙা হয়নি।`);
    });
    await ctx.reply(baw.activeTx > 0
      ? 'লেনদেন চলছে — শেষ হলেই সব ওয়ালেট লগআউট করা হবে।'
      : 'সব ওয়ালেট লগআউট করা হচ্ছে…');
  }
  async function completedCsv(ctx) {
    const jobs = db.allJobs().filter((j) => j.status === 'completed');
    const header = ['jobId', 'userId', 'username', 'wallet', 'agentId', 'mintTx', 'sellTx', 'netCostUsd', 'payoutStatus', 'payoutAddress', 'payoutTx', 'finishedAt'];
    const rows = jobs.map((j) => [j.id, j.userId, j.username, j.walletAddress, j.agentHandle, j.mintTx, j.sellTx,
      j.netCostUsd ?? '', j.payout?.status || '', j.payout?.address || '', j.payout?.tx || '',
      j.finishedAt ? new Date(j.finishedAt).toISOString() : ''].map(csvEscape).join(','));
    const csv = [header.join(','), ...rows].join('\n');
    await ctx.replyWithDocument(new InputFile(Buffer.from(csv), 'completed-jobs.csv'),
      { caption: `সম্পন্ন কাজ: ${jobs.length}টি` });
  }

  // ---- user commands -------------------------------------------------------
  bot.command('start', (ctx) => bg(() => startFlow(ctx)));
  bot.command('ownerwallet', (ctx) => {
    if (!isAdmin(ctx)) { bg(() => ctx.reply(T.adminOnly)); return; }
    bg(() => beginOwnerLogin(ctx));
  });
  bot.command('admin', (ctx) => bg(async () => {
    const code = (ctx.match || '').trim();
    if (!cfg.adminCode || code !== cfg.adminCode) { await ctx.reply(T.adminOnly); return; }
    db.data.admins[String(ctx.from.id)] = true; db.saveSync();
    await ctx.reply(T.adminWelcome, {
      reply_markup: new Keyboard().text(T.adminPanel).resized().persistent(),
    });
  }));
  bot.command('panel', (ctx) => bg(() => panel(ctx)));
  bot.hears(T.adminPanel, (ctx) => bg(() => panel(ctx)));

  const adminCmd = (name, fn) => bot.command(name, (ctx) => {
    if (!isAdmin(ctx)) { bg(() => ctx.reply(T.adminOnly)); return; }
    bg(() => fn(ctx));
  });
  adminCmd('jobs', (ctx) => showJobList(ctx, db.allJobs(), '📋 সব কাজ'));
  adminCmd('job', async (ctx) => {
    const job = db.getJob((ctx.match || '').trim());
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    await showJob(ctx, job);
  });
  adminCmd('logs', async (ctx) => {
    const job = db.getJob((ctx.match || '').trim());
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    await sendLogFile(ctx, job);
  });
  adminCmd('completed', async (ctx) => {
    await showJobList(ctx, db.allJobs().filter((j) => j.status === 'completed'), '✅ সম্পন্ন কাজ');
    await completedCsv(ctx);
  });
  adminCmd('failed', (ctx) => showJobList(ctx,
    db.allJobs().filter((j) => ['failed', 'minted_sell_failed', 'hold'].includes(j.status)), '❌ ব্যর্থ/HOLD কাজ'));
  adminCmd('approve', (ctx) => adminApprove(ctx, (ctx.match || '').trim()));
  adminCmd('reject', (ctx) => adminReject(ctx, (ctx.match || '').trim()));
  adminCmd('release', (ctx) => adminRelease(ctx, (ctx.match || '').trim()));
  adminCmd('markpaid', async (ctx) => {
    const job = db.getJob((ctx.match || '').trim());
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    job.payout = { ...(job.payout || {}), status: 'SENT', manual: true, sentAt: Date.now() };
    job.status = 'completed'; db.saveSync();
    await ctx.reply(`কাজ ${job.id} পেমেন্ট সম্পন্ন হিসেবে চিহ্নিত হয়েছে।`);
  });
  adminCmd('payoutreset', (ctx) => adminPayoutReset(ctx, (ctx.match || '').trim()));
  adminCmd('reward', async (ctx) => {
    const arg = (ctx.match || '').trim();
    if (!arg) { await ctx.reply(`বর্তমান পুরস্কার: $${fmtUsd(engine.rewardUsd())}\nবদলাতে: /reward <পরিমাণ>`); return; }
    await setReward(ctx, Number(arg));
  });
  adminCmd('logoutall', async (ctx) => ctx.reply(`অলস ওয়ালেট লগআউট: ${await logoutIdle()}টি`));
  adminCmd('logoutallforce', (ctx) => logoutAllForce(ctx));

  async function setReward(ctx, amount) {
    if (!Number.isFinite(amount) || amount <= 0) { await ctx.reply('সঠিক পরিমাণ দিন।'); return; }
    db.data.settings.rewardUsd = amount;
    cfg.rewardUsd = amount;
    updateEnvFile(cfg.envFile, 'REWARD_USD', String(amount));
    db.saveSync();
    await ctx.reply(`✅ পুরস্কার এখন $${fmtUsd(amount)} (রিস্টার্ট ছাড়াই কার্যকর, .env-তে সেভ হয়েছে)।`);
  }
  async function sendLogFile(ctx, job) {
    const text = [
      jobSummary(job), '',
      ...(job.logs || []).map((l) => `${new Date(l.at).toISOString()} ${l.message}`),
      '', JSON.stringify(job, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
    ].join('\n');
    await ctx.replyWithDocument(
      new InputFile(Buffer.from(redactSecrets(text, cfg)), `${job.id}-log.txt`),
      { caption: `কাজ ${job.id}-এর লগ` });
  }
  async function adminApprove(ctx, jobId) {
    const job = db.getJob(jobId);
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    if (!job.payout?.address) job.payout = { ...(job.payout || {}), address: job.walletAddress };
    try {
      await engine.payOut(job, { adminApproved: true });
      await ctx.reply(`কাজ ${job.id}: পেমেন্ট অবস্থা ${job.payout.status}`);
    } catch (e) { await ctx.reply(`পেমেন্ট ব্যর্থ: ${e.message}`); }
  }
  async function adminReject(ctx, jobId) {
    const job = db.getJob(jobId);
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    job.payout = { ...(job.payout || {}), status: 'REJECTED' };
    job.status = 'rejected'; db.saveSync();
    await ctx.reply(`কাজ ${job.id} প্রত্যাখ্যান করা হয়েছে।`);
    await send(job, 'আপনার পেমেন্টটি অ্যাডমিন প্রত্যাখ্যান করেছেন।');
  }
  async function adminRelease(ctx, jobId) {
    const job = db.getJob(jobId);
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    if (job.payout?.status === 'HOLD') job.payout.status = 'NONE';
    job.status = 'payout_waiting'; db.saveSync();
    await ctx.reply(`কাজ ${job.id} ছেড়ে দেওয়া হয়েছে (Release)।`);
    if (cfg.autoPayout && job.payout?.address) {
      await engine.payOut(job, { adminApproved: true }).catch((e) => ctx.reply(`পেমেন্ট ব্যর্থ: ${e.message}`));
    }
  }
  async function adminPayoutReset(ctx, jobId) {
    const job = db.getJob(jobId);
    if (!job) { await ctx.reply('কাজ পাওয়া যায়নি।'); return; }
    const locks = db.data.payoutLocks;
    for (const [k, v] of Object.entries(locks.mintTx)) if (v === job.id) delete locks.mintTx[k];
    for (const [k, v] of Object.entries(locks.agentWallet)) if (v === job.id) delete locks.agentWallet[k];
    job.payout = { ...(job.payout || {}), status: 'NONE', tx: null, error: null };
    if (job.status !== 'completed') job.status = 'payout_waiting';
    db.saveSync();
    await ctx.reply(`কাজ ${job.id}-এর পেমেন্ট রিসেট হয়েছে। সাবধান: আগে পেমেন্ট হয়ে থাকলে আবার পাঠালে দ্বিগুণ হবে।`);
  }

  // ---- callbacks -----------------------------------------------------------
  bot.on('callback_query:data', (ctx) => {
    const data = ctx.callbackQuery.data;
    bg(async () => {
      try { await handleCallback(ctx, data); }
      catch (e) {
        console.error(redactSecrets(e.stack || e.message, cfg));
        await ctx.answerCallbackQuery({ text: 'ত্রুটি হয়েছে।' }).catch(() => {});
      }
    });
  });

  async function handleCallback(ctx, data) {
    const [action, arg, arg2] = data.split(':');
    if (action === 'line') {
      const pos = engine.queuePosition(arg);
      await ctx.answerCallbackQuery({
        text: pos ? T.lineStatus(pos.position, pos.etaSec) : T.lineStatus(null, 0),
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery().catch(() => {});

    if (action === 'confirm') {
      const job = db.getJob(arg);
      if (!job || String(job.userId) !== String(ctx.from.id)) return;
      let joined = false;
      try { joined = await checkChannels(ctx.from.id); }
      catch { await ctx.reply(T.channelCheckFailed); return; }
      if (!joined) { await ctx.reply(T.notJoined); return; }
      await beginLogin(job);
      return;
    }
    if (action === 'agree') {
      const job = db.getJob(arg);
      if (!job || job.status !== 'consent_pending') return;
      if (Date.now() > (job.consentExpiresAt || 0)) {
        job.status = 'cancelled';
        await engine.logoutJobWallet(job).catch(() => {});
        db.saveSync();
        await send(job, `${T.consentTimeout}\n${T.walletDisconnected}`);
        return;
      }
      clearConsentTimer(job.id);
      const pos = engine.enqueue(job);
      await send(job, T.queued(pos?.ahead ?? 0), { buttons: ['checkLine'] });
      return;
    }
    if (action === 'cancel') {
      const job = db.getJob(arg);
      if (!job) return;
      clearConsentTimer(job.id);
      job.status = 'cancelled';
      await engine.logoutJobWallet(job).catch(() => {});
      db.saveSync();
      await send(job, T.cancelled);
      return;
    }
    if (action === 'tryagain') { await startFlow(ctx); return; }
    if (action === 'sellretry') {
      const job = db.getJob(arg);
      if (!job || job.status !== 'minted_sell_failed') return;
      await startFlow(ctx, { sellRetryJob: job });
      return;
    }
    if (action === 'skippayout') {
      const job = db.getJob(arg);
      if (!job || job.status !== 'awaiting_payout_address') return;
      engine.clearPayoutTimer(job.id);
      job.payout.address = job.walletAddress;
      db.saveSync();
      if (cfg.autoPayout) {
        await engine.payOut(job).catch(async (e) => send(job, `পেমেন্ট ব্যর্থ: ${e.message}`));
      } else {
        job.status = 'payout_waiting'; db.saveSync();
        await send(job, T.payoutPending);
      }
      return;
    }

    if (action !== 'adm') return;
    if (!isAdmin(ctx)) { await ctx.reply(T.adminOnly); return; }
    const sub = arg; const id = arg2;
    if (sub === 'all') await showJobList(ctx, db.allJobs(), '📋 সব কাজ');
    else if (sub === 'running') await showJobList(ctx, db.allJobs().filter((j) => ['running', 'queued'].includes(j.status)), '▶️ চলমান/লাইনে');
    else if (sub === 'completed') { await showJobList(ctx, db.allJobs().filter((j) => j.status === 'completed'), '✅ সম্পন্ন'); await completedCsv(ctx); }
    else if (sub === 'failed') await showJobList(ctx, db.allJobs().filter((j) => ['failed', 'minted_sell_failed', 'hold'].includes(j.status)), '❌ ব্যর্থ/HOLD');
    else if (sub === 'payouts') {
      const waiting = db.allJobs().filter((j) => ['payout_waiting', 'hold', 'awaiting_payout_address'].includes(j.status)
        || ['NONE', 'HOLD'].includes(j.payout?.status || '') && j.mintTx && j.status !== 'completed');
      if (!waiting.length) { await ctx.reply('পেমেন্ট অপেক্ষমাণ কোনো কাজ নেই।'); return; }
      const kb = new InlineKeyboard();
      for (const j of waiting.slice(-20)) kb.text(`💸 পাঠান: ${j.id}`, `adm:approve:${j.id}`).row();
      await ctx.reply('💸 পেমেন্ট অপেক্ষমাণ (এক চাপে পাঠান)', { reply_markup: kb });
    } else if (sub === 'reward') {
      const kb = new InlineKeyboard();
      for (const amt of [0.5, 1, 2, 3, 5, 10]) kb.text(`$${amt}`, `adm:setreward:${amt}`);
      await ctx.reply(`বর্তমান পুরস্কার: $${fmtUsd(engine.rewardUsd())}\nনতুন পরিমাণ বেছে নিন:`, { reply_markup: kb });
    } else if (sub === 'setreward') await setReward(ctx, Number(id));
    else if (sub === 'owner') await ctx.reply(await ownerInfoText());
    else if (sub === 'ownerlogin') await beginOwnerLogin(ctx);
    else if (sub === 'logoutidle') await ctx.reply(`অলস ওয়ালেট লগআউট: ${await logoutIdle()}টি`);
    else if (sub === 'logoutall') {
      await ctx.reply('⚠️ চলমান কাজসহ সব ওয়ালেট লগআউট করবেন? চলমান লেনদেন ভাঙা হবে না, শেষ হওয়া পর্যন্ত অপেক্ষা করা হবে।', {
        reply_markup: new InlineKeyboard().text('হ্যাঁ, সব লগআউট করুন', 'adm:logoutall2'),
      });
    } else if (sub === 'logoutall2') await logoutAllForce(ctx);
    else if (sub === 'job') { const j = db.getJob(id); if (j) await showJob(ctx, j); }
    else if (sub === 'approve') await adminApprove(ctx, id);
    else if (sub === 'reject') await adminReject(ctx, id);
    else if (sub === 'release') await adminRelease(ctx, id);
    else if (sub === 'preset') {
      await ctx.reply('⚠️ পেমেন্ট রিসেট করলে আবার পাঠানো যাবে। আগে পেমেন্ট হয়ে থাকলে দ্বিগুণ হতে পারে। নিশ্চিত?', {
        reply_markup: new InlineKeyboard().text('হ্যাঁ, রিসেট করুন', `adm:preset2:${id}`),
      });
    } else if (sub === 'preset2') await adminPayoutReset(ctx, id);
    else if (sub === 'log') { const j = db.getJob(id); if (j) await sendLogFile(ctx, j); }
    else if (sub === 'sellretry') {
      const j = db.getJob(id);
      if (j) await send(j, T.mintOkSellFailed, { buttons: ['trySellAgain'] });
      await ctx.reply('ব্যবহারকারীকে “আবার বিক্রি” বোতাম পাঠানো হয়েছে।');
    }
  }

  // ---- text messages: pairing code / payout address -------------------------
  bot.on('message:text', (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;
    bg(async () => {
      const userId = String(ctx.from.id);
      // Payout address first (0x…)
      const awaiting = db.jobsByUser(userId).find((j) => j.status === 'awaiting_payout_address');
      if (awaiting && /^0x/i.test(text)) {
        const v = validateAddress(text);
        if (!v.ok) { await ctx.reply(T.badAddress); return; }
        if (await chain.isContract(v.address).catch(() => false)) { await ctx.reply(T.badAddress); return; }
        engine.clearPayoutTimer(awaiting.id);
        awaiting.payout.address = v.address;
        db.saveSync();
        if (cfg.autoPayout) {
          await engine.payOut(awaiting).catch(async (e) => send(awaiting, `পেমেন্ট ব্যর্থ: ${e.message}`));
        } else {
          awaiting.status = 'payout_waiting'; db.saveSync();
          await send(awaiting, T.payoutPending);
        }
        return;
      }
      // Pairing code (6 chars) for a pending login — also after restart.
      if (/^[A-Za-z0-9]{6}$/.test(text)) {
        let pending = pendingLogins.get(userId);
        if (!pending) {
          const job = db.jobsByUser(userId).find((j) => j.status === 'login_pending' && j.loginQrCodeId);
          if (job) pending = { jobId: job.id, qrCodeId: job.loginQrCodeId, dir: baw.walletDirFor(job.id), kind: 'user' };
        }
        if (pending) {
          try {
            await baw.verifyCode(pending.dir, pending.qrCodeId, text);
          } catch (e) {
            await ctx.reply(`${T.loginFailed}\n${e.message}`);
            return;
          }
          pendingLogins.delete(userId);
          if (pending.kind === 'owner') { await finalizeOwnerLogin(ctx); return; }
          const job = db.getJob(pending.jobId);
          if (job) await afterLogin(job);
          return;
        }
      }
      await ctx.reply(T.unknownCommand);
    });
  });

  bot.catch((err) => console.error(redactSecrets(err.stack || err.message, cfg)));

  function recover() {
    for (const job of db.allJobs()) {
      if (job.status === 'consent_pending') scheduleConsentTimeout(job);
    }
    engine.recover();
  }

  return { bot, recover };
}
