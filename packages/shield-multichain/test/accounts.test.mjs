import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createShieldMultichainClient,
  createRelayMultichainProvider,
  getInjectedShieldMultichainProvider,
  isShieldMultichainError,
  parseMultichainAccount,
  SHIELD_MULTICHAIN_VERSION,
  ShieldMultichainError,
} from '../dist/index.mjs';

const evm = { family: 'evm', address: `0x${'12'.repeat(20)}` };
const solana = { family: 'solana', address: '11111111111111111111111111111111' };
const evmSig = `0x${'ab'.repeat(65)}`;
const evmTxHash = `0x${'11'.repeat(32)}`;
const evmRawTx = `0x02f8${'cc'.repeat(40)}`;
const solSigBytes = new Uint8Array(64).fill(7);
const solSignedTxBytes = new Uint8Array([1, 2, 3, 4, 5]);
const solTxSig = '1'.repeat(64);

const deferred = () => {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
};

function fixture() {
  const listeners = new Map();
  const calls = [];
  const provider = {
    version: SHIELD_MULTICHAIN_VERSION,
    evm: {
      async getCapabilities() {
        calls.push({ family: 'evm', method: 'getCapabilities', args: [], receiver: this });
        return {
          chainIds: [5042],
          authorizationChainIds: [5042],
          methods: [
            'getAccounts',
            'requestAccount',
            'signMessage',
            'signTypedData',
            'signAuthorization',
            'sendTransaction',
          ],
        };
      },
      async getAccounts() {
        calls.push({ family: 'evm', method: 'getAccounts', args: [], receiver: this });
        return [evm];
      },
      async requestAccount(...args) {
        calls.push({ family: 'evm', method: 'requestAccount', args, receiver: this });
        return evm;
      },
      async signMessage(...args) {
        calls.push({ family: 'evm', method: 'signMessage', args, receiver: this });
        return evmSig;
      },
      async signTypedData(...args) {
        calls.push({ family: 'evm', method: 'signTypedData', args, receiver: this });
        return evmSig;
      },
      async signAuthorization(...args) {
        calls.push({ family: 'evm', method: 'signAuthorization', args, receiver: this });
        return evmSig;
      },
      async sendTransaction(...args) {
        calls.push({ family: 'evm', method: 'sendTransaction', args, receiver: this });
        return evmTxHash;
      },
      async signTransaction(...args) {
        calls.push({ family: 'evm', method: 'signTransaction', args, receiver: this });
        return evmRawTx;
      },
    },
    solana: {
      async getCapabilities() {
        calls.push({ family: 'solana', method: 'getCapabilities', args: [], receiver: this });
        return {
          clusters: ['mainnet-beta'],
          methods: [
            'getAccounts',
            'requestAccount',
            'signMessage',
            'signTransaction',
            'signAndSendTransaction',
          ],
        };
      },
      async getAccounts() {
        calls.push({ family: 'solana', method: 'getAccounts', args: [], receiver: this });
        return [solana];
      },
      async requestAccount(...args) {
        calls.push({ family: 'solana', method: 'requestAccount', args, receiver: this });
        return solana;
      },
      async signMessage(...args) {
        calls.push({ family: 'solana', method: 'signMessage', args, receiver: this });
        return { signature: solSigBytes };
      },
      async signTransaction(...args) {
        calls.push({ family: 'solana', method: 'signTransaction', args, receiver: this });
        return { signedTransaction: solSignedTxBytes };
      },
      async signAndSendTransaction(...args) {
        calls.push({ family: 'solana', method: 'signAndSendTransaction', args, receiver: this });
        return { signature: solTxSig };
      },
    },
    on(event, listener) {
      const list = listeners.get(event) ?? new Set();
      list.add(listener);
      listeners.set(event, list);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  };
  return {
    provider,
    calls,
    emit: event => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

const isCode = code => error => error instanceof ShieldMultichainError && error.code === code;

test('client construction discloses nothing; family methods call only their own namespace', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await client.evm.requestAccount({ ignoredPath: 'arbitrary' }), evm);
  assert.deepEqual(await client.evm.requestAccount({ intent: 'new' }), evm);
  assert.deepEqual(await client.solana.requestAccount(), solana);
  assert.deepEqual(
    f.calls.map(call => call.family),
    ['evm', 'evm', 'solana'],
  );
  assert.deepEqual(f.calls[0].args, []);
  assert.deepEqual(f.calls[1].args, [{ intent: 'new' }]);
  assert.equal(f.calls[0].receiver, f.provider.evm);
  assert.equal(f.calls[2].receiver, f.provider.solana);
  assert.equal(f.listenerCount(), 0);
});

test('SSR/missing namespace reports unsupported without calling an Aleo method', async t => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  delete globalThis.window;
  assert.equal(getInjectedShieldMultichainProvider(), undefined);
  await assert.rejects(createShieldMultichainClient().evm.requestAccount(), isCode('UNSUPPORTED'));
  globalThis.window = {
    shield: {
      requestAccount: () => assert.fail('legacy top-level method was called'),
      connect: () => assert.fail('Aleo connect was called'),
    },
  };
  await assert.rejects(createShieldMultichainClient().evm.requestAccount(), isCode('UNSUPPORTED'));
  const f = fixture();
  globalThis.window.shield.multichain = f.provider;
  assert.deepEqual(await createShieldMultichainClient().evm.requestAccount(), evm);
});

