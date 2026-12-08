// ESM loader hooks: block OS keyring access inside baw child processes.
// baw 1.13.x tries `@napi-rs/keyring` with a GLOBAL service/account
// ("baw"/"agentSessionId"); on macOS that is the Keychain, on Linux the
// Secret Service. If that succeeded, parallel per-job wallets would share
// one session. Throwing here makes baw fall back to its encrypted
// session.json inside BINANCE_BAW_DIR (per-job folder).
const BLOCKED = ['@napi-rs/keyring', 'keytar'];

export async function resolve(specifier, context, nextResolve) {
  if (BLOCKED.some((b) => specifier === b || specifier.startsWith(`${b}/`))) {
    const err = new Error(`keyring blocked for per-wallet isolation: ${specifier}`);
    err.code = 'ERR_KEYRING_BLOCKED';
    throw err;
  }
  return nextResolve(specifier, context);
}
