# Shield multichain provider

Multichain is a separate provider under `window.shield.multichain`, following
Shield's pattern of dedicated provider namespaces (such as `window.shield.bridge`).
It has no dependency on the Aleo wallet standard or adapter.

## Account model

Shield is not a general main-seed multichain wallet today: main-seed EVM and
Solana addresses stay internal to Shield's own Deposit/Hyperlane bridge flow and
are **not** exposed to dApps.

Instead, `window.shield.multichain` exposes **ephemeral addresses**: EVM
addresses derived from each Aleo account's private key. Shield runs
HKDF-SHA-256 (info `shield/trading/v1/evm`) over the key's seed to get a
12-word BIP-39 phrase, then derives address `i` at `m/44'/60'/0'/0/i`. Accounts
from a mnemonic and accounts imported as a single private key both recover the
same addresses. The full steps and a test vector are in shield-core's
`docs/ephemeral-evm-derivation.md`.

## Availability (V1)

The Shield wallet serves `multichain.evm` only to the official Shield sites
(`swap.shield.fi`, `testnet.swap.shield.fi`, `bridge.shield.fi`; dev wallet
builds also allow preview deploys and `localhost`). Other sites get empty
capabilities, no accounts, and every other call refused. The `solana`
namespace is not injected yet.

## Public API

```ts
import { createShieldMultichainClient } from '@provablehq/shield-multichain';

const multichain = createShieldMultichainClient();
const caps = await multichain.evm.getCapabilities();
const evm = await multichain.evm.requestAccount();
const fresh = await multichain.evm.requestAccount({ intent: 'new' });

const signature = await multichain.evm.signTypedData({
  from: evm.address,
  typedData,
});

const txHash = await multichain.evm.sendTransaction({
  from: evm.address,
  chainId: 5042,
  to: '0x...',
  data: '0x...',
});
```

## Permission and safety rules

- **Strict per-origin isolation (1 address → 1 app, 1 app → many addresses):**
  Each derived account belongs to at most one origin and is never offered to
  another site. An app can call `getAccounts()` to silently restore all accounts
  already granted to its own origin (e.g. after a reload), or call
  `requestAccount({ intent: 'new' })` to create another isolated account.
  Derivation paths and seed phrases stay inside Shield's UI.
- **Explicit approval per action:** Every account disclosure, message/typed-data
  signature, and transaction requires explicit user review in Shield. Known
  protocols (such as HyperCore EIP-712 actions or Circle CCTP/xReserve calls)
  receive decoded review screens; other calls get a generic review screen
  showing "Effect: Unknown" and the raw parameters.
- **`sendTransaction` or `signTransaction`:** use `sendTransaction` when Shield
  should simulate and broadcast through its own RPC for `chainId`;
  `signTransaction` returns the signed transaction for the site to broadcast.
- **No unreviewable HyperCore actions:** HyperCore typed data other than agent
  approval and USDC withdrawal is refused.
- **No blind hash signing:** `signMessage` refuses a bare 32-byte hex value,
  because the user cannot see what a hash authorizes.
- **Payload-less invalidation events:** `accountsChanged` and `disconnect` carry
  no addresses so switching Aleo accounts never leaks another account to a
  connected site. Pending client calls reject with `SESSION_CHANGED`.
- **Origin and session binding:** An Aleo `connect` grant does not authorize
  multichain disclosure or signing. Wallets recheck origin, active Aleo account,
  lock state, and grant validity before and after every async approval step.

## Transport separation

Injected providers and mobile WebViews expose `window.shield.multichain.evm` /
`.solana`. `createRelayMultichainProvider(transport)` (experimental: no Shield wallet
serves it yet) maps the same
contract over a connected relay transport using `multichain.<family>.<method>`
RPC method names and `multichain.accountsChanged` / `multichain.disconnect`
events. Solana binary payloads (`Uint8Array`) are base64-encoded over JSON
transports.