test('an absent family, unsupported version or missing lifecycle events fails closed', async () => {
  for (const change of [
    { evm: undefined },
    { version: '2.0.0' },
    { on: undefined },
    { off: undefined },
  ]) {
    const f = fixture();
    Object.assign(f.provider, change);
    await assert.rejects(
      createShieldMultichainClient(() => f.provider).evm.requestAccount(),
      isCode('UNSUPPORTED'),
    );
    assert.equal(f.calls.length, 0);
  }
});

test('validates response family and projects away unrelated fields', () => {
  assert.deepEqual(parseMultichainAccount({ ...evm, privateKey: 'do-not-return' }, 'evm'), evm);
  assert.deepEqual(parseMultichainAccount(solana, 'solana'), solana);
  for (const value of [null, {}, solana, { ...evm, address: '0x123' }, { ...evm, address: 1 }]) {
    assert.throws(() => parseMultichainAccount(value, 'evm'), isCode('INVALID_RESPONSE'));
  }
  // A huge Base58 string is rejected by length, before any decoding.
  const started = performance.now();
  assert.throws(
    () => parseMultichainAccount({ family: 'solana', address: 'z'.repeat(100_000) }, 'solana'),
    isCode('INVALID_RESPONSE'),
  );
  assert.ok(performance.now() - started < 50);
  for (const address of ['0'.repeat(32), '1'.repeat(33), 'z'.repeat(44), '1'.repeat(31)]) {
    assert.throws(
      () => parseMultichainAccount({ family: 'solana', address }, 'solana'),
      isCode('INVALID_RESPONSE'),
    );
  }
});

test('rejections normalize known wallet error codes, preserve unknown errors, and remove temporary listeners', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);

  // Unknown error passes through unchanged.
  const unknownError = new Error('Unexpected node glitch');
  f.provider.evm.requestAccount = async () => {
    throw unknownError;
  };
  await assert.rejects(client.evm.requestAccount(), error => error === unknownError);
  assert.equal(f.listenerCount(), 0);

  // EIP-1193 numeric code normalizes to ShieldMultichainError with cause.
  const eip1193 = Object.assign(new Error('Declined'), { code: 4001 });
  f.provider.evm.requestAccount = async () => {
    throw eip1193;
  };
  await assert.rejects(
    client.evm.requestAccount(),
    error =>
      isShieldMultichainError(error, 'USER_REJECTED') &&
      error.message === 'Declined' &&
      error.cause === eip1193,
  );
  assert.equal(f.listenerCount(), 0);

  // Stable Shield string codes normalize directly.
  for (const code of [
    'USER_REJECTED',
    'UNAUTHORIZED',
    'UNSUPPORTED_CHAIN',
    'INVALID_REQUEST',
    'BUSY',
    'TRANSACTION_FAILED',
    'TRANSACTION_UNKNOWN',
  ]) {
    const walletRefusal = Object.assign(new Error(`Refused: ${code}`), { code });
    f.provider.evm.requestAccount = async () => {
      throw walletRefusal;
    };
    await assert.rejects(
      client.evm.requestAccount(),
      error =>
        isShieldMultichainError(error, code) &&
        error.message === `Refused: ${code}` &&
        error.cause === walletRefusal,
    );
  }
  // An unknown broadcast outcome keeps the transaction hash to look up.
  const hash = `0x${'ab'.repeat(32)}`;
  const unknownOutcome = Object.assign(new Error('Outcome unknown'), {
    code: 'TRANSACTION_UNKNOWN',
    hash,
  });
  f.provider.evm.requestAccount = async () => {
    throw unknownOutcome;
  };
  await assert.rejects(
    client.evm.requestAccount(),
    error => isShieldMultichainError(error, 'TRANSACTION_UNKNOWN') && error.hash === hash,
  );
  // A malformed hash is dropped rather than passed on.
  f.provider.evm.requestAccount = async () => {
    throw Object.assign(new Error('Outcome unknown'), {
      code: 'TRANSACTION_UNKNOWN',
      hash: 'not-a-hash',
    });
  };
  await assert.rejects(
    client.evm.requestAccount(),
    error => isShieldMultichainError(error, 'TRANSACTION_UNKNOWN') && error.hash === undefined,
  );
  assert.equal(isShieldMultichainError(unknownError), false);
  assert.equal(f.listenerCount(), 0);
});

