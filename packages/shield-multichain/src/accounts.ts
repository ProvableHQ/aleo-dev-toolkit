import {
  EVM_METHODS,
  SOLANA_CLUSTERS,
  SOLANA_METHODS,
  type AccountFamily,
  type EvmCapabilities,
  type EvmMethod,
  type Hex,
  type MultichainAccount,
  type SolanaCapabilities,
  type SolanaCluster,
  type SolanaMethod,
  type SolanaSignedMessage,
  type SolanaSignedTransaction,
  type SolanaTransactionSignature,
} from './types';

export const SHIELD_MULTICHAIN_ERROR_CODES = [
  'UNSUPPORTED',
  'INVALID_RESPONSE',
  'SESSION_CHANGED',
  'USER_REJECTED',
  'UNAUTHORIZED',
  'UNSUPPORTED_CHAIN',
  'INVALID_REQUEST',
  'BUSY',
  'TRANSACTION_FAILED',
  'TRANSACTION_UNKNOWN',
] as const;

export type ShieldMultichainErrorCode = (typeof SHIELD_MULTICHAIN_ERROR_CODES)[number];

const MULTICHAIN_ERROR_CODE_SET = new Set<string>(SHIELD_MULTICHAIN_ERROR_CODES);

const EIP1193_CODE_MAP: Readonly<Record<number, ShieldMultichainErrorCode>> = {
  4001: 'USER_REJECTED',
  4100: 'UNAUTHORIZED',
  4200: 'UNSUPPORTED',
  4900: 'SESSION_CHANGED',
  4901: 'UNSUPPORTED_CHAIN',
  4902: 'UNSUPPORTED_CHAIN',
};

export class ShieldMultichainError extends Error {
  name = 'ShieldMultichainError';
  public readonly cause?: unknown;
  /**
   * The signed transaction's hash. Set with `TRANSACTION_UNKNOWN`: the
   * transaction may have reached the network, so look it up before a retry.
   */
  public readonly hash?: `0x${string}`;

  constructor(
    public readonly code: ShieldMultichainErrorCode,
    message: string,
    options?: { cause?: unknown; hash?: `0x${string}` },
  ) {
    super(message);
    if (options && 'cause' in options) {
      this.cause = options.cause;
    }
    if (options?.hash !== undefined) {
      this.hash = options.hash;
    }
  }
}

const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/;

export function isShieldMultichainError(
  error: unknown,
  code?: ShieldMultichainErrorCode,
): error is ShieldMultichainError {
  return error instanceof ShieldMultichainError && (code === undefined || error.code === code);
}

/**
 * Normalize a wallet refusal carrying a Shield multichain error code (or
 * standard EIP-1193 numeric code) into a `ShieldMultichainError`, preserving
 * the original error as `cause`. Unknown errors pass through unchanged.
 */
export function normalizeWalletError(error: unknown): unknown {
  if (error instanceof ShieldMultichainError) return error;
  if (!error || typeof error !== 'object') return error;
  const rawCode = (error as { code?: unknown }).code;
  let code: ShieldMultichainErrorCode | undefined;
  if (typeof rawCode === 'string' && MULTICHAIN_ERROR_CODE_SET.has(rawCode)) {
    code = rawCode as ShieldMultichainErrorCode;
  } else if (
    typeof rawCode === 'number' &&
    Object.prototype.hasOwnProperty.call(EIP1193_CODE_MAP, rawCode)
  ) {
    code = EIP1193_CODE_MAP[rawCode];
  }
  if (!code) return error;
  const message =
    error instanceof Error && error.message
      ? error.message
      : typeof (error as { message?: unknown }).message === 'string' &&
          (error as { message: string }).message
        ? (error as { message: string }).message
        : `Shield multichain request failed (${code}).`;
  const rawHash = (error as { hash?: unknown }).hash;
  const hash =
    typeof rawHash === 'string' && TRANSACTION_HASH.test(rawHash)
      ? (rawHash as `0x${string}`)
      : undefined;
  return new ShieldMultichainError(code, message, {
    cause: error,
    ...(hash === undefined ? {} : { hash }),
  });
}

const EVM_METHOD_SET = new Set<string>(EVM_METHODS);
const SOLANA_CLUSTER_SET = new Set<string>(SOLANA_CLUSTERS);
const SOLANA_METHOD_SET = new Set<string>(SOLANA_METHODS);

/** Validate one chain family's response and return public fields only. */
export function parseMultichainAccount<Family extends AccountFamily>(
  value: unknown,
  family: Family,
): MultichainAccount<Family> {
  const account = value as Partial<MultichainAccount> | null;
  const address = account?.address;
  if (
    !account ||
    typeof account !== 'object' ||
    account.family !== family ||
    typeof address !== 'string' ||
    (family === 'evm' ? !/^0x[0-9a-fA-F]{40}$/.test(address) : !isBase58Length(address, 32))
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid public account.',
    );
  }
  return { family, address };
}

/** Validate an array of public accounts for one chain family. */
export function parseMultichainAccounts<Family extends AccountFamily>(
  value: unknown,
  family: Family,
): readonly MultichainAccount<Family>[] {
  if (!Array.isArray(value)) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid public account list.',
    );
  }
  return value.map(item => parseMultichainAccount(item, family));
}

