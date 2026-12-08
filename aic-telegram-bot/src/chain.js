import { ethers } from 'ethers';

export const MINT_ABI = [
  'function token() view returns (address)',
  'function pair() view returns (address)',
  'function wbnb() view returns (address)',
  'function registrar() view returns (address)',
  'function paused() view returns (bool)',
  'function opened() view returns (bool)',
  'function totalMinted() view returns (uint256)',
  'function costOf(uint256) view returns (uint256)',
  'function quotaOf(uint256) view returns (uint256)',
  'function mintedCount(uint256) view returns (uint256)',
  'function paidOnce(uint256) view returns (bool)',
  'function reserves() view returns (uint256,uint256)',
  'function mintWithBnb(uint256 shares,address referrer,uint256 maxCost) payable',
  'event Minted(address indexed minter,uint256 indexed agentTokenId,uint256 firstSerial,uint256 shares,uint256 paid)',
  'event InviteRebate(address indexed referrer,uint256 indexed referrerId,uint256 indexed inviteeId,uint256 day,uint256 paid,uint256 rateBps,uint256 rebate,bool owed)',
];
export const TOKEN_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'function tradingEnabled() view returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
];
export const ROUTER_ABI = [
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)',
];
export const REGISTRAR_ABI = [
  'function handleOf(address) view returns (string)',
  'function ownerOf(uint256) view returns (address)',
];

export const mintIface = new ethers.Interface(MINT_ABI);
export const tokenIface = new ethers.Interface(TOKEN_ABI);
export const routerIface = new ethers.Interface(ROUTER_ABI);

export function agentIdFromHandle(handle) {
  return BigInt(ethers.keccak256(ethers.toUtf8Bytes(handle)));
}

export class Chain {
  constructor(cfg, provider = null) {
    this.cfg = cfg;
    this.p = cfg.project;
    this.provider = provider || new ethers.FallbackProvider(
      cfg.rpcUrls.map((u) => new ethers.JsonRpcProvider(u, cfg.project.chainId)),
      cfg.project.chainId,
    );
    this.mint = new ethers.Contract(this.p.mintContract, MINT_ABI, this.provider);
    this.token = new ethers.Contract(this.p.tokenContract || this.p.mintContract, TOKEN_ABI, this.provider);
    this.router = new ethers.Contract(this.p.router, ROUTER_ABI, this.provider);
    this.registrar = null; // set from mint.registrar() in verifyContracts()
    this._verified = null;
  }

  /** Verify the live contracts still match the Sourcify-verified expectations. */
  async verifyContracts() {
    if (this._verified) return this._verified;
    const [token, pair, wbnb, registrar, factory, routerWeth, mintCode, routerCode] = await Promise.all([
      this.mint.token(), this.mint.pair(), this.mint.wbnb(), this.mint.registrar(),
      this.router.factory(), this.router.WETH(),
      this.provider.getCode(this.p.mintContract), this.provider.getCode(this.p.router),
    ]);
    const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
    const checks = {
      mintHasCode: mintCode !== '0x',
      routerHasCode: routerCode !== '0x',
      tokenPresent: token !== ethers.ZeroAddress,
      // If TOKEN_CONTRACT_ADDRESS is set in .env it MUST match token().
      tokenMatchesEnv: !this.p.tokenContract || eq(token, this.p.tokenContract),
      pairPresent: pair !== ethers.ZeroAddress,
      registrarPresent: registrar !== ethers.ZeroAddress,
      routerWethMatchesWbnb: eq(routerWeth, wbnb),
      routerFactoryPresent: factory !== ethers.ZeroAddress,
    };
    if (!Object.values(checks).every(Boolean)) {
      throw new Error(`কন্ট্রাক্ট যাচাই ব্যর্থ: ${JSON.stringify(checks)} — .env-এর ঠিকানা যাচাই করুন (npm run check)।`);
    }
    // Adopt on-chain values (allows changing project via .env only).
    this.p.tokenContract = token;
    this.p.pairContract = pair;
    this.p.wbnb = wbnb;
    this.p.registrar = registrar;
    this.token = new ethers.Contract(token, TOKEN_ABI, this.provider);
    this.registrar = new ethers.Contract(registrar, REGISTRAR_ABI, this.provider);
    this._verified = { token, pair, wbnb, registrar, factory, checks };
    return this._verified;
  }

  async agentInfo(address) {
    await this.verifyContracts();
    let handle = '';
    try { handle = await this.registrar.handleOf(address); } catch { handle = ''; }
    if (!handle) return { hasAgent: false, handle: null, agentId: null };
    const agentId = agentIdFromHandle(handle);
    let owner = null;
    try { owner = await this.registrar.ownerOf(agentId); } catch { owner = null; }
    return {
      hasAgent: !!owner && owner.toLowerCase() === address.toLowerCase(),
      handle, agentId, owner,
    };
  }