for (const event of ['accountsChanged', 'disconnect']) {
  test(`${event} cancels pending calls before the wallet answers`, async () => {
    const f = fixture();
    const response = deferred();
    f.provider.evm.requestAccount = () => response.promise;
    const pending = assert.rejects(
      createShieldMultichainClient(() => f.provider).evm.requestAccount(),
      isCode('SESSION_CHANGED'),
    );
    f.emit(event);
    await pending;
    assert.equal(f.listenerCount(), 0);
    response.resolve(evm);
  });
}

test('a provider or family replacement while approval is open invalidates the call', async () => {
  const f = fixture();
  const response = deferred();
  f.provider.evm.requestAccount = () => response.promise;
  let current = f.provider;
  const pending = assert.rejects(
    createShieldMultichainClient(() => current).evm.requestAccount(),
    isCode('SESSION_CHANGED'),
  );
  current = fixture().provider;
  response.resolve(evm);
  await pending;
  assert.equal(f.listenerCount(), 0);

  const f2 = fixture();
  const response2 = deferred();
  f2.provider.evm.requestAccount = () => response2.promise;
  const pending2 = assert.rejects(
    createShieldMultichainClient(() => f2.provider).evm.requestAccount(),
    isCode('SESSION_CHANGED'),
  );
  f2.provider.evm = fixture().provider.evm;
  response2.resolve(evm);
  await pending2;
});

test('EVM capabilities, signing, signAuthorization, sendTransaction and signTransaction validate responses and report UNSUPPORTED', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  const authRequest = {
    from: evm.address,
    chainId: 5042,
    contractAddress: `0x${'77'.repeat(20)}`,
    nonce: 0,
  };
  assert.deepEqual(await client.evm.getCapabilities(), {
    chainIds: [5042],
    authorizationChainIds: [5042],
    methods: [
      'getAccounts',
      'requestAccount',
      'signMessage',
      'signTypedData',
      'signAuthorization',
      'sendTransaction',
    ],
  });
  assert.deepEqual(await client.evm.getAccounts(), [evm]);
  assert.equal(await client.evm.signMessage({ from: evm.address, message: 'hello' }), evmSig);
  assert.equal(
    await client.evm.signTypedData({
      from: evm.address,
      typedData: { domain: {}, types: {}, primaryType: 'Test', message: {} },
    }),
    evmSig,
  );
  assert.equal(await client.evm.signAuthorization(authRequest), evmSig);
  assert.equal(
    await client.evm.sendTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    evmTxHash,
  );
  assert.equal(
    await client.evm.signTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    evmRawTx,
  );

  // Fallback capability inference when getCapabilities is absent
  delete f.provider.evm.getCapabilities;
  delete f.provider.evm.signTransaction;
  delete f.provider.evm.signAuthorization;
  assert.deepEqual(await client.evm.getCapabilities(), {
    chainIds: [],
    authorizationChainIds: [],
    methods: ['getAccounts', 'requestAccount', 'signMessage', 'signTypedData', 'sendTransaction'],
  });
  await assert.rejects(
    client.evm.signTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    isCode('UNSUPPORTED'),
  );
  await assert.rejects(client.evm.signAuthorization(authRequest), isCode('UNSUPPORTED'));

  // Invalid responses
  f.provider.evm.sendTransaction = async () => evmSig;
  f.provider.evm.signTypedData = async () => evmTxHash;
  f.provider.evm.signAuthorization = async () => evmTxHash;
  f.provider.evm.signTransaction = async () => '0x123';
  await assert.rejects(
    client.evm.sendTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    isCode('INVALID_RESPONSE'),
  );
  await assert.rejects(
    client.evm.signTypedData({
      from: evm.address,
      typedData: { domain: {}, types: {}, primaryType: 'Test', message: {} },
    }),
    isCode('INVALID_RESPONSE'),
  );
  await assert.rejects(client.evm.signAuthorization(authRequest), isCode('INVALID_RESPONSE'));
  await assert.rejects(
    client.evm.signTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    isCode('INVALID_RESPONSE'),
  );
});