function parseChainIdList(value: unknown, errorMessage: string): number[] {
  if (!Array.isArray(value)) {
    throw new ShieldMultichainError('INVALID_RESPONSE', errorMessage);
  }
  const chainIds: number[] = [];
  for (const id of value) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new ShieldMultichainError('INVALID_RESPONSE', errorMessage);
    }
    chainIds.push(id);
  }
  return chainIds;
}

export function parseEvmCapabilities(value: unknown): EvmCapabilities {
  const raw = value as Partial<EvmCapabilities> | null;
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Array.isArray(raw.chainIds) ||
    !Array.isArray(raw.methods)
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned invalid EVM capabilities.',
    );
  }
  const chainIds = parseChainIdList(raw.chainIds, 'Wallet returned an invalid EVM chain ID.');
  const authorizationChainIds =
    raw.authorizationChainIds === undefined
      ? []
      : parseChainIdList(
          raw.authorizationChainIds,
          'Wallet returned an invalid EVM authorization chain ID.',
        );
  const methods: EvmMethod[] = [];
  for (const method of raw.methods) {
    if (typeof method !== 'string') {
      throw new ShieldMultichainError('INVALID_RESPONSE', 'Wallet returned an invalid EVM method.');
    }
    // Ignore methods added by newer 1.x wallet releases so older clients keep working.
    if (EVM_METHOD_SET.has(method)) {
      methods.push(method as EvmMethod);
    }
  }
  return { chainIds, authorizationChainIds, methods };
}

export function parseSolanaCapabilities(value: unknown): SolanaCapabilities {
  const raw = value as Partial<SolanaCapabilities> | null;
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Array.isArray(raw.clusters) ||
    !Array.isArray(raw.methods)
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned invalid Solana capabilities.',
    );
  }
  const clusters: SolanaCluster[] = [];
  for (const cluster of raw.clusters) {
    if (typeof cluster !== 'string') {
      throw new ShieldMultichainError(
        'INVALID_RESPONSE',
        'Wallet returned an invalid Solana cluster.',
      );
    }
    if (SOLANA_CLUSTER_SET.has(cluster)) {
      clusters.push(cluster as SolanaCluster);
    }
  }
  const methods: SolanaMethod[] = [];
  for (const method of raw.methods) {
    if (typeof method !== 'string') {
      throw new ShieldMultichainError(
        'INVALID_RESPONSE',
        'Wallet returned an invalid Solana method.',
      );
    }
    if (SOLANA_METHOD_SET.has(method)) {
      methods.push(method as SolanaMethod);
    }
  }
  return { clusters, methods };
}

export function parseEvmSignature(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(value)) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid EVM signature.',
    );
  }
  return value as Hex;
}

export function parseEvmTransactionHash(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid EVM transaction hash.',
    );
  }
  return value as Hex;
}

export function parseEvmSignedTransaction(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid signed EVM transaction.',
    );
  }
  return value as Hex;
}

export function parseSolanaSignedMessage(value: unknown): SolanaSignedMessage {
  const raw = value as Partial<SolanaSignedMessage> | null;
  if (
    !raw ||
    typeof raw !== 'object' ||
    !(raw.signature instanceof Uint8Array) ||
    raw.signature.length !== 64
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid Solana message signature.',
    );
  }
  return { signature: new Uint8Array(raw.signature) };
}

export function parseSolanaSignedTransaction(value: unknown): SolanaSignedTransaction {
  const raw = value as Partial<SolanaSignedTransaction> | null;
  if (
    !raw ||
    typeof raw !== 'object' ||
    !(raw.signedTransaction instanceof Uint8Array) ||
    raw.signedTransaction.length === 0
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid signed Solana transaction.',
    );
  }
  return { signedTransaction: new Uint8Array(raw.signedTransaction) };
}

export function parseSolanaTransactionSignature(value: unknown): SolanaTransactionSignature {
  const raw = value as Partial<SolanaTransactionSignature> | null;
  if (
    !raw ||
    typeof raw !== 'object' ||
    typeof raw.signature !== 'string' ||
    !isBase58Length(raw.signature, 64)
  ) {
    throw new ShieldMultichainError(
      'INVALID_RESPONSE',
      'Wallet returned an invalid Solana transaction signature.',
    );
  }
  return { signature: raw.signature };
}

function isBase58Length(input: string, expectedBytes: number): boolean {
  // Bound the length before decoding: a huge string would grow the BigInt and
  // block the page before it could be rejected.
  if (
    input.length === 0 ||
    input.length > Math.ceil((expectedBytes * 8) / Math.log2(58)) ||
    !/^[1-9A-HJ-NP-Za-km-z]+$/.test(input)
  )
    return false;
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const character of input) value = value * 58n + BigInt(alphabet.indexOf(character));
  let bytes = 0;
  while (value > 0n) {
    bytes += 1;
    value >>= 8n;
  }
  return bytes + (input.match(/^1*/)?.[0].length ?? 0) === expectedBytes;
}
