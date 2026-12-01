---
'@provablehq/aleo-types': minor
'@provablehq/aleo-wallet-standard': minor
'@provablehq/aleo-wallet-adapter-core': minor
'@provablehq/aleo-wallet-adapter-shield': minor
'@provablehq/aleo-wallet-adapter-react': minor
---

Add a bridge-independent requestAddressEncoding API, optional provider capability
detection, wallet-owned request validation, public commitment response validation, and
React wallet support, plus a minimal example that requests an encoding and
displays the EVM recipient.

Forward address encoding and shielded USDCx mint preparation over the Shield relay,
wake the mobile app for allowance approval, and map unsupported-method (4200)
responses to WalletFeatureNotAvailableError. Relay capabilities indicate that a
call can be attempted; the paired wallet determines support on the first call.
Dapps using XReserve over a relay pairing now see supportsShieldedUsdcxMint report
true, enabling USDCx preparation attempts with the same unsupported-method handling.
Address encoding requires Shield extension builds containing
[ProvableHQ/shield-extension#1259](https://github.com/ProvableHQ/shield-extension/pull/1259)
or mobile builds containing
[ProvableHQ/shield-mobile#1477](https://github.com/ProvableHQ/shield-mobile/pull/1477).

prepareShieldedUsdcxMint validates requestId before checking the connection. A
disconnected call with an invalid requestId now throws WalletInputRequestInvalidError
instead of WalletNotConnectedError.

WalletContextState adds required supportsAddressEncoding and requestAddressEncoding
fields. Consumers constructing context values by hand, including test mocks, must
provide both fields.