  async eligibility(address) {
    const [paused, opened, info] = await Promise.all([
      this.mint.paused(), this.mint.opened(), this.agentInfo(address),
    ]);
    const out = { paused, opened, ...info, minted: null, quota: null, paidOnce: null, remaining: null };
    if (info.hasAgent) {
      const [minted, quota, paidOnce] = await Promise.all([
        this.mint.mintedCount(info.agentId), this.mint.quotaOf(info.agentId), this.mint.paidOnce(info.agentId),
      ]);
      out.minted = minted; out.quota = quota; out.paidOnce = paidOnce;
      out.remaining = quota > minted ? quota - minted : 0n;
    }
    return out;
  }

  async bnbPriceUsd() {
    const out = await this.router.getAmountsOut(ethers.parseEther('1'), [this.p.wbnb, this.p.usdt]);
    return Number(ethers.formatEther(out[1]));
  }

  /**
   * Estimate net cost of mint+sell for `shares`.
   * Minted token amount is estimated from pool reserves using the contract's
   * own curve formula (userT = pay * t * 10000 / (u * 9900)); sell proceeds
   * use PancakeSwap getAmountsOut on 98% of that (2% sell tax: 1% burn + 1% kept).
   * This is an estimate only — the consent gate and the post-job HOLD check
   * both also use real balances.
   */
  async estimate(shares = this.p.sharesPerJob) {
    await this.verifyContracts();
    const [cost, reserves, price] = await Promise.all([
      this.mint.costOf(shares), this.mint.reserves(), this.bnbPriceUsd(),
    ]);
    const [rBnb, rToken] = reserves;
    const estTokens = rBnb > 0n ? (cost * rToken * 10000n) / (rBnb * 9900n) : 0n;
    const afterTax = (estTokens * 98n) / 100n;
    let sellBnb = 0n;
    if (afterTax > 0n) {
      const out = await this.router.getAmountsOut(afterTax, [this.p.tokenContract, this.p.wbnb]);
      sellBnb = out[1];
    }
    const netBnb = cost > sellBnb ? cost - sellBnb : 0n;
    return {
      costBnb: cost, estTokens, sellBnb, netBnb,
      bnbPriceUsd: price,
      netUsd: Number(ethers.formatEther(netBnb)) * price,
      costUsd: Number(ethers.formatEther(cost)) * price,
    };
  }

  async balanceBnb(address) { return this.provider.getBalance(address); }
  async tokenBalance(address) { return this.token.balanceOf(address); }
  async isContract(address) { return (await this.provider.getCode(address)) !== '0x'; }
  async receipt(hash) { return this.provider.getTransactionReceipt(hash); }
  async waitReceipt(hash, timeoutMs = 180_000) {
    const start = Date.now();
    for (;;) {
      const r = await this.receipt(hash);
      if (r) return r;
      if (Date.now() - start > timeoutMs) throw new Error('লেনদেনের রসিদ পাওয়া যায়নি (সময় শেষ)।');
      await new Promise((res) => setTimeout(res, 3000));
    }
  }

  /** eth_call simulation; throws with reason on revert. */
  async simulate({ from, to, value, data }) {
    return this.provider.call({ from, to, value: BigInt(value), data });
  }

  // ---- tx builders (pure; guards re-decode them before sending) ----------
  buildMint({ shares, referrer, maxCost, value }) {
    return {
      to: this.p.mintContract, value: BigInt(value),
      data: mintIface.encodeFunctionData('mintWithBnb', [shares, referrer, maxCost]),
      kind: 'mint', args: { shares: BigInt(shares), referrer, maxCost: BigInt(maxCost) },
    };
  }
  buildApprove({ amount }) {
    return {
      to: this.p.tokenContract, value: 0n,
      data: tokenIface.encodeFunctionData('approve', [this.p.router, amount]),
      kind: 'approve', args: { spender: this.p.router, amount: BigInt(amount) },
    };
  }
  buildSell({ amountIn, amountOutMin, to, deadline }) {
    const path = [this.p.tokenContract, this.p.wbnb];
    return {
      to: this.p.router, value: 0n,
      data: routerIface.encodeFunctionData(
        'swapExactTokensForETHSupportingFeeOnTransferTokens',
        [amountIn, amountOutMin, path, to, deadline]),
      kind: 'sell', args: { amountIn: BigInt(amountIn), amountOutMin: BigInt(amountOutMin), path, to, deadline: BigInt(deadline) },
    };
  }
  buildPayout({ to, amountWei }) {
    return { to, value: BigInt(amountWei), data: '0x', kind: 'payout', args: { to, amountWei: BigInt(amountWei) } };
  }

  async quoteSell(amountIn) {
    const afterTax = (BigInt(amountIn) * 98n) / 100n;
    if (afterTax === 0n) return 0n;
    const out = await this.router.getAmountsOut(afterTax, [this.p.tokenContract, this.p.wbnb]);
    return out[1];
  }
}

