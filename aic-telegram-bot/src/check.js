import { ethers } from 'ethers';
import { loadConfig } from './config.js';
import { BawAdapter } from './baw/adapter.js';
import { Chain, mintIface, routerIface } from './chain.js';
import { fmtBnb, fmtUsd } from './util.js';

// npm run check — baw, contracts, current cost. Degrades gracefully in
// Bengali without secrets; never prints the bot token.
const cfg = loadConfig();
let failures = 0;
const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => { failures++; console.log(`❌ ${m}`); };
const info = (m) => console.log(`ℹ️ ${m}`);

console.log(`প্রজেক্ট: ${cfg.project.name} (${cfg.project.symbol})`);
console.log(`চেইন: ${cfg.project.chainId}`);
console.log(`মিন্ট কন্ট্রাক্ট (.env): ${cfg.project.mintContract}`);
console.log(`টোকেন কন্ট্রাক্ট (.env): ${cfg.project.tokenContract || '(খালি — token() থেকে পড়া হবে)'}`);
console.log(`রাউটার (.env): ${cfg.project.router}`);
console.log(`শেয়ার/কাজ: ${cfg.project.sharesPerJob}`);
console.log(`DRY_RUN: ${cfg.dryRun ? 'চালু' : 'বন্ধ (লাইভ)'}`);
if (cfg.botToken) ok('TELEGRAM_BOT_TOKEN সেট আছে (মান দেখানো হচ্ছে না)');
else info('TELEGRAM_BOT_TOKEN সেট নেই — বোট চালাতে .env/Secret-এ বসান');
if (cfg.referrerAddress) ok(`REFERRER_ADDRESS: ${cfg.referrerAddress}`);
else info('REFERRER_ADDRESS সেট নেই — /ownerwallet দিয়ে মালিকের ওয়ালেট লগইন করুন');

const baw = new BawAdapter(cfg);
try {
  const dir = baw.ownerDir();
  const status = await baw.status(dir);
  ok(`baw CLI চলছে (মালিকের ওয়ালেট অবস্থা: ${status})`);
} catch (e) {
  bad(`baw CLI চলছে না: ${e.message} — npm install করেছেন কিনা দেখুন`);
}

const chain = new Chain(cfg);
try {
  const v = await chain.verifyContracts();
  ok(`token() = ${v.token}`);
  ok(`pair() = ${v.pair}`);
  ok(`wbnb() = ${v.wbnb}`);
  ok(`registrar() = ${v.registrar}`);
  ok(`রাউটার factory = ${v.factory}, WETH = WBNB`);
  // Interface / selector verification for a possibly-changed contract.
  const mintSel = mintIface.getFunction('mint').selector;
  const swapSel = routerIface.getFunction('swapExactTokensForETHSupportingFeeOnTransferTokens').selector;
  info(`mint selector: ${mintSel} (রেফারেন্স TX অনুযায়ী 0xb2aed6f9)`);
  info(`swapExactTokensForETHSupportingFeeOnTransferTokens selector: ${swapSel} (প্রত্যাশিত 0x791ac947)`);
  info(`Minted topic: ${mintIface.getEvent('Minted').topicHash}`);
  const [opened, totalMinted, maxPerTx, name, symbol, decimals] = await Promise.all([
    chain.mint.opened(), chain.mint.totalMinted(), chain.mint.MAX_PER_TX(),
    chain.token.name().catch(() => '?'), chain.token.symbol().catch(() => '?'),
    chain.token.decimals().catch(() => 18),
  ]);
  info(`টোকেন: ${name} (${symbol}), decimals=${decimals}`);
  info(`opened()=${opened} — এটি pool/trading state; mint availability exact eth_call simulation-এ যাচাই হবে`);
  if (Number(maxPerTx) < cfg.project.sharesPerJob) bad(`Contract MAX_PER_TX=${maxPerTx}; Bot shares=${cfg.project.sharesPerJob}`);
  else ok(`Contract MAX_PER_TX=${maxPerTx}`);
  info(`মোট মিন্ট হয়েছে: ${totalMinted} shares`);
  const est = await chain.estimate(cfg.project.sharesPerJob);
  info(`বর্তমান মিন্ট খরচ (${cfg.project.sharesPerJob} শেয়ার): ${fmtBnb(est.costBnb)} BNB (~$${fmtUsd(est.costUsd)})`);
  info(`২% headroom-সহ সর্বোচ্চ transaction value: ${fmtBnb((est.costBnb * 102n) / 100n)} BNB`);
  info(`বিক্রির পর প্রকৃত net cost কেবল সফল Sell receipt ও wallet balance delta থেকে হিসাব হবে; payout cap=$${fmtUsd(cfg.maxNetCostUsd)}`);
  info(`BNB দাম: $${fmtUsd(est.bnbPriceUsd)}`);
  if (cfg.referrerAddress && !ethers.isAddress(cfg.referrerAddress)) {
    bad('REFERRER_ADDRESS সঠিক BSC ঠিকানা নয়। এটি হতে হবে Binance Agentic Wallet-এর ঠিকানা (.ai Agent IDসহ), এক্সচেঞ্জ ডিপোজিট ঠিকানা নয়।');
  } else if (cfg.referrerAddress && ethers.isAddress(cfg.referrerAddress)) {
    const ref = await chain.agentInfo(cfg.referrerAddress);
    if (ref.hasAgent) ok(`রেফারারের .ai Agent ID আছে: ${ref.handle}`);
    else bad('রেফারারের .ai Agent ID নেই — Neiro referrer হিসেবে ব্যবহার করা যাবে না। REFERRER_ADDRESS-এ Agent ID থাকা Binance Agentic Wallet দিন।');
  }
} catch (e) {
  bad(`কন্ট্রাক্ট যাচাই ব্যর্থ: ${e.message}`);
  info('Neiro ABI/selector, token(), pair(), WBNB, registrar() এবং Pancake Pair/Router যাচাই করুন।');
}

console.log(failures ? `\nশেষ: ${failures}টি সমস্যা আছে।` : '\nশেষ: সব ঠিক আছে।');
process.exit(failures ? 1 : 0);
