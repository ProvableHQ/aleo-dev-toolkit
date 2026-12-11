import {
  normalizeWalletError,
  parseEvmCapabilities,
  parseEvmSignature,
  parseEvmSignedTransaction,
  parseEvmTransactionHash,
  parseMultichainAccount,
  parseMultichainAccounts,
  parseSolanaCapabilities,
  parseSolanaSignedMessage,
  parseSolanaSignedTransaction,
  parseSolanaTransactionSignature,
  ShieldMultichainError,
} from './accounts';
import {
  EVM_METHODS,
  SHIELD_MULTICHAIN_VERSION,
  SOLANA_METHODS,
  type AccountFamily,
  type EvmCapabilities,
  type EvmMethod,
  type EvmMultichainProvider,
  type EvmSignAuthorizationRequest,
  type EvmSignMessageRequest,
  type EvmSignTypedDataRequest,
  type EvmTransactionRequest,
  type MultichainEvent,
  type MultichainProviderSource,
  type RequestAccountOptions,
  type ShieldMultichainClient,
  type ShieldMultichainProvider,
  type SolanaCapabilities,
  type SolanaMethod,
  type SolanaMultichainProvider,
} from './types';

/** No global Window augmentation: coexist with existing window.shield typings. */
export function getInjectedShieldMultichainProvider(): ShieldMultichainProvider | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { shield?: { multichain?: ShieldMultichainProvider } }).shield
    ?.multichain;
}

function sanitizeAccountOptions(
  options?: RequestAccountOptions,
): RequestAccountOptions | undefined {
  if (!options || typeof options !== 'object') return undefined;
  if (options.intent === 'current' || options.intent === 'new') {
    return { intent: options.intent };
  }
  return undefined;
}

/**
 * Same major version: the wallet may add methods in a minor release without
 * breaking clients that were published earlier.
 */
function isCompatibleVersion(version: unknown): boolean {
  const major = SHIELD_MULTICHAIN_VERSION.split('.')[0];
  return typeof version === 'string' && new RegExp(`^${major}\\.\\d+\\.\\d+$`).test(version);
}

/**
 * Copy only the fields the wallet accepts. The wallet rejects unknown fields,
 * so a request built by another library (with `type`, `gasLimit`, ...) would
 * otherwise fail with a generic error.
 */
function sanitizeTransactionRequest(request: EvmTransactionRequest): EvmTransactionRequest {
  const { from, chainId, to, data, value, nonce, gas, maxFeePerGas, maxPriorityFeePerGas } =
    request;
  const copy: EvmTransactionRequest = { from, chainId, to };
  if (data !== undefined) copy.data = data;
  if (value !== undefined) copy.value = value;
  if (nonce !== undefined) copy.nonce = nonce;
  if (gas !== undefined) copy.gas = gas;
  if (maxFeePerGas !== undefined) copy.maxFeePerGas = maxFeePerGas;
  if (maxPriorityFeePerGas !== undefined) copy.maxPriorityFeePerGas = maxPriorityFeePerGas;
  return copy;
}

function sanitizeSignMessageRequest(request: EvmSignMessageRequest): EvmSignMessageRequest {
  return { from: request.from, message: request.message };
}

function sanitizeSignTypedDataRequest(request: EvmSignTypedDataRequest): EvmSignTypedDataRequest {
  return { from: request.from, typedData: request.typedData };
}

function sanitizeSignAuthorizationRequest(
  request: EvmSignAuthorizationRequest,
): EvmSignAuthorizationRequest {
  return {
    from: request.from,
    chainId: request.chainId,
    contractAddress: request.contractAddress,
    nonce: request.nonce,
  };
}

function inferEvmCapabilities(namespace: EvmMultichainProvider): EvmCapabilities {
  const methods: EvmMethod[] = [];
  for (const method of EVM_METHODS) {
    if (typeof namespace[method] === 'function') methods.push(method);
  }
  return { chainIds: [], authorizationChainIds: [], methods };
}

function inferSolanaCapabilities(namespace: SolanaMultichainProvider): SolanaCapabilities {
  const methods: SolanaMethod[] = [];
  for (const method of SOLANA_METHODS) {
    if (typeof namespace[method] === 'function') methods.push(method);
  }
  return { clusters: [], methods };
}

