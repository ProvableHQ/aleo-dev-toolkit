import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout as nextTask } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { Network } = require('../packages/aleo-types/dist/index.js');
const {
  WalletError,
  WalletFeatureNotAvailableError,
  WalletNotConnectedError,
} = require('../packages/aleo-wallet-adapter/core/dist/index.js');
const {
  ShieldWalletAdapter,
} = require('../packages/aleo-wallet-adapter/wallets/shield/dist/index.js');
const { WalletDecryptPermission } = require('../packages/aleo-wallet-standard/dist/index.js');
const request = () => ({ network: Network.TESTNET });
const recipient = 'aleo1c4ymujuysflp8uurmk5n8zrquur9pyqdhz2ty9s82prs96eydqpsfrahgf';
const response = { commitmentHex: 'ab'.repeat(32) };
function fixture({ encode = async () => response, supported = true } = {}) {
  const calls = [];
  const provider = {
    connect: async () => ({ address: 'aleo1signer' }),
    disconnect: async () => undefined,
    on() {},
    off() {},
    ...(supported
      ? {
          requestAddressEncoding: async payload => {
            calls.push(payload);
            return await encode(payload);
          },
        }
      : {}),
  };
  const oldWindow = globalThis.window,
    oldDocument = globalThis.document;
  globalThis.window = { shield: provider, addEventListener() {}, removeEventListener() {} };
  globalThis.document = { readyState: 'complete' };
  let adapter;
  try {
    adapter = new ShieldWalletAdapter({ remote: false });
  } finally {
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  }
  return {
    adapter,
    provider,
    calls,
    connect: () => adapter.connect(Network.TESTNET, WalletDecryptPermission.NoDecrypt, []),
  };
}