test('Solana capabilities, signing and submission validate responses and report UNSUPPORTED', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  assert.deepEqual(await client.solana.getCapabilities(), {
    clusters: ['mainnet-beta'],
    methods: [
      'getAccounts',
      'requestAccount',
      'signMessage',
      'signTransaction',
      'signAndSendTransaction',
    ],
  });
  assert.deepEqual(await client.solana.getAccounts(), [solana]);
  const msg = await client.solana.signMessage({
    from: solana.address,
    message: new Uint8Array([1, 2, 3]),
  });
  assert.deepEqual(msg.signature, solSigBytes);
  const signed = await client.solana.signTransaction({
    from: solana.address,
    transaction: solSignedTxBytes,
    cluster: 'mainnet-beta',
  });
  assert.deepEqual(signed.signedTransaction, solSignedTxBytes);
  assert.deepEqual(
    await client.solana.signAndSendTransaction({
      from: solana.address,
      transaction: solSignedTxBytes,
    }),
    { signature: solTxSig },
  );

  delete f.provider.solana.signTransaction;
  await assert.rejects(
    client.solana.signTransaction({ from: solana.address, transaction: solSignedTxBytes }),
    isCode('UNSUPPORTED'),
  );
});

test('relay transport maps all EVM and Solana methods and lifecycle events', async () => {
  const f = fixture();
  const calls = [];
  const transport = {
    request: async (method, params) => {
      calls.push({ method, params });
      switch (method) {
        case 'multichain.evm.getCapabilities':
          return {
            chainIds: [5042],
            authorizationChainIds: [5042],
            methods: ['requestAccount', 'signAuthorization', 'sendTransaction'],
          };
        case 'multichain.evm.getAccounts':
          return [evm];
        case 'multichain.evm.requestAccount':
          return evm;
        case 'multichain.evm.signMessage':
        case 'multichain.evm.signTypedData':
        case 'multichain.evm.signAuthorization':
          return evmSig;
        case 'multichain.evm.sendTransaction':
          return evmTxHash;
        case 'multichain.evm.signTransaction':
          return evmRawTx;
        case 'multichain.solana.getCapabilities':
          return { clusters: ['mainnet-beta'], methods: ['requestAccount', 'signMessage'] };
        case 'multichain.solana.getAccounts':
          return [solana];
        case 'multichain.solana.requestAccount':
          return solana;
        case 'multichain.solana.signMessage':
          return { signature: Buffer.from(solSigBytes).toString('base64') };
        case 'multichain.solana.signTransaction':
          return { signedTransaction: Buffer.from(solSignedTxBytes).toString('base64') };
        case 'multichain.solana.signAndSendTransaction':
          return { signature: solTxSig };
        default:
          throw new Error(`Unexpected method: ${method}`);
      }
    },
    on: (event, fn) => f.provider.on(event, fn),
    off: (event, fn) => f.provider.off(event, fn),
  };
  const provider = createRelayMultichainProvider(transport);
  const client = createShieldMultichainClient(() => provider);

  assert.deepEqual(await client.evm.getCapabilities(), {
    chainIds: [5042],
    authorizationChainIds: [5042],
    methods: ['requestAccount', 'signAuthorization', 'sendTransaction'],
  });
  assert.deepEqual(await client.evm.getAccounts(), [evm]);
  assert.deepEqual(await client.evm.requestAccount({ intent: 'new' }), evm);
  assert.equal(await client.evm.signMessage({ from: evm.address, message: 'hi' }), evmSig);
  assert.equal(
    await client.evm.signAuthorization({
      from: evm.address,
      chainId: 5042,
      contractAddress: `0x${'77'.repeat(20)}`,
      nonce: 0,
    }),
    evmSig,
  );
  assert.equal(
    await client.evm.sendTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    evmTxHash,
  );
  assert.equal(
    await client.evm.signTransaction({ from: evm.address, chainId: 5042, to: evm.address }),
    evmRawTx,
  );
  assert.deepEqual(await client.solana.requestAccount(), solana);
  const solMsg = await client.solana.signMessage({
    from: solana.address,
    message: new Uint8Array([9, 8]),
  });
  assert.deepEqual(solMsg.signature, solSigBytes);
  const solSigned = await client.solana.signTransaction({
    from: solana.address,
    transaction: solSignedTxBytes,
    cluster: 'mainnet-beta',
  });
  assert.deepEqual(solSigned.signedTransaction, solSignedTxBytes);
  assert.deepEqual(
    await client.solana.signAndSendTransaction({
      from: solana.address,
      transaction: solSignedTxBytes,
    }),
    { signature: solTxSig },
  );
  assert.deepEqual(
    calls.map(c => c.method),
    [
      'multichain.evm.getCapabilities',
      'multichain.evm.getAccounts',
      'multichain.evm.requestAccount',
      'multichain.evm.signMessage',
      'multichain.evm.signAuthorization',
      'multichain.evm.sendTransaction',
      'multichain.evm.signTransaction',
      'multichain.solana.requestAccount',
      'multichain.solana.signMessage',
      'multichain.solana.signTransaction',
      'multichain.solana.signAndSendTransaction',
    ],
  );
  assert.deepEqual(calls[2].params, [{ intent: 'new' }]);
  assert.equal(calls[8].params[0].message, Buffer.from([9, 8]).toString('base64'));

  const response = deferred();
  transport.request = () => response.promise;
  const pending = assert.rejects(client.evm.requestAccount(), isCode('SESSION_CHANGED'));
  f.emit('multichain.accountsChanged');
  await pending;
  response.resolve(evm);
  assert.equal(f.listenerCount(), 0);
});

