import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';

// npm run stop: ask the bot to stop after any running transaction finishes.
const cfg = loadConfig();
fs.mkdirSync(cfg.dataDir, { recursive: true });
const stopFile = path.join(cfg.dataDir, 'STOP');
const pidFile = path.join(cfg.dataDir, 'bot.pid');
if (!fs.existsSync(pidFile)) {
  console.log('বোট চলছে বলে মনে হচ্ছে না (bot.pid নেই)।');
  process.exit(0);
}
const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
fs.writeFileSync(stopFile, String(Date.now()));
console.log('বন্ধের অনুরোধ পাঠানো হয়েছে। চলমান লেনদেন শেষ হলেই বোট বন্ধ হবে…');
const start = Date.now();
const timer = setInterval(() => {
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch { alive = false; }
  if (!alive) {
    clearInterval(timer);
    console.log('বোট বন্ধ হয়েছে।');
    process.exit(0);
  }
  if (Date.now() - start > 10 * 60_000) {
    clearInterval(timer);
    console.log('১০ মিনিটেও বন্ধ হয়নি। লেনদেন আটকে আছে কিনা দেখুন; জোর করে বন্ধ করবেন না।');
    process.exit(1);
  }
}, 1000);