function relayFixture(t, { reply = async () => response, mobile = false } = {}) {
  const calls = [];
  const urls = [];
  const location = {
    set href(url) {
      urls.push(url);
    },
  };
  for (const [name, value] of Object.entries({
    window: { location },
    document: undefined,
    navigator: { userAgent: mobile ? 'iPhone' : 'Desktop' },
    localStorage: undefined,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const transport = {
    connected: false,
    connect: async () => ({
      url: 'shield://connect?channelId=encoding-test',
      resumed: false,
      connected: Promise.resolve({ address: 'aleo1signer' }),
    }),
    async waitForWallet() {
      this.connected = true;
    },
    async request(method, params) {
      if (method === 'disconnect') return;
      calls.push({ method, params });
      return reply(method, params);
    },
    disconnect() {},
    on() {},
  };
  const adapter = new ShieldWalletAdapter({
    preferExtension: false,
    remote: { transport: () => transport, onConnectUrl: url => urls.push(url) },
  });
  t.after(() => adapter.disconnect());
  return {
    adapter,
    calls,
    urls,
    connect: (permission = WalletDecryptPermission.NoDecrypt) =>
      adapter.connect(Network.TESTNET, permission, []),
  };
}

test('relay pairing forwards address encoding with a single request parameter', async t => {
  const { adapter, calls, urls, connect } = relayFixture(t);
  assert.equal(adapter.supportsAddressEncoding, false);
  await connect();
  assert.equal(urls[0], 'shield://connect?channelId=encoding-test');
  assert.equal(adapter.supportsAddressEncoding, true);
  const input = Object.freeze({ ...request(), recipient });
  assert.deepEqual(await adapter.requestAddressEncoding(input), response);
  assert.deepEqual(calls, [{ method: 'requestAddressEncoding', params: [input] }]);
});

const mintRequest = () => ({
  ...request(),
  requestId: 'relay-mint-test',
  sourceChain: 'ethereum-sepolia',
  amount: '1000000',
  maxFee: '10000',
});
const mintResponse = {
  mintId: 'mint-1',
  ...response,
  sourceChain: 'ethereum-sepolia',
  chainId: 11155111,
  xReserve: '0x' + '11'.repeat(20),
  deposit: {
    amount: '1000000',
    maxFee: '10000',
    localToken: '0x' + '22'.repeat(20),
    remoteDomain: 10002,
    remoteRecipient: '0x' + '33'.repeat(32),
    hookData: '0x02' + response.commitmentHex + '00'.repeat(32),
  },
};

test('relay pairing forwards USDCx preparation with a single request parameter', async t => {
  const { adapter, calls, connect } = relayFixture(t, { reply: async () => mintResponse });
  await connect();
  assert.equal(adapter.supportsShieldedUsdcxMint, true);
  const input = Object.freeze(mintRequest());
  assert.deepEqual(await adapter.prepareShieldedUsdcxMint(input), {
    ...mintResponse,
    requestId: input.requestId,
  });
  assert.deepEqual(calls, [{ method: 'prepareShieldedUsdcxMint', params: [input] }]);
});

for (const [method, makeRequest, capability, feature] of [
  ['requestAddressEncoding', request, 'supportsAddressEncoding', 'shield:request-address-encoding'],
  [
    'prepareShieldedUsdcxMint',
    mintRequest,
    'supportsShieldedUsdcxMint',
    'shield:prepare-shielded-usdcx-mint',
  ],
]) {
  test(`relay ${method} maps 4200 to the missing feature and emits the mapped error`, async t => {
    const { adapter, connect } = relayFixture(t, {
      reply: async () => {
        throw { code: 4200, message: 'Unsupported method' };
      },
    });
    await connect();
    assert.equal(adapter[capability], true);
    const errors = [];
    adapter.on('error', error => errors.push(error));
    await assert.rejects(adapter[method](makeRequest()), error => {
      assert.ok(error instanceof WalletFeatureNotAvailableError);
      assert.ok(error.message.includes(feature));
      assert.equal(errors.at(-1), error);
      return true;
    });
  });

  test(`relay ${method} wakes the phone for allowance approval regardless of decrypt permission`, async t => {
    const { adapter, calls, urls, connect } = relayFixture(t, {
      mobile: true,
      reply: async () => (method === 'requestAddressEncoding' ? response : mintResponse),
    });
    for (const permission of Object.values(WalletDecryptPermission)) {
      await connect(permission);
      urls.length = 0;
      // Exercise needsApproval through the public method, including a later
      // request: the dapp cannot know whether the allowance has run out.
      for (let attempt = 0; attempt < 2; attempt++) {
        await adapter[method](makeRequest());
        assert.equal(calls.at(-1).method, method);
        await nextTask(0);
        assert.equal(urls.at(-1), 'shield://wake?channelId=encoding-test');
        assert.equal(urls.length, attempt + 1);
      }
      await adapter.disconnect();
    }
  });
}

test('detects the provider method without substituting USDCx preparation', () => {
  const { adapter, provider } = fixture({ supported: false });
  provider.prepareShieldedUsdcxMint = async () => ({});
  assert.equal(adapter.supportsShieldedUsdcxMint, true);
  assert.equal(adapter.supportsAddressEncoding, false);
  provider.requestAddressEncoding = async () => response;
  assert.equal(adapter.supportsAddressEncoding, true);
  delete provider.requestAddressEncoding;
  assert.equal(adapter.supportsAddressEncoding, false);
});
test('requires connection and the actual provider capability', async () => {
  const { adapter, connect } = fixture({ supported: false });
  await assert.rejects(adapter.requestAddressEncoding(request()), WalletNotConnectedError);
  await connect();
  await assert.rejects(adapter.requestAddressEncoding(request()), WalletFeatureNotAvailableError);
});
test('does not advertise methods synthesized by a legacy mobile proxy', () => {
  const { adapter, provider } = fixture({ supported: false });
  Object.setPrototypeOf(provider, new Proxy({}, { get: () => async () => response }));
  assert.equal(typeof provider.requestAddressEncoding, 'function');
  assert.equal(adapter.supportsAddressEncoding, false);
});
test('requires no route or bridge grant and returns only the public commitment', async () => {
  const { adapter, calls, connect } = fixture({
    encode: async () => ({ ...response, secretNonce: 'private', counter: 12, recipient: 'hidden' }),
  });
  await connect();
  assert.deepEqual(await adapter.requestAddressEncoding(Object.freeze(request())), response);
  assert.deepEqual(calls, [{ network: Network.TESTNET }]);
});
test('forwards a shallow copy with unchanged values for wallet-owned validation', async () => {
  const input = Object.freeze({ ...request(), recipient });
  const { adapter, calls, connect } = fixture();
  await connect();
  await adapter.requestAddressEncoding(input);
  assert.deepEqual(calls[0], input);
  assert.notEqual(calls[0], input);
});
test('provider mutations do not change the caller request', async () => {
  const input = { ...request(), recipient };
  const original = { ...input };
  const { adapter, connect } = fixture({
    encode: async payload => {
      payload.network = Network.MAINNET;
      delete payload.recipient;
      return response;
    },
  });
  await connect();
  await adapter.requestAddressEncoding(input);
  assert.deepEqual(input, original);
});
test('preserves the provider receiver for optional method calls', async () => {
  const { adapter, provider, connect } = fixture();
  provider.requestAddressEncoding = async function () {
    assert.equal(this, provider);
    return response;
  };
  await connect();
  assert.deepEqual(await adapter.requestAddressEncoding(request()), response);
});
test('forwards mainnet and testnet requests with an explicit Aleo recipient', async () => {
  const { adapter, calls, connect } = fixture();
  await connect();
  for (const network of [Network.MAINNET, Network.TESTNET]) {
    assert.deepEqual(await adapter.requestAddressEncoding({ network, recipient }), response);
  }
  assert.deepEqual(calls, [
    { network: Network.MAINNET, recipient },
    { network: Network.TESTNET, recipient },
  ]);
});
test('delegates invalid requests to the wallet and preserves its rejection', async () => {
  const failure = new Error('Wallet rejected the request');
  const { adapter, calls, connect } = fixture({
    encode: async () => {
      throw failure;
    },
  });
  await connect();
  const errors = [];
  adapter.on('error', error => errors.push(error));
  for (const input of [
    undefined,
    null,
    {},
    { network: Network.CANARY },
    { ...request(), bridge: 'hyperlane' },
  ]) {
    await assert.rejects(adapter.requestAddressEncoding(input), error => error === failure);
    assert.deepEqual(calls.at(-1), { ...input });
    assert.equal(errors.at(-1), failure);
  }
});
test('rejects malformed provider commitments', async () => {
  for (const invalid of [
    undefined,
    null,
    {},
    { commitmentHex: 42 },
    { commitmentHex: 'AB'.repeat(32) },
    { commitmentHex: '0x' + response.commitmentHex },
    { commitmentHex: 'ab'.repeat(31) },
  ]) {
    const { adapter, connect } = fixture({ encode: async () => invalid });
    await connect();
    const errors = [];
    adapter.on('error', error => errors.push(error));
    await assert.rejects(adapter.requestAddressEncoding(request()), error => {
      assert.ok(error instanceof WalletError);
      assert.equal(errors.at(-1), error);
      return true;
    });
  }
});
test('each call requests a fresh identity', async () => {
  let counter = 0;
  const { adapter, calls, connect } = fixture({
    encode: async () => ({ commitmentHex: (++counter).toString(16).padStart(64, '0') }),
  });
  await connect();
  const results = await Promise.all([
    adapter.requestAddressEncoding(request()),
    adapter.requestAddressEncoding(request()),
  ]);
  assert.notEqual(results[0].commitmentHex, results[1].commitmentHex);
  assert.equal(calls.length, 2);
});
test('propagates provider failures and permits a later fresh request', async () => {
  const failure = new Error('Wallet refused');
  let reject = true;
  const { adapter, connect } = fixture({
    encode: async () => {
      if (reject) throw failure;
      return response;
    },
  });
  await connect();
  const errors = [];
  adapter.on('error', error => errors.push(error));
  await assert.rejects(adapter.requestAddressEncoding(request()), error => error === failure);
  assert.equal(errors.at(-1), failure);
  reject = false;
  assert.deepEqual(await adapter.requestAddressEncoding(request()), response);
});
test('React exposes the generic request and defaults capability to false', async () => {
  const reactRequire = createRequire(
    new URL('../packages/aleo-wallet-adapter/react/dist/index.js', import.meta.url),
  );
  const React = reactRequire('react');
  const { renderToStaticMarkup } = reactRequire('react-dom/server');
  const { AleoWalletProvider, useWallet } = reactRequire('./index.js');
  let context;
  function Probe() {
    context = useWallet();
    return null;
  }
  const oldStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null };
  try {
    renderToStaticMarkup(
      React.createElement(
        AleoWalletProvider,
        { wallets: [], onError() {} },
        React.createElement(Probe),
      ),
    );
    assert.equal(context.supportsAddressEncoding, false);
    assert.equal(typeof context.requestAddressEncoding, 'function');
    await assert.rejects(context.requestAddressEncoding(request()), WalletNotConnectedError);
  } finally {
    globalThis.localStorage = oldStorage;
  }
});
