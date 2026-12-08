import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, redactSecrets } from './config.js';
import { Db } from './db.js';
import { BawAdapter } from './baw/adapter.js';
import { Chain } from './chain.js';
import { Engine } from './engine.js';
import { createBot } from './bot.js';

const cfg = loadConfig();
if (!cfg.botToken) {
  console.error('TELEGRAM_BOT_TOKEN সেট করা নেই। .env ফাইলে (বা Codespaces Secret-এ) BotFather থেকে পাওয়া টোকেন বসান। টোকেন কখনো কোডে/চ্যাটে/GitHub-এ দেবেন না।');
  process.exit(1);
}
if (!cfg.adminCode) {
  cfg.adminCode = crypto.randomBytes(4).toString('hex');
  console.log(`অ্যাডমিন কোড (শুধু এই রানের জন্য): /admin ${cfg.adminCode}`);
} else {
  console.log('অ্যাডমিন কোড .env থেকে নেওয়া হয়েছে। লগইন: /admin <CODE>');
}
console.log(cfg.dryRun
  ? 'DRY_RUN চালু: আসল লেনদেন পাঠানো হবে না, শুধু প্রিভিউ হবে।'
  : '⚠️ DRY_RUN বন্ধ: লাইভ মোড — আসল মিন্ট/বিক্রি/পেমেন্ট হবে।');

fs.mkdirSync(cfg.dataDir, { recursive: true });
const db = new Db(cfg.dataDir);
db.load();
if (db.data.settings.rewardUsd != null) cfg.rewardUsd = Number(db.data.settings.rewardUsd);
if (db.data.owner.address) cfg.referrerAddress = db.data.owner.address;

const baw = new BawAdapter(cfg);
const chain = new Chain(cfg);
const engine = new Engine({ cfg, db, baw, chain });
const { bot, recover } = createBot({ cfg, db, baw, chain, engine });

const pidFile = path.join(cfg.dataDir, 'bot.pid');
const stopFile = path.join(cfg.dataDir, 'STOP');
fs.writeFileSync(pidFile, String(process.pid));
try { fs.unlinkSync(stopFile); } catch { /* ignore */ }

let stopping = false;
async function gracefulStop(reason) {
  if (stopping) return;
  stopping = true;
  engine.stopping = true;
  console.log(`বন্ধ করা হচ্ছে (${reason})… চলমান লেনদেন শেষ হওয়ার অপেক্ষা।`);
  while (baw.activeTx > 0 || engine.runningJobId) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  try { await bot.stop(); } catch { /* ignore */ }
  db.saveSync();
  try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => gracefulStop('SIGINT'));
process.on('SIGTERM', () => gracefulStop('SIGTERM'));
setInterval(() => {
  if (fs.existsSync(stopFile)) gracefulStop('npm run stop');
}, 1000).unref();

recover();
bot.start({
  onStart: () => console.log('বোট চালু হয়েছে। Telegram-এ /start দিন।'),
}).catch((e) => {
  console.error(redactSecrets(e.stack || e.message, cfg));
  process.exit(1);
});
