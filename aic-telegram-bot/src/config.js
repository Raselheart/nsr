import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Fixed, on-chain-verified project constants (see README "যাচাই করা তথ্য").
// Never guess these: they were read from Sourcify exact_match source + live RPC.
// Defaults below are ONLY the current TEST project. Every value can be
// changed in .env (see .env.example / README) without touching code.
// tokenContract blank = read token() from the mint contract at runtime;
// if set in .env it must match token() or the bot fails closed.
export const PROJECT_DEFAULTS = {
  name: 'All in crypto ($AIC)',
  symbol: 'AIC',
  website: 'https://allincrypto.ai',
  chainId: 56,
  mintContract: '0x55E1501815127A199314B586e59239608Ce4C15C',
  tokenContract: '',
  router: '0x10ED43C718714eb63d5aA57B78B54704E256024E', // PancakeSwap V2 Router (verified)
  wbnb: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  usdt: '0x55d398326f99059fF775485246999027B3197955',
  sharesPerJob: 10,
};
export const PROJECT = PROJECT_DEFAULTS;

function bool(v, dflt) {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}
function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function list(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env = process.env, { envFile = path.join(ROOT, '.env') } = {}) {
  if (env === process.env && fs.existsSync(envFile)) dotenv.config({ path: envFile });
  const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
  const cfg = {
    root: ROOT,
    envFile,
    botToken: env.TELEGRAM_BOT_TOKEN || '',
    referrerAddress: (env.REFERRER_ADDRESS || '').trim(),
    dryRun: bool(env.DRY_RUN, true),
    adminCode: (env.ADMIN_CODE || '').trim(),
    payoutMode: (env.PAYOUT_MODE || 'auto').trim().toLowerCase(), // auto | manual
    maxNetCostUsd: num(env.MAX_NET_COST_USD, 1),
    rewardUsd: num(env.REWARD_USD, 1),
    slippagePercent: num(env.SLIPPAGE_PERCENT, 4),
    gasReserveBnb: String(env.GAS_RESERVE_BNB || '0.003'),
    consentTimeoutMin: num(env.CONSENT_TIMEOUT_MIN, 10),
    maxWalletsPerUser: Math.max(1, Math.floor(num(env.MAX_WALLETS_PER_USER, 5))),
    maxParallelBaw: Math.max(1, Math.floor(num(env.MAX_PARALLEL_BAW, 4))),
    rpcUrls: list(env.BSC_RPC_URLS).length ? list(env.BSC_RPC_URLS)
      : ['https://bsc-dataseed.binance.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-dataseed1.ninicoin.io'],
    dataDir,
    requiredChannels: list(env.REQUIRED_CHANNELS || '@Channel1,@Channel2'),
    autoPayout: bool(env.AUTO_PAYOUT, true),
    payoutAskTimeoutMin: num(env.PAYOUT_ASK_TIMEOUT_MIN, 10),
    jobGapSec: num(env.JOB_GAP_SEC, 6),
    bawBin: env.BAW_BIN || '',
    project: {
      ...PROJECT_DEFAULTS,
      name: env.PROJECT_NAME || PROJECT_DEFAULTS.name,
      symbol: env.PROJECT_SYMBOL || PROJECT_DEFAULTS.symbol,
      website: env.PROJECT_WEBSITE || PROJECT_DEFAULTS.website,
      chainId: Math.floor(num(env.CHAIN_ID, PROJECT_DEFAULTS.chainId)),
      mintContract: (env.MINT_CONTRACT_ADDRESS || PROJECT_DEFAULTS.mintContract).trim(),
      tokenContract: (env.TOKEN_CONTRACT_ADDRESS || '').trim(),
      router: (env.PANCAKE_ROUTER_ADDRESS || PROJECT_DEFAULTS.router).trim(),
      sharesPerJob: Math.max(1, Math.floor(num(env.SHARES_PER_JOB, PROJECT_DEFAULTS.sharesPerJob))),
    },
  };
  if (cfg.payoutMode === 'manual') cfg.autoPayout = false;
  return cfg;
}

/** Update one key in .env (creating it if needed), preserving other lines. Never logs values. */
export function updateEnvFile(envFile, key, value) {
  let lines = [];
  if (fs.existsSync(envFile)) lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
  const re = new RegExp(`^${key}=`);
  let found = false;
  lines = lines.map((l) => {
    if (re.test(l)) { found = true; return `${key}=${value}`; }
    return l;
  });
  if (!found) lines.push(`${key}=${value}`);
  const tmp = `${envFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, lines.filter((l, i, a) => !(l === '' && i === a.length - 1)).join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, envFile);
}

export function redactSecrets(text, cfg) {
  let out = String(text ?? '');
  if (cfg?.botToken) out = out.split(cfg.botToken).join('[গোপন]');
  out = out.replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[গোপন]');
  return out;
}