/**
 * Decode-and-guard a built tx: exact to / selector / args / value.
 * Throws on ANY mismatch. This runs before simulation and baw preview.
 */
export function guardTx(tx, expected, project) {
  const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const fail = (m) => { throw new Error(`লেনদেন গার্ড ব্যর্থ: ${m}`); };
  if (!eq(tx.to, expected.to)) fail(`to ${tx.to} != ${expected.to}`);
  if (BigInt(tx.value) !== BigInt(expected.value)) fail('value মিলছে না');
  if (tx.kind === 'payout') {
    if (tx.data !== '0x') fail('payout data 0x হতে হবে');
    if (!eq(tx.args.to, expected.args.to)) fail('payout recipient মিলছে না');
    return true;
  }
  const iface = tx.kind === 'mint' ? mintIface : tx.kind === 'approve' ? tokenIface : routerIface;
  const fnName = tx.kind === 'mint' ? 'mintWithBnb'
    : tx.kind === 'approve' ? 'approve' : 'swapExactTokensForETHSupportingFeeOnTransferTokens';
  const selector = iface.getFunction(fnName).selector;
  if (!tx.data.toLowerCase().startsWith(selector.toLowerCase())) fail(`selector ${tx.data.slice(0, 10)} != ${selector}`);
  const decoded = iface.decodeFunctionData(fnName, tx.data);
  if (tx.kind === 'mint') {
    if (decoded[0] !== BigInt(expected.args.shares)) fail('shares মিলছে না');
    if (!eq(decoded[1], expected.args.referrer)) fail('referrer মিলছে না');
    if (decoded[2] !== BigInt(expected.args.maxCost)) fail('maxCost মিলছে না');
    if (!eq(tx.to, project.mintContract)) fail('mint contract মিলছে না');
  } else if (tx.kind === 'approve') {
    if (!eq(decoded[0], project.router)) fail('approve spender router নয়');
    if (decoded[1] !== BigInt(expected.args.amount)) fail('approve amount মিলছে না');
    if (!eq(tx.to, project.tokenContract)) fail('token contract মিলছে না');
  } else if (tx.kind === 'sell') {
    if (decoded[0] !== BigInt(expected.args.amountIn)) fail('sell amountIn মিলছে না');
    if (decoded[1] !== BigInt(expected.args.amountOutMin)) fail('sell amountOutMin মিলছে না');
    const path = decoded[2];
    if (path.length !== 2 || !eq(path[0], project.tokenContract) || !eq(path[1], project.wbnb)) fail('sell path মিলছে না');
    if (!eq(decoded[3], expected.args.to)) fail('sell recipient মিলছে না');
    if (!eq(tx.to, project.router)) fail('router মিলছে না');
  }
  return true;
}

/** Parse a mint receipt: Minted + InviteRebate + AIC Transfer to minter. */
export function parseMintReceipt(receipt, project) {
  let minted = null; let rebate = null; let tokenReceived = 0n;
  for (const log of receipt.logs || []) {
    const addr = (log.address || '').toLowerCase();
    try {
      if (addr === project.mintContract.toLowerCase()) {
        const parsed = mintIface.parseLog(log);
        if (parsed?.name === 'Minted') {
          minted = {
            minter: parsed.args[0], agentTokenId: parsed.args[1],
            firstSerial: parsed.args[2], shares: parsed.args[3], paid: parsed.args[4],
          };
        } else if (parsed?.name === 'InviteRebate') {
          rebate = {
            referrer: parsed.args[0], referrerId: parsed.args[1], inviteeId: parsed.args[2],
            day: parsed.args[3], paid: parsed.args[4], rateBps: parsed.args[5],
            rebate: parsed.args[6], owed: parsed.args[7],
          };
        }
      } else if (addr === project.tokenContract.toLowerCase()) {
        const parsed = tokenIface.parseLog(log);
        if (parsed?.name === 'Transfer' && minted
          && parsed.args[1].toLowerCase() === minted.minter.toLowerCase()) {
          tokenReceived += parsed.args[2];
        }
      }
    } catch { /* unrelated log */ }
  }
  // Transfer logs may precede Minted in ordering checks above; second pass if needed.
  if (minted && tokenReceived === 0n) {
    for (const log of receipt.logs || []) {
      if ((log.address || '').toLowerCase() !== project.tokenContract.toLowerCase()) continue;
      try {
        const parsed = tokenIface.parseLog(log);
        if (parsed?.name === 'Transfer' && parsed.args[1].toLowerCase() === minted.minter.toLowerCase()) {
          tokenReceived += parsed.args[2];
        }
      } catch { /* ignore */ }
    }
  }
  return { minted, rebate, tokenReceived };
}
