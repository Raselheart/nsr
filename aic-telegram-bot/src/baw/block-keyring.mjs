// Loaded into every baw child process via NODE_OPTIONS=--import=<this file>.
// Registers the ESM loader hooks that block @napi-rs/keyring / keytar.
import { register } from 'node:module';

try {
  register('./keyring-loader.mjs', import.meta.url);
} catch {
  // Node >= 20.6 supports module.register; if it ever fails we still must not
  // crash baw here — the adapter additionally isolates HOME/BINANCE_BAW_DIR.
}
