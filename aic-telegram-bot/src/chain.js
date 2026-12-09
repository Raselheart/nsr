import { ethers } from 'ethers';

// Minimal ABI surface from the Neiro MintSale ABI supplied for this project.
// The successful reference transaction uses mint() selector 0xb2aed6f9.
export const MINT_ABI = [
  'function token() view returns (address)',
  'function pair() view returns (address)',
  'function wbnb() view returns (address)',
  'function registrar() view returns (address)',
  'function opened() view returns (bool)',
  'function totalMinted() view returns (uint256)',
  'function totalPaid() view returns (uint256)',
  'function MAX_PER_TX() view returns (uint256)',
  'function TOTAL_SHARES() view returns (uint256)',
  'function MAX_SUPPLY() view returns (uint256)',
  'function costOf(uint256 shares) view returns (uint256)',
  'function quotaOf(uint256 agentTokenId) view returns (uint256)',
  'function mintedCount(uint256 agentTokenId) view returns (uint256)',
  'function paidOnce(address wallet) view returns (bool)',
  'function reserves() view returns (uint256 rBnb,uint256 rToken)',
  'function mint(uint256 shares,address referrer,uint256 maxCost,uint256 expectedStart,uint256 minTokens,uint256 deadline) payable',
  'function mintWithBnb(uint256 shares,address referrer,uint256 maxCost,uint256 expectedStart,uint256 minTokens,uint256 deadline) payable',
  'event Minted(address indexed minter,uint256 indexed agentTokenId,uint256 firstSerial,uint256 shares,uint256 paid,address indexed referrer,uint256 referrerPaid,uint256 marketingPaid)',
  'event InviteQuota(address indexed referrer,address indexed invitee,uint256 quotaAdded,uint256 totalQuota)',
];
export const TOKEN_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
];
export const ROUTER_ABI = [
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)',
];
export const PAIR_ABI = [
  'function factory() view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112,uint112,uint32)',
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
    this.registrar = null;
    this.pair = null;
    this._verified = null;
  }

  /** Fail-closed verification of Neiro MintSale, token, pair and Pancake router. */
  async verifyContracts() {
    if (this._verified) return this._verified;
    const [token, pair, wbnb, registrar, maxPerTx, factory, routerWeth, mintCode, tokenCode, routerCode] = await Promise.all([
      this.mint.token(), this.mint.pair(), this.mint.wbnb(), this.mint.registrar(),
      this.mint.MAX_PER_TX(), this.router.factory(), this.router.WETH(),
      this.provider.getCode(this.p.mintContract),
      this.provider.getCode(this.p.tokenContract || this.p.mintContract),
      this.provider.getCode(this.p.router),
    ]);
    const pairCode = await this.provider.getCode(pair);
    const pairContract = new ethers.Contract(pair, PAIR_ABI, this.provider);
    const [pairFactory, token0, token1] = await Promise.all([
      pairContract.factory(), pairContract.token0(), pairContract.token1(),
    ]);
    const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    const pairHasExpectedAssets = (eq(token0, token) && eq(token1, wbnb))
      || (eq(token0, wbnb) && eq(token1, token));
    const checks = {
      mintHasCode: mintCode !== '0x',
      tokenHasCode: tokenCode !== '0x',
      pairHasCode: pairCode !== '0x',
      routerHasCode: routerCode !== '0x',
      tokenPresent: token !== ethers.ZeroAddress,
      tokenMatchesEnv: !this.p.tokenContract || eq(token, this.p.tokenContract),
      pairPresent: pair !== ethers.ZeroAddress,
      registrarPresent: registrar !== ethers.ZeroAddress,
      routerWethMatchesWbnb: eq(routerWeth, wbnb),
      routerFactoryPresent: factory !== ethers.ZeroAddress,
      pairAssetsMatch: pairHasExpectedAssets,
      pairFactoryMatchesRouter: eq(pairFactory, factory),
      contractAllowsTenShares: BigInt(maxPerTx) >= 10n,
    };
    if (!Object.values(checks).every(Boolean)) {
      throw new Error(`কন্ট্রাক্ট যাচাই ব্যর্থ: ${JSON.stringify(checks)} — .env-এর Neiro ঠিকানা ও Pancake router যাচাই করুন।`);
    }
    this.p.tokenContract = token;
    this.p.pairContract = pair;
    this.p.wbnb = wbnb;
    this.p.registrar = registrar;
    this.p.maxPerTx = Number(maxPerTx);
    this.token = new ethers.Contract(token, TOKEN_ABI, this.provider);
    this.pair = pairContract;
    this.registrar = new ethers.Contract(registrar, REGISTRAR_ABI, this.provider);
    this._verified = { token, pair, wbnb, registrar, factory, maxPerTx, checks };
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
    const [opened, info] = await Promise.all([
      this.mint.opened(), this.agentInfo(address),
    ]);
    const out = { opened, ...info, minted: null, quota: null, paidOnce: null, remaining: null };
    if (info.hasAgent) {
      // Neiro's paidOnce mapping is keyed by wallet address, not Agent token ID.
      const [minted, quota, paidOnce] = await Promise.all([
        this.mint.mintedCount(info.agentId), this.mint.quotaOf(info.agentId), this.mint.paidOnce(address),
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
   * costOf(shares) is the contract's authoritative live mint quote.
   * Do not infer token output from LP reserves: minting is not a normal swap.
   * The pre-mint USD figure is the gross mint cost, not net cost after a sale.
   */
  async estimate(shares = this.p.sharesPerJob) {
    await this.verifyContracts();
    const [cost, price] = await Promise.all([
      this.mint.costOf(shares), this.bnbPriceUsd(),
    ]);
    const costUsd = Number(ethers.formatEther(cost)) * price;
    return {
      costBnb: cost,
      estTokens: 0n, // actual minted amount is read from the Minted receipt / Transfer log
      sellBnb: 0n,   // sell proceeds cannot be quoted until actual minted tokens are known
      netBnb: cost,  // conservative pre-sale gross-cost ceiling, not a net-cost estimate
      bnbPriceUsd: price,
      netUsd: costUsd,
      costUsd,
    };
  }

  /** Build transaction guards from current sale state. Match the successful reference TX's minTokens=0. */
  async mintParameters({ shares, deadlineSeconds = 300 }) {
    await this.verifyContracts();
    const quantity = BigInt(shares);
    const [maxPerTx, totalMinted] = await Promise.all([
      this.mint.MAX_PER_TX(), this.mint.totalMinted(),
    ]);
    if (quantity < 1n || quantity > BigInt(maxPerTx) || quantity > 10n) {
      throw new Error(`এক Transaction-এ ১ থেকে ${maxPerTx.toString()} Shares Mint করা যাবে (Bot limit ১০)।`);
    }
    return {
      expectedStart: BigInt(totalMinted) + 1n,
      // Reference successful transaction used zero. Do not invent a token quote
      // from LP reserves; a wrong minTokens estimate can make a valid mint revert.
      minTokens: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + Math.max(60, Number(deadlineSeconds))),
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

  async simulate({ from, to, value, data }) {
    return this.provider.call({ from, to, value: BigInt(value), data });
  }

  // The Neiro ABI exposes both mint() and mintWithBnb(); reference tx uses mint().
  buildMint({ shares, referrer, maxCost, expectedStart, minTokens, deadline, value }) {
    const args = {
      shares: BigInt(shares), referrer: ethers.getAddress(referrer), maxCost: BigInt(maxCost),
      expectedStart: BigInt(expectedStart), minTokens: BigInt(minTokens), deadline: BigInt(deadline),
    };
    return {
      to: this.p.mintContract, value: BigInt(value),
      data: mintIface.encodeFunctionData('mint', [
        args.shares, args.referrer, args.maxCost, args.expectedStart, args.minTokens, args.deadline,
      ]),
      kind: 'mint', args,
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

/** Decode-and-guard a built tx: exact recipient, selector, args and value. */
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
  const fnName = tx.kind === 'mint' ? 'mint'
    : tx.kind === 'approve' ? 'approve' : 'swapExactTokensForETHSupportingFeeOnTransferTokens';
  const selector = iface.getFunction(fnName).selector;
  if (!tx.data.toLowerCase().startsWith(selector.toLowerCase())) fail(`selector ${tx.data.slice(0, 10)} != ${selector}`);
  const decoded = iface.decodeFunctionData(fnName, tx.data);
  if (tx.kind === 'mint') {
    const names = ['shares', 'maxCost', 'expectedStart', 'minTokens', 'deadline'];
    const indexes = [0, 2, 3, 4, 5];
    for (let i = 0; i < indexes.length; i++) {
      if (decoded[indexes[i]] !== BigInt(expected.args[names[i]])) fail(`${names[i]} মিলছে না`);
    }
    if (!eq(decoded[1], expected.args.referrer)) fail('referrer মিলছে না');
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

/** Parse Neiro's Minted event and the BEP-20 Transfer to the minter. */
export function parseMintReceipt(receipt, project) {
  let minted = null;
  let inviteQuota = null;
  let tokenReceived = 0n;
  for (const log of receipt.logs || []) {
    const addr = (log.address || '').toLowerCase();
    if (addr === project.mintContract.toLowerCase()) {
      try {
        const parsed = mintIface.parseLog(log);
        if (parsed?.name === 'Minted') {
          minted = {
            minter: parsed.args.minter,
            agentTokenId: parsed.args.agentTokenId,
            firstSerial: parsed.args.firstSerial,
            shares: parsed.args.shares,
            paid: parsed.args.paid,
            referrer: parsed.args.referrer,
            referrerPaid: parsed.args.referrerPaid,
            marketingPaid: parsed.args.marketingPaid,
          };
        } else if (parsed?.name === 'InviteQuota') {
          inviteQuota = {
            referrer: parsed.args.referrer,
            invitee: parsed.args.invitee,
            quotaAdded: parsed.args.quotaAdded,
            totalQuota: parsed.args.totalQuota,
          };
        }
      } catch { /* unrelated mint-contract log */ }
    } else if (addr === project.tokenContract.toLowerCase()) {
      try {
        const parsed = tokenIface.parseLog(log);
        if (parsed?.name === 'Transfer' && parsed.args.from === ethers.ZeroAddress) {
          // Only count newly minted tokens transferred to the minter once known.
          if (minted && parsed.args.to.toLowerCase() === minted.minter.toLowerCase()) {
            tokenReceived += parsed.args.value;
          }
        }
      } catch { /* unrelated token log */ }
    }
  }
  // Transfer may appear before Minted in receipt log order; scan again if needed.
  if (minted && tokenReceived === 0n) {
    for (const log of receipt.logs || []) {
      if ((log.address || '').toLowerCase() !== project.tokenContract.toLowerCase()) continue;
      try {
        const parsed = tokenIface.parseLog(log);
        if (parsed?.name === 'Transfer' && parsed.args.from === ethers.ZeroAddress
          && parsed.args.to.toLowerCase() === minted.minter.toLowerCase()) {
          tokenReceived += parsed.args.value;
        }
      } catch { /* ignore */ }
    }
  }
  const referral = minted ? {
    referrer: minted.referrer,
    referrerPaid: minted.referrerPaid,
    marketingPaid: minted.marketingPaid,
  } : null;
  return { minted, referral, inviteQuota, tokenReceived };
}