test('relay unsupported errors propagate without an Aleo fallback', async () => {
  const error = Object.assign(new Error('Unsupported method'), { code: 4200 });
  const provider = createRelayMultichainProvider({
    request: async () => {
      throw error;
    },
    on() {},
    off() {},
  });
  await assert.rejects(
    createShieldMultichainClient(() => provider).solana.requestAccount(),
    thrown => isShieldMultichainError(thrown, 'UNSUPPORTED') && thrown.cause === error,
  );
});

test('a newer minor version is accepted; a different major or malformed version is not', async () => {
  for (const version of ['1.1.0', '1.0.7']) {
    const f = fixture();
    f.provider.version = version;
    assert.deepEqual(
      await createShieldMultichainClient(() => f.provider).evm.requestAccount(),
      evm,
    );
  }
  for (const version of ['0.9.0', '2.0.0', '1', '1.0', 'v1.0.0', '10.0.0', 1]) {
    const f = fixture();
    f.provider.version = version;
    await assert.rejects(
      createShieldMultichainClient(() => f.provider).evm.requestAccount(),
      isCode('UNSUPPORTED'),
    );
  }
});

test('EVM transaction requests reach the wallet with only the known fields', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  const request = {
    from: evm.address,
    chainId: 5042,
    to: evm.address,
    data: '0x',
    value: '0x1',
    type: 'eip1559',
    gasLimit: '0x5208',
    maxFeePerGas: undefined,
  };
  await client.evm.sendTransaction(request);
  await client.evm.signTransaction(request);
  const expected = { from: evm.address, chainId: 5042, to: evm.address, data: '0x', value: '0x1' };
  const sent = f.calls.filter(call => call.method.endsWith('Transaction'));
  assert.equal(sent.length, 2);
  for (const call of sent) assert.deepEqual(call.args, [expected]);
  assert.equal(request.type, 'eip1559');
});