/** A small client for the separate namespace; it imports no Aleo packages. */
export function createShieldMultichainClient(
  source: MultichainProviderSource = getInjectedShieldMultichainProvider,
): ShieldMultichainClient {
  const run = async <Family extends AccountFamily, Result>(
    family: Family,
    call: (
      namespace: Family extends 'evm' ? EvmMultichainProvider : SolanaMultichainProvider,
    ) => Promise<Result>,
  ): Promise<Result> => {
    const provider = source();
    const namespace = provider?.[family];
    if (
      !isCompatibleVersion(provider?.version) ||
      !namespace ||
      typeof provider.on !== 'function' ||
      typeof provider.off !== 'function'
    ) {
      throw new ShieldMultichainError('UNSUPPORTED', `Shield multichain ${family} is unavailable.`);
    }
    let stale = false;
    let invalidate: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      invalidate = () => {
        stale = true;
        reject(
          new ShieldMultichainError(
            'SESSION_CHANGED',
            'The multichain session changed. Try the request again.',
          ),
        );
      };
    });
    const events: MultichainEvent[] = ['accountsChanged', 'disconnect'];
    for (const event of events) provider.on(event, invalidate);
    try {
      const pending = call(
        namespace as Family extends 'evm' ? EvmMultichainProvider : SolanaMultichainProvider,
      );
      // If `cancelled` wins the race, a later wallet rejection must not surface as unhandled.
      pending.catch(() => {});
      const result = await Promise.race([pending, cancelled]);
      if (stale || source() !== provider || provider[family] !== namespace) {
        throw new ShieldMultichainError(
          'SESSION_CHANGED',
          'The multichain provider changed. Try the request again.',
        );
      }
      return result;
    } catch (error) {
      throw normalizeWalletError(error);
    } finally {
      for (const event of events) provider.off(event, invalidate);
    }
  };

  return {
    evm: {
      getCapabilities: () =>
        run('evm', async namespace =>
          typeof namespace.getCapabilities === 'function'
            ? parseEvmCapabilities(await namespace.getCapabilities())
            : inferEvmCapabilities(namespace),
        ),
      getAccounts: () =>
        run('evm', async namespace => {
          if (typeof namespace.getAccounts !== 'function') {
            throw new ShieldMultichainError('UNSUPPORTED', 'EVM account listing is unavailable.');
          }
          return parseMultichainAccounts(await namespace.getAccounts(), 'evm');
        }),
      requestAccount: options =>
        run('evm', async namespace => {
          if (typeof namespace.requestAccount !== 'function') {
            throw new ShieldMultichainError('UNSUPPORTED', 'EVM account discovery is unavailable.');
          }
          const clean = sanitizeAccountOptions(options);
          const response = clean
            ? await namespace.requestAccount(clean)
            : await namespace.requestAccount();
          return parseMultichainAccount(response, 'evm');
        }),
      signMessage: request =>
        run('evm', async namespace => {
          if (typeof namespace.signMessage !== 'function') {
            throw new ShieldMultichainError('UNSUPPORTED', 'EVM message signing is unavailable.');
          }
          return parseEvmSignature(
            await namespace.signMessage(sanitizeSignMessageRequest(request)),
          );
        }),
      signTypedData: request =>
        run('evm', async namespace => {
          if (typeof namespace.signTypedData !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'EVM typed-data signing is unavailable.',
            );
          }
          return parseEvmSignature(
            await namespace.signTypedData(sanitizeSignTypedDataRequest(request)),
          );
        }),
      signAuthorization: request =>
        run('evm', async namespace => {
          if (typeof namespace.signAuthorization !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'EVM authorization signing is unavailable.',
            );
          }
          return parseEvmSignature(
            await namespace.signAuthorization(sanitizeSignAuthorizationRequest(request)),
          );
        }),
      sendTransaction: request =>
        run('evm', async namespace => {
          if (typeof namespace.sendTransaction !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'EVM transaction submission is unavailable.',
            );
          }
          return parseEvmTransactionHash(
            await namespace.sendTransaction(sanitizeTransactionRequest(request)),
          );
        }),
      signTransaction: request =>
        run('evm', async namespace => {
          if (typeof namespace.signTransaction !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'EVM transaction signing is unavailable.',
            );
          }
          return parseEvmSignedTransaction(
            await namespace.signTransaction(sanitizeTransactionRequest(request)),
          );
        }),
    },
    solana: {
      getCapabilities: () =>
        run('solana', async namespace =>
          typeof namespace.getCapabilities === 'function'
            ? parseSolanaCapabilities(await namespace.getCapabilities())
            : inferSolanaCapabilities(namespace),
        ),
      getAccounts: () =>
        run('solana', async namespace => {
          if (typeof namespace.getAccounts !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'Solana account listing is unavailable.',
            );
          }
          return parseMultichainAccounts(await namespace.getAccounts(), 'solana');
        }),
      requestAccount: options =>
        run('solana', async namespace => {
          if (typeof namespace.requestAccount !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'Solana account discovery is unavailable.',
            );
          }
          const clean = sanitizeAccountOptions(options);
          const response = clean
            ? await namespace.requestAccount(clean)
            : await namespace.requestAccount();
          return parseMultichainAccount(response, 'solana');
        }),
      signMessage: request =>
        run('solana', async namespace => {
          if (typeof namespace.signMessage !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'Solana message signing is unavailable.',
            );
          }
          return parseSolanaSignedMessage(await namespace.signMessage(request));
        }),
      signTransaction: request =>
        run('solana', async namespace => {
          if (typeof namespace.signTransaction !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'Solana transaction signing is unavailable.',
            );
          }
          return parseSolanaSignedTransaction(await namespace.signTransaction(request));
        }),
      signAndSendTransaction: request =>
        run('solana', async namespace => {
          if (typeof namespace.signAndSendTransaction !== 'function') {
            throw new ShieldMultichainError(
              'UNSUPPORTED',
              'Solana transaction submission is unavailable.',
            );
          }
          return parseSolanaTransactionSignature(await namespace.signAndSendTransaction(request));
        }),
    },
  };
}
