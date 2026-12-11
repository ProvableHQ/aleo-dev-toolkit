# @provablehq/shield-multichain

Optional client for Shield's EVM ephemeral addresses, separate from the Aleo
wallet adapter, standard, and React hook. This package has no runtime dependencies.

```ts
import { createShieldMultichainClient } from '@provablehq/shield-multichain';

const multichain = createShieldMultichainClient();
const capabilities = await multichain.evm.getCapabilities();
const evm = await multichain.evm.requestAccount();
const freshEvm = await multichain.evm.requestAccount({ intent: 'new' });
```

The injected contract is `window.shield.multichain` with optional `evm` and
`solana` namespaces. The client accepts any `1.x.y` provider version and fails
with `UNSUPPORTED` on another major version. Accounts returned by `requestAccount()`
are **ephemeral addresses**: isolated, per-Aleo-account derived accounts (never
Shield's internal main-seed deposit bridge addresses). The wallet owns
derivation, account selection, and recovery.

## Availability (V1)

- **Shield sites only.** The Shield wallet serves `multichain.evm` only to the
  official Shield sites (`swap.shield.fi`, `testnet.swap.shield.fi`,
  `bridge.shield.fi`; dev wallet builds also allow preview deploys and
  `localhost`). Other sites get
  `{ chainIds: [], authorizationChainIds: [], methods: [] }` from
  `getCapabilities()`, `[]` from `getAccounts()`, and every other call is
  refused. Publishing this package does not open the API to third-party dApps.
- **EVM only.** The `solana` namespace is defined for a later release; the
  wallet does not inject it yet, so `multichain.solana` calls fail with
  `UNSUPPORTED`.
- Check `getCapabilities()` before calling a method.

## EVM methods

- `getCapabilities()` — returns `{ chainIds, authorizationChainIds, methods }`
  supported by the wallet (`authorizationChainIds` defaults to `[]` on older
  1.x wallet builds).
- `getAccounts()` — silent read (no prompt) of EVM accounts already granted to
  this origin for the active Aleo account. Returns `[]` if locked, disconnected,
  or none have been shared yet.
- `requestAccount({ intent?: 'current' | 'new' })` — requests wallet approval to
  share an isolated EVM account. Sharing grants no signing authority.
- `signMessage({ from, message })` — EIP-191 `personal_sign` (UTF-8 or hex).
  A bare 32-byte hex value (a hash) is refused unless `from` is delegated to
  the wallet's pinned EIP-7702 delegate contract (or was delegated by Shield
  within the last 10 minutes).
- `signTypedData({ from, typedData })` — EIP-712 structured data signing.
- `signAuthorization({ from, chainId, contractAddress, nonce })` — signs an
  EIP-7702 delegation authorization for `from` on an `authorizationChainIds`
  chain, returning a 65-byte signature hex.
- `sendTransaction(request)` — wallet validates, simulates (`eth_call`), signs,
  and broadcasts an EIP-1559 transaction on `chainId`, returning the tx hash.
- `signTransaction(request)` — signs an EIP-1559 transaction without
  broadcasting, returning raw signed tx hex.

Transaction requests take `from`, `chainId`, `to` and optional `data`, `value`,
`nonce`, `gas`, `maxFeePerGas`, `maxPriorityFeePerGas`. The client drops any
other field (such as `type` or `gasLimit`) before calling the wallet. The wallet
refuses chains it does not know.

The wallet refuses HyperCore (`HyperliquidTransaction:*`) typed data other
than agent approval and USDC withdrawal, because it cannot show what other
actions move.

## Solana methods (not yet available in the wallet)

- `getCapabilities()` — returns `{ clusters, methods }`.
- `getAccounts()` — silent read of Solana accounts already granted to this origin.
- `requestAccount({ intent?: 'current' | 'new' })` — requests wallet approval to
  share an isolated Solana account.
- `signMessage({ from, message })` — signs arbitrary bytes, returning `{ signature }`.
- `signTransaction({ from, transaction, cluster? })` — signs a serialized
  transaction, returning `{ signedTransaction }`.
- `signAndSendTransaction({ from, transaction, cluster? })` — signs and submits
  a serialized transaction, returning `{ signature }`.

## Lifecycle and relay transport

The provider emits `accountsChanged` and `disconnect` without account data.
A pending call rejects with `ShieldMultichainError('SESSION_CHANGED')` as soon
as either event arrives. This stops the page waiting; it does not withdraw the
request from the wallet, which closes its own review when the wallet locks or
the account changes. A replaced provider or namespace object is detected when
the wallet answers, and that answer is discarded with `SESSION_CHANGED`. Clear
displayed addresses on either event.

## Errors

The client throws `ShieldMultichainError` with a stable `code` (checkable via
`isShieldMultichainError(error, code?)`):

- **Client-detected:** `UNSUPPORTED`, `INVALID_RESPONSE`, `SESSION_CHANGED`.
- **Wallet refusals:** `USER_REJECTED` (EIP-1193 `4001`), `UNAUTHORIZED`
  (`4100` — origin not allowed, account not shared, or wallet not connected),
  `UNSUPPORTED_CHAIN` (`4901`/`4902` — unsupported chain or cross-network
  mismatch), `INVALID_REQUEST` (malformed payload or refused hash/typed data),
  `BUSY` (too many pending requests), `TRANSACTION_FAILED` (simulation
  revert, nonce mismatch, or a broadcast the network refused), and
  `TRANSACTION_UNKNOWN` (the broadcast timed out or lost its connection after
  signing: the transaction may still land).
- **Unknown broadcast outcome:** a `TRANSACTION_UNKNOWN` error carries the
  signed transaction's hash on `error.hash`. Look it up before you retry, or
  the retry can send a second transaction.

Normalized wallet errors keep the original error on `error.cause`. Errors
without a recognized code pass through unchanged.

**Experimental:** no Shield wallet serves the relay transport yet. For an
already-connected remote transport, `createRelayMultichainProvider(transport)`
maps all `evm` and `solana` methods onto `multichain.<family>.<method>` RPC
calls (encoding Solana `Uint8Array` payloads as base64 on the wire).

See [the integration guide](../../docs/account-discovery.md) for shared-core,
extension, mobile, and embedded-wallet responsibilities.
