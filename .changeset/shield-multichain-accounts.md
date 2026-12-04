---
'@provablehq/shield-multichain': minor
---

Introduce `@provablehq/shield-multichain`, a client for Shield's EVM ephemeral
addresses under `window.shield.multichain.evm`: `getCapabilities`, silent
`getAccounts`, `requestAccount`, message, typed-data and transaction signing,
transaction submission, response validation and session invalidation. The
wallet serves it to official Shield sites only. Solana types and an
experimental relay transport are included for later use; the wallet does not
serve them yet. The Aleo adapter APIs are unchanged.
