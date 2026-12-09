# Neiro Agent Telegram Bot (BNB Smart Chain)

এই ZIP-টি আগের AIC Telegram Bot-এর structure ধরে Neiro MintSale-এর জন্য migrate করা হয়েছে।

## Project addresses (BSC / chainId 56)

- MintSale: `0x028Eeea180c2Bc0174e3599D2E5f2532a49854C6`
- Token: `0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD`
- WBNB: `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`
- Router: `0x10ED43C718714eb63d5aA57B78B54704E256024E` (PancakeSwap V2; runtime factory/pair checks must pass)

The user-supplied ABI is saved at `research/neiro-mint-abi.json`.
The successful reference transaction supplied in chat uses `mint(uint256,address,uint256,uint256,uint256,uint256)`
with selector `0xb2aed6f9`; this differs from AIC's old three-argument `mintWithBnb`.

## Mint arguments

- `shares`: configured `SHARES_PER_JOB`, capped at 10 by the bot.
- `referrer`: the owner/referrer Agent-ID wallet.
- Consent ceiling: the `costOf(shares)` quote shown to the user plus 2% headroom. If the refreshed quote exceeds that ceiling before execution, mint is blocked and fresh consent is required. The Mint call itself uses `maxCost = msg.value =` the freshly-read `costOf(shares)` (matching the supplied successful reference TX), so the unused 2% headroom is not sent.
- `expectedStart`: freshly read `totalMinted() + 1`.
- `minTokens`: zero, matching the successful reference transaction supplied in chat. This means the contract does not enforce a minimum token output; receipt logs are checked after execution.
- `deadline`: current Unix time + 5 minutes.

The bot re-reads `costOf(shares)`, `MAX_PER_TX()` and `totalMinted()` before mint, checks that the refreshed `costOf(shares)` remains within the ceiling the user approved, sets `maxCost` and `msg.value` to the freshly-read exact cost, simulates the exact calldata, runs the Binance Agentic Wallet transaction preview, and only then executes. A stale `expectedStart`, exceeded `maxCost` or expired deadline should revert before minting. Mint availability is determined by contract simulation, not by treating `opened()` as a mint gate.

## Important behavior changes from AIC

- Neiro's ABI has no `paused()` function. `opened()` is reported as pool/trading state, not treated as a mint gate; exact mint availability is checked by simulation.
- Neiro's `paidOnce` mapping is keyed by wallet `address`, while `mintedCount` and `quotaOf` are keyed by Agent Token ID.
- Neiro `Minted` event has 8 fields; referral address and paid amounts are parsed from that event. The old AIC `InviteRebate` event is not used.
- `MAX_PER_TX()` is checked on-chain; the bot caps jobs at 10 shares.
- Contract, token, pair, WBNB, router factory and pair assets are checked before use.
- The bot records the wallet's token balance before mint; it verifies only tokens newly received from this mint and never falls back to selling the wallet's entire pre-existing token balance.
- `MAX_NET_COST_USD` is checked against the realized BNB balance delta after a successful sell; it is a payout hold threshold, not a pre-mint loss guarantee.

## Setup

```bash
cp .env.example .env
npm ci
npm run check
npm test
```

Keep `DRY_RUN=true` until the `npm run check` output confirms every contract, token, pair, router and Agent ID check. DRY_RUN simulates only the Mint transaction; it does not send Mint, Sell or Payout. `minTokens=0` follows the supplied successful reference transaction but offers no minimum-token-output protection. Only turn live execution on after reviewing the current `costOf(10)`, transaction value, Mint preview, and the risk of proceeding without a minTokens floor.

## Security notes

- `.env`, Binance Wallet session data, Telegram bot token, private keys and recovery phrases are secrets. Never commit or upload them.
- This migration has **not** sent a transaction or tested a live wallet.
- `research/src/AgentMint.sol`, `research/mint-contract.json`, and `research/src/AgentToken.sol` are legacy AIC research artifacts from the original ZIP. They are **not** Neiro source code. Use the saved Neiro ABI for integration and check the deployed source before live transactions.
- The Neiro ABI JSON is the ABI provided in this conversation; a successful transaction and selector were compared with the supplied reference TX, but this is not a security audit.
