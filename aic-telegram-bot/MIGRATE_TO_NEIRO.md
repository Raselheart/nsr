# Codespaces-এ AIC থেকে Neiro-তে পরিবর্তন

পুরনো `.env` থাকলে সেটি `.env.example` দিয়ে স্বয়ংক্রিয়ভাবে overwrite করা হবে না। Secrets অক্ষত রেখে `.env`-এ এই Project মানগুলো নিজে আপডেট করুন:

```dotenv
PROJECT_NAME=Neiro Agent
PROJECT_SYMBOL=NEIRO
PROJECT_WEBSITE=https://neiroagent.meme
CHAIN_ID=56
MINT_CONTRACT_ADDRESS=0x028Eeea180c2Bc0174e3599D2E5f2532a49854C6
TOKEN_CONTRACT_ADDRESS=0xa3935c432f9Cc406535e429b14ee3dC425b4e6DD
PANCAKE_ROUTER_ADDRESS=0x10ED43C718714eb63d5aA57B78B54704E256024E
SHARES_PER_JOB=10
DRY_RUN=true
```

`TELEGRAM_BOT_TOKEN`, `REFERRER_ADDRESS`, `ADMIN_CODE` এবং অন্যান্য secret/config নিজের বর্তমান `.env` থেকে রাখুন। নতুন ZIP-এ কোনো `.env` বা Wallet session নেই।

তারপর:

```bash
npm ci
npm run check
npm test
```

`npm run check`-এ contract/token/pair/router factory mismatch থাকলে live mode চালু করবেন না। `DRY_RUN=true` রেখেই প্রথমে wallet Preview এবং simulation পরীক্ষা করুন। `opened()` false হলেই Mint বন্ধ হয়—এমন ধরে নেওয়া হয়নি; সঠিক mint eligibility contract-এর eth_call simulation-এ যাচাই হবে। মিন্টের `minTokens=0` reference successful transaction-এর সঙ্গে মেলে, তবে token-output minimum protection দেয় না।