test('EVM signMessage, signTypedData, and signAuthorization forward only known fields', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  const messageRequest = { from: evm.address, message: 'hello', extra: 'drop-me' };
  const typedData = { domain: {}, types: {}, primaryType: 'Test', message: {} };
  const typedDataRequest = { from: evm.address, typedData, extra: 'drop-me' };
  const authRequest = {
    from: evm.address,
    chainId: 5042,
    contractAddress: `0x${'77'.repeat(20)}`,
    nonce: 2,
    extra: 'drop-me',
  };

  await client.evm.signMessage(messageRequest);
  await client.evm.signTypedData(typedDataRequest);
  await client.evm.signAuthorization(authRequest);

  assert.deepEqual(f.calls[0].args, [{ from: evm.address, message: 'hello' }]);
  assert.deepEqual(f.calls[1].args, [{ from: evm.address, typedData }]);
  assert.deepEqual(f.calls[2].args, [
    {
      from: evm.address,
      chainId: 5042,
      contractAddress: `0x${'77'.repeat(20)}`,
      nonce: 2,
    },
  ]);
  assert.equal(messageRequest.extra, 'drop-me');
  assert.equal(typedDataRequest.extra, 'drop-me');
  assert.equal(authRequest.extra, 'drop-me');
});

test('capabilities default missing authorizationChainIds, ignore unknown future methods, and reject invalid values', async () => {
  const f = fixture();
  const client = createShieldMultichainClient(() => f.provider);
  // Older 1.x wallet build omitting authorizationChainIds
  f.provider.evm.getCapabilities = async () => ({
    chainIds: [5042, 4663],
    methods: ['getAccounts', 'signMessage', 'futureEvmMethod'],
  });
  assert.deepEqual(await client.evm.getCapabilities(), {
    chainIds: [5042, 4663],
    authorizationChainIds: [],
    methods: ['getAccounts', 'signMessage'],
  });

  // Newer wallet build with authorizationChainIds + signAuthorization + unknown future method
  f.provider.evm.getCapabilities = async () => ({
    chainIds: [5042, 4663],
    authorizationChainIds: [5042, 4663],
    methods: ['getAccounts', 'signMessage', 'signAuthorization', 'futureEvmMethod'],
  });
  assert.deepEqual(await client.evm.getCapabilities(), {
    chainIds: [5042, 4663],
    authorizationChainIds: [5042, 4663],
    methods: ['getAccounts', 'signMessage', 'signAuthorization'],
  });

  f.provider.solana.getCapabilities = async () => ({
    clusters: ['mainnet-beta', 'localnet'],
    methods: ['requestAccount', 'futureMethod'],
  });
  assert.deepEqual(await client.solana.getCapabilities(), {
    clusters: ['mainnet-beta'],
    methods: ['requestAccount'],
  });

  for (const invalid of [
    { chainIds: [5042], methods: [123] },
    { chainIds: [5042], authorizationChainIds: 'not-an-array', methods: [] },
    { chainIds: [5042], authorizationChainIds: [0], methods: [] },
    { chainIds: [5042], authorizationChainIds: [-1], methods: [] },
    { chainIds: [5042], authorizationChainIds: [1.5], methods: [] },
  ]) {
    f.provider.evm.getCapabilities = async () => invalid;
    await assert.rejects(client.evm.getCapabilities(), isCode('INVALID_RESPONSE'));
  }

  f.provider.solana.getCapabilities = async () => ({ clusters: [null], methods: [] });
  await assert.rejects(client.solana.getCapabilities(), isCode('INVALID_RESPONSE'));
});

test('a wallet rejection after SESSION_CHANGED does not trigger unhandledRejection', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const f = fixture();
  let rejectCall;
  f.provider.evm.requestAccount = () =>
    new Promise((_resolve, reject) => {
      rejectCall = reject;
    });
  const pending = assert.rejects(
    createShieldMultichainClient(() => f.provider).evm.requestAccount(),
    isCode('SESSION_CHANGED'),
  );
  f.emit('disconnect');
  await pending;
  rejectCall(new Error('Closed after disconnect'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});
