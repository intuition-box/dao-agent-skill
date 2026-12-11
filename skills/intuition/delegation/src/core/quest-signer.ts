/**
 * The agent key as a signer of the member's Quest delegation account (a `MultiSigDeleGator`, threshold 1,
 * signers = the wallet, its browser keys and — once the member adds it in their profile — the agent key).
 *
 * What the skill does with that, and nothing else:
 *  - reads the signer state;
 *  - signs a relay (off-chain: one 65-byte ECDSA signature over the DelegationManager EIP-712 digest, which
 *    the account accepts through ERC-1271) and has it published;
 *  - signs a delegation of the member's own voice to a delegate the member named (off-chain, the same way),
 *    after `assertAllowedOwnDelegation`, and has it published;
 *  - revokes a relay, or one of the member's own delegations the member asked to replace or remove: a user
 *    operation of the account calling `disableDelegation(…)`, signed by the agent key and sent by the agent
 *    key through `EntryPoint.handleOps` (no bundler on Intuition).
 *
 * The account's callData goes through `assertAllowedAccountCall` before anything is signed: the only call
 * the skill ever signs for the account is `disableDelegation` — of a relay of someone else's voice, or of an
 * own delegation whose hash the caller listed. Never `addSigner`, `removeSigner`, `replaceSigner`,
 * `updateThreshold`, `reinitialize`, `execute`, an upgrade — a signer of a 1-of-N account could, which is
 * why the skill cannot.
 *
 * Ports of the Quest app: `user-operation.ts` (`buildUserOp`, `signUserOpWithWallet`, `buildHandleOpsCall`,
 * `userOpHash`, `userOpOutcome`), `revocation.ts` (`revokeDelegation`, `preflightRevocation`),
 * `manager-key.ts` (`signDelegationWithKey`), `publisher-client.ts` (`askPublisher`, `askUnpublish`),
 * `delegation-account.ts` (`multiSigDeleGatorAbi`, `readManagerState`).
 */
import {
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddressEqual,
  isHex,
  keccak256,
  parseAbi,
  recoverAddress,
  size,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { delegationManagerAbi, entryPointAbi } from "./abi.js";
import { errorMessage } from "./client.js";
import { delegationDigest, delegationHash, delegationTypedDataJson, type Delegation } from "./delegation.js";
import { explainRevert } from "./errors.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { ANY_DELEGATE, LINKED_TERMS_LENGTH, accountAccepts, decodeEnforcerTerms, delegationTerms, encodeLinkedTerms, encodeManagerPublication, type ManagerPublication, type QuestConfig, type SignedDelegation } from "./quest-voice.js";
import { QuestError } from "./quest.js";

const refuse = (code: string, message: string): never => {
  throw new QuestError(code, message);
};

// ───────────────────────────── signer state ─────────────────────────────

/** `MultiSigDeleGator` v1.3.0 views. */
export const multiSigAbi = parseAbi([
  "function isSigner(address _addr) view returns (bool)",
  "function getSigners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getNonce() view returns (uint256)",
  "function getPackedUserOperationTypedDataHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)",
]);

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export type SignerState = {
  /** The delegation account. */
  address: Address;
  deployed: boolean;
  /** The code at the address is a proxy to the framework's MultiSigDeleGator (it was not upgraded to something else). */
  genuine: boolean;
  /** Signatures a delegation needs; null when not deployed. The Quest app creates it at 1. */
  threshold: number | null;
  signers: Address[];
  walletIsSigner: boolean;
  agentIsSigner: boolean;
  /** The agent key must stay a plain wallet: the account refuses signers that have code. */
  agentHasCode: boolean;
};

/** Reads whether the delegation account exists, what it is, and whether the wallet and the agent key sign for it. */
export async function readSignerState(client: Pick<PublicClient, "getCode" | "getStorageAt" | "readContract">, { account, wallet, agent }: { account: Address; wallet: Address; agent: Address }): Promise<SignerState> {
  const [code, agentCode] = await Promise.all([client.getCode({ address: account }), client.getCode({ address: agent })]);
  const agentHasCode = !!agentCode && agentCode !== "0x";
  if (!code || code === "0x") return { address: account, deployed: false, genuine: false, threshold: null, signers: [], walletIsSigner: false, agentIsSigner: false, agentHasCode };
  const impl = await client.getStorageAt({ address: account, slot: IMPLEMENTATION_SLOT });
  const genuine = !!impl && impl.toLowerCase().endsWith(FRAMEWORK.multiSigDeleGatorImpl.slice(2).toLowerCase());
  if (!genuine) return { address: account, deployed: true, genuine: false, threshold: null, signers: [], walletIsSigner: false, agentIsSigner: false, agentHasCode };
  const read = { address: account, abi: multiSigAbi } as const;
  const [threshold, signers] = await Promise.all([client.readContract({ ...read, functionName: "getThreshold" }), client.readContract({ ...read, functionName: "getSigners" })]);
  const has = (a: Address) => signers.some((s) => isAddressEqual(s, a));
  return { address: account, deployed: true, genuine: true, threshold: Number(threshold), signers: signers.map((s) => getAddress(s)), walletIsSigner: has(wallet), agentIsSigner: has(agent), agentHasCode };
}

/** Why the agent key cannot sign for the account now, or null when it can. */
export function signerBlock(s: SignerState): { code: string; reason: string } | null {
  if (s.agentHasCode) return { code: "agent_key_has_code", reason: "the agent's wallet has code on this chain (it was upgraded or is a contract): a delegation account refuses such a signer. The agent key must stay a plain wallet — create a new agent wallet (provision-agent --name …) and set up again" };
  if (!s.deployed) return { code: "delegation_account_not_deployed", reason: "the member's delegation account does not exist yet: they first set up delegation in their Quest profile (it is created at their first delegation or vote there)" };
  if (!s.genuine) return { code: "delegation_account_not_genuine", reason: `the code at ${s.address} is not the framework's MultiSigDeleGator — stop and report it` };
  if (!s.agentIsSigner) return { code: "signer_required", reason: "the agent key is not a signer of the member's delegation account yet" };
  if (s.threshold !== 1) return { code: "threshold_not_one", reason: `the delegation account needs ${s.threshold} signatures; the agent key alone cannot sign for it` };
  return null;
}

// ───────────────────────────── the only account call the skill signs ─────────────────────────────

/** `DeleGatorCore.disableDelegation` (v1.3.0): the account forwards to its DelegationManager. */
const accountDisableAbi = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "function disableDelegation(Delegation delegation)",
]);

/** Calls a signer could make the account do, named so that a refusal says what was refused. Not an allowlist: everything but `disableDelegation` is refused, listed here or not. */
const KNOWN_REFUSED = parseAbi([
  "function addSigner(address _newSigner)",
  "function removeSigner(address _oldSigner)",
  "function replaceSigner(address _oldSigner, address _newSigner)",
  "function updateThreshold(uint256 _threshold)",
  "function updateMultiSigParameters(address[] _signers, uint256 _threshold, bool _clearSigners)",
  "function initialize(address[] _signers, uint256 _threshold)",
  "function reinitialize(uint64 _version, address[] _signers, uint256 _threshold, bool _clearSigners)",
  "function execute((address target, uint256 value, bytes callData) _execution)",
  "function execute(bytes32 _mode, bytes _executionCalldata)",
  "function executeFromExecutor(bytes32 _mode, bytes _executionCalldata)",
  "function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)",
  "function enableDelegation((address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature) _delegation)",
  "function upgradeToAndCall(address _newImplementation, bytes _data)",
  "function upgradeToAndCallAndRetainStorage(address _newImplementation, bytes _data)",
  "function withdrawDeposit(address _withdrawAddress, uint256 _withdrawAmount)",
  "function addDeposit()",
]);

export const disableRelayCallData = (relay: Delegation): Hex => encodeFunctionData({ abi: accountDisableAbi, functionName: "disableDelegation", args: [relay] });

export type AccountCallContext = {
  account: Address;
  wallet: Address;
  config: QuestConfig;
  /**
   * Hashes of the member's own delegations this run may revoke: the live ones the allocation the member
   * asked for replaces or removes. Absent or empty: no own delegation is revoked.
   */
  ownRevocations?: readonly Hex[];
};

/**
 * The gate every callData passes before the agent key signs a user operation of the delegation account.
 * Allowed: exactly `disableDelegation(d)` where `d` is given by the account (delegator = the account, a
 * parent as authority, Quest terms) and is either
 *  - a relay: its terms name **another** wallet than the member's; or
 *  - one of the member's own delegations, only when its hash is in `ctx.ownRevocations`.
 * Anything else throws `call_not_allowed`.
 */
export function assertAllowedAccountCall(callData: Hex, ctx: AccountCallContext): { relay: Delegation; hash: Hex; own: boolean } {
  const no = (why: string) => refuse("call_not_allowed", `refused to sign a call of the delegation account: ${why}. The skill only ever signs the revocation of a relay, or of an own delegation the member asked to replace or remove`);
  if (!isHex(callData) || size(callData) < 4) return no("it is not a function call");
  let decoded: ReturnType<typeof decodeFunctionData<typeof accountDisableAbi>>;
  try {
    decoded = decodeFunctionData({ abi: accountDisableAbi, data: callData });
  } catch {
    let name = `selector ${callData.slice(0, 10)}`;
    try {
      name = decodeFunctionData({ abi: KNOWN_REFUSED, data: callData }).functionName;
    } catch {}
    return no(`${name} is not allowed`);
  }
  const relay = decoded.args[0] as Delegation;
  // Nothing may ride along: the bytes signed are exactly the canonical encoding of this one call.
  if (disableRelayCallData(relay).toLowerCase() !== callData.toLowerCase()) return no("the call data is not the plain encoding of disableDelegation");
  if (!isAddressEqual(relay.delegator, ctx.account)) return no(`the delegation is not given by this account (${relay.delegator})`);
  if (relay.authority.toLowerCase() === FRAMEWORK.rootAuthority.toLowerCase()) return no("it is a root delegation, not a relay or a delegation of the member's voice");
  const terms = delegationTerms(relay, ctx.config);
  if (!terms) return no("it carries no Quest terms");
  const hash = delegationHash(relay);
  const own = isAddressEqual(terms.wallet, ctx.wallet);
  if (own && !(ctx.ownRevocations ?? []).some((h) => h.toLowerCase() === hash.toLowerCase())) return no("it is the member's own delegation and not one this command was asked to replace or remove (quest-delegate revokes those, on the member's instruction)");
  return { relay, hash, own };
}

// ───────────────────────────── the only own delegations the skill signs ─────────────────────────────

/** One delegation the member asked for, as it must come out: the delegate's delegation account, its link, the cap. */
export type AllowedOwnDelegation = { delegateManager: Address; delegateLink: Hex; cap: bigint };

export type OwnDelegationContext = {
  /** The member's active delegation account: the delegator. */
  account: Address;
  wallet: Address;
  config: QuestConfig;
  /** Hash of the member's live manager link: the only authority an own delegation stands on. */
  managerLink: Hex;
  /** What the member asked for, resolved: nothing else is signed. */
  allowed: readonly AllowedOwnDelegation[];
  /** Addresses a voice is never delegated to: the member's wallet and accounts, the agent key and its account. */
  refused: readonly Address[];
};

/**
 * The gate every own delegation passes before the agent key signs it. Allowed: an unsigned delegation from
 * the member's delegation account, standing on the member's live manager link, carrying exactly one caveat
 * — the `QuestVoteEnforcer` with 160-byte terms naming the member's wallet, the domain "every quest", no
 * manager — and whose delegate, delegate link and cap are exactly one entry of `ctx.allowed`. No expiry,
 * no other enforcer, no other domain, never the zero address, ANY_DELEGATE or one of `ctx.refused`.
 * Anything else throws `delegation_not_allowed`.
 */
export function assertAllowedOwnDelegation(d: Delegation, ctx: OwnDelegationContext): { hash: Hex; cap: bigint; delegateManager: Address } {
  const no = (why: string) => refuse("delegation_not_allowed", `refused to sign a delegation for the delegation account: ${why}. The skill only signs the member's own voice to the delegates the member named, at the caps asked`);
  if (d.signature !== "0x") return no("it is already signed");
  if (!isAddressEqual(d.delegator, ctx.account)) return no(`it is not given by the member's delegation account (${d.delegator})`);
  if (d.authority.toLowerCase() === FRAMEWORK.rootAuthority.toLowerCase() || d.authority.toLowerCase() !== ctx.managerLink.toLowerCase()) return no("it does not stand on the member's live manager link");
  const [caveat, ...extra] = d.caveats;
  if (!caveat || extra.length > 0 || !isAddressEqual(caveat.enforcer, ctx.config.enforcer) || caveat.args !== "0x") return no("its caveats are not the one QuestVoteEnforcer caveat");
  const terms = size(caveat.terms) === LINKED_TERMS_LENGTH ? decodeEnforcerTerms(caveat.terms) : null;
  if (terms?.kind !== "linked" || !isAddressEqual(terms.manager, zeroAddress)) return no("its terms are not a delegation's");
  if (caveat.terms.toLowerCase() !== encodeLinkedTerms(terms).toLowerCase()) return no("its terms are not canonically encoded");
  if (!isAddressEqual(terms.wallet, ctx.wallet)) return no(`its terms name another wallet (${terms.wallet}): that is a relay, not the member's own voice`);
  if (terms.domainId.toLowerCase() !== ctx.config.collectionId.toLowerCase()) return no("its domain is not \"every quest\"");
  if (terms.capPerQuest <= 0n) return no("its cap per quest is not above zero");
  if (isAddressEqual(d.delegate, zeroAddress) || isAddressEqual(d.delegate, ANY_DELEGATE)) return no("it names no delegate");
  if (isAddressEqual(d.delegate, ctx.account) || isAddressEqual(d.delegate, ctx.wallet) || ctx.refused.some((a) => isAddressEqual(a, d.delegate))) return no(`${d.delegate} is the member's own wallet or account, or the agent's`);
  const asked = ctx.allowed.some((a) => isAddressEqual(a.delegateManager, d.delegate) && a.delegateLink.toLowerCase() === terms.delegateLink.toLowerCase() && a.cap === terms.capPerQuest);
  if (!asked) return no(`${d.delegate} at this cap is not what the member asked for`);
  return { hash: delegationHash(d), cap: terms.capPerQuest, delegateManager: getAddress(d.delegate) };
}

// ───────────────────────────── signing a relay ─────────────────────────────

/** Signs an EIP-712 document with the agent key (OWS) — injected so that tests can stand in for the vault. */
export type AgentSign = (typedDataJson: string) => { signature: Hex; address: Address };

/** The agent key signs `d` for its delegator account; every check the DelegationManager will make is made before it is returned. */
async function signForAccount(client: Pick<PublicClient, "readContract">, net: Network, d: Delegation, sign: AgentSign, word: "relay" | "delegation"): Promise<SignedDelegation> {
  if (d.signature !== "0x") refuse(`${word}_already_signed`, `this ${word} is already signed`);
  const hash = delegationHash(d);
  const onChain = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "getDelegationHash", args: [d] });
  if (onChain.toLowerCase() !== hash.toLowerCase()) refuse(`${word}_hash_mismatch`, "local struct hash differs from DelegationManager.getDelegationHash — nothing was signed");
  const { signature, address } = sign(delegationTypedDataJson(d, net.chainId));
  const signer = await recoverAddress({ hash: delegationDigest(d, net.chainId), signature }).catch(() => null);
  if (!signer || !isAddressEqual(signer, address)) refuse(`${word}_bad_signature`, "the signature does not recover to the agent's wallet");
  const signed: SignedDelegation = { ...d, signature, hash };
  if (!(await accountAccepts(client, signed, net.chainId))) refuse(`${word}_signature_refused`, `the delegation account ${d.delegator} does not accept the agent's signature (is the agent key still one of its signers?) — nothing was published`);
  return signed;
}

/**
 * The agent key signs `relay` for its delegator (the member's delegation account), then the signature is
 * checked the way the DelegationManager will: recovered locally to the agent's address, the struct hash
 * compared with `DelegationManager.getDelegationHash`, and the account asked through ERC-1271 (`eth_call`).
 * Throws before returning anything unverified.
 */
export const signRelay = (client: Pick<PublicClient, "readContract">, net: Network, relay: Delegation, sign: AgentSign): Promise<SignedDelegation> => signForAccount(client, net, relay, sign, "relay");

/**
 * The agent key signs a delegation of the member's own voice — only one `assertAllowedOwnDelegation` lets
 * through — with the same checks as a relay (Quest: `signDelegationWithKey`, the browser key's signature).
 */
export async function signOwnDelegation(client: Pick<PublicClient, "readContract">, net: Network, d: Delegation, ctx: OwnDelegationContext, sign: AgentSign): Promise<SignedDelegation> {
  assertAllowedOwnDelegation(d, ctx);
  return signForAccount(client, net, d, sign, "delegation");
}

// ───────────────────────────── user operations ─────────────────────────────

export type PackedUserOp = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex };

/** Gas limits, set rather than estimated (no bundler on Intuition); the values the Quest app runs with on 13579. */
export const VERIFICATION_GAS = 300_000n;
export const PRE_VERIFICATION_GAS = 60_000n;
export const HANDLE_OPS_OVERHEAD = 150_000n;
export const DISABLE_CALL_GAS = 300_000n;
/** Gas limit of one revocation's `handleOps` transaction: what the agent must be able to pay. */
export const REVOCATION_GAS = VERIFICATION_GAS + DISABLE_CALL_GAS + PRE_VERIFICATION_GAS + HANDLE_OPS_OVERHEAD;

const packed = (high: bigint, low: bigint): Hex => toHex((high << 128n) | low, { size: 32 });

/** The unsigned operation by which the deployed account `sender` runs `callData`: its own nonce (key 0), zero fees, no paymaster. */
export async function buildUserOp(client: Pick<PublicClient, "readContract">, { sender, callData, callGasLimit }: { sender: Address; callData: Hex; callGasLimit: bigint }): Promise<PackedUserOp> {
  const nonce = await client.readContract({ address: sender, abi: multiSigAbi, functionName: "getNonce" });
  return { sender, nonce, initCode: "0x", callData, accountGasLimits: packed(VERIFICATION_GAS, callGasLimit), preVerificationGas: PRE_VERIFICATION_GAS, gasFees: packed(0n, 0n), paymasterAndData: "0x", signature: "0x" };
}

const userOpTypes = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "entryPoint", type: "address" },
  ],
} as const;

const userOpDomain = (chainId: number, account: Address) => ({ name: "MultiSigDeleGator", version: "1", chainId, verifyingContract: account }) as const;
const userOpMessage = (op: PackedUserOp) => ({
  sender: op.sender,
  nonce: op.nonce,
  initCode: op.initCode,
  callData: op.callData,
  accountGasLimits: op.accountGasLimits,
  preVerificationGas: op.preVerificationGas,
  gasFees: op.gasFees,
  paymasterAndData: op.paymasterAndData,
  entryPoint: FRAMEWORK.entryPoint,
});

/** The digest the account's signers sign for `op` (`DeleGatorCore.getPackedUserOperationTypedDataHash`), computed locally. */
export const userOpDigest = (op: PackedUserOp, chainId: number): Hex => hashTypedData({ domain: userOpDomain(chainId, op.sender), types: userOpTypes, primaryType: "PackedUserOperation", message: userOpMessage(op) });

/** The same document as raw EIP-712 JSON, for OWS (uint256 values as 32-byte hex strings). */
export function userOpTypedDataJson(op: PackedUserOp, chainId: number): string {
  return JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...userOpTypes,
    },
    primaryType: "PackedUserOperation",
    domain: userOpDomain(chainId, op.sender),
    message: { ...userOpMessage(op), nonce: toHex(op.nonce, { size: 32 }), preVerificationGas: toHex(op.preVerificationGas, { size: 32 }) },
  });
}

/** The operation's hash as EntryPoint v0.7 computes and logs it. */
export function userOpHash(chainId: number, op: PackedUserOp): Hex {
  const inner = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }],
      [op.sender, op.nonce, keccak256(op.initCode), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(op.paymasterAndData)],
    ),
  );
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }], [inner, FRAMEWORK.entryPoint, BigInt(chainId)]));
}

/** The `handleOps` transaction for a signed operation; its gas is given (an estimate cannot see what the EntryPoint must forward). */
export function handleOpsCall(op: PackedUserOp, beneficiary: Address): { to: Address; data: Hex; value: bigint; gas: bigint } {
  if (op.signature === "0x") throw new Error("The user operation is not signed");
  const word = BigInt(op.accountGasLimits);
  const verification = word >> 128n;
  const call = word & ((1n << 128n) - 1n);
  return { to: FRAMEWORK.entryPoint, data: encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [[op], beneficiary] }), value: 0n, gas: verification + call + op.preVerificationGas + HANDLE_OPS_OVERHEAD };
}

const entryPointEvents = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
  "event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)",
]);

/** Whether the operation landed, from the `handleOps` receipt: the outer transaction succeeds even when the account's call reverts. */
export function userOpOutcome(logs: readonly Pick<Log, "address" | "data" | "topics">[], opHash: Hex): { ok: true } | { ok: false; reason: string } {
  let success: boolean | null = null;
  let revert: Hex | null = null;
  for (const log of logs) {
    if (!isAddressEqual(log.address, FRAMEWORK.entryPoint)) continue;
    let event;
    try {
      event = decodeEventLog({ abi: entryPointEvents, data: log.data, topics: log.topics });
    } catch {
      continue; // another EntryPoint event
    }
    if (event.args.userOpHash.toLowerCase() !== opHash.toLowerCase()) continue;
    if (event.eventName === "UserOperationEvent") success = event.args.success;
    else revert = event.args.revertReason;
  }
  if (success === null) return { ok: false, reason: "no UserOperationEvent for this operation" };
  if (success) return { ok: true };
  return { ok: false, reason: revert && revert !== "0x" ? `the account's call reverted: ${explainRevert(revert, revert)}` : "the account's call reverted" };
}

/** Sends a transaction from the agent's wallet and waits for it — injected so that tests can stand in for it. */
export type AgentSend = (call: { to: Address; data: Hex; value: bigint; gas: bigint }) => Promise<{ hash: Hex; status: "success" | "reverted"; logs: readonly Pick<Log, "address" | "data" | "topics">[] }>;

/**
 * The member's delegation account revokes a relay it gave — or, when its hash is in `ownRevocations`, one of
 * the member's own delegations (Quest: `revokeDelegation`, the same user operation for both): its user
 * operation calls `disableDelegation(relay)`, the agent key signs it and sends `handleOps`. Simulated from
 * the account first; a refusal comes back with its reason before anything is signed. Only that delegation
 * stops, with what hangs below it.
 */
export async function revokeRelay(
  client: Pick<PublicClient, "readContract" | "call">,
  net: Network,
  { account, wallet, config, relay, sign, send, ownRevocations }: AccountCallContext & { relay: Delegation; sign: AgentSign; send: AgentSend },
): Promise<{ ok: true; hash: Hex; relayHash: Hex } | { ok: false; reason: string; hash?: Hex }> {
  const callData = disableRelayCallData(relay);
  const gate: AccountCallContext = { account, wallet, config, ownRevocations };
  const { hash: relayHash } = assertAllowedAccountCall(callData, gate);
  // What the account will do, simulated from it: the DelegationManager refuses a relay already disabled or not the account's.
  try {
    await client.call({ account, to: FRAMEWORK.delegationManager, data: encodeFunctionData({ abi: delegationManagerAbi, functionName: "disableDelegation", args: [relay] }), value: 0n });
  } catch (e) {
    return { ok: false, reason: `the revocation would revert: ${errorMessage(e)}` };
  }
  const op = await buildUserOp(client, { sender: account, callData, callGasLimit: DISABLE_CALL_GAS });
  // The gate again on the operation actually signed, then the digest checked against the account's own.
  assertAllowedAccountCall(op.callData, gate);
  const digest = userOpDigest(op, net.chainId);
  const onChain = await client.readContract({ address: account, abi: multiSigAbi, functionName: "getPackedUserOperationTypedDataHash", args: [op] });
  if (onChain.toLowerCase() !== digest.toLowerCase()) refuse("userop_digest_mismatch", "the local user operation digest differs from the account's own — nothing was signed");
  const { signature, address } = sign(userOpTypedDataJson(op, net.chainId));
  const signer = await recoverAddress({ hash: digest, signature }).catch(() => null);
  if (!signer || !isAddressEqual(signer, address)) refuse("userop_bad_signature", "the signature does not recover to the agent's wallet");
  const signed = { ...op, signature };
  const sent = await send(handleOpsCall(signed, address));
  // a FailedOp (signature, nonce, gas) reverts the whole transaction: no event to read
  if (sent.status !== "success") return { ok: false, reason: "the EntryPoint refused the operation (is the agent key still a signer of the delegation account?)", hash: sent.hash };
  const outcome = userOpOutcome(sent.logs, userOpHash(net.chainId, signed));
  return outcome.ok ? { ok: true, hash: sent.hash, relayHash } : { ok: false, reason: outcome.reason, hash: sent.hash };
}

// ───────────────────────────── the Quest publisher ─────────────────────────────

/** The cookie the Quest app reads the connected wallet from (`apps/web/src/lib/wallet-cookie.ts`). */
export const WALLET_COOKIE = "bp-wallet";
export const PUBLISH_PATH = "/resources/publish-delegation";
export const UNPUBLISH_PATH = "/resources/unpublish-delegations";
/** The statuses that carry a refusal of this publication rather than an outage. */
const REFUSALS = new Set([400, 401, 403, 409, 422, 429]);

export type PublisherOutcome =
  | { kind: "published"; tripleId: Hex | null; atoms: string[] | null; triple: boolean; transactions: { part: string; hash: Hex }[] }
  /** It refused this publication: publishing it another way would not help. */
  | { kind: "refused"; status: number; message: string; refusal?: unknown }
  /** Not configured there, out of funds, down, unreachable. */
  | { kind: "unavailable"; reason: string };

/**
 * Asks the Quest publisher to share `publication` (payload version 2): the server checks it, pins it and
 * creates the claim at its own cost. The requester is named by the `bp-wallet` cookie — the agent's own
 * address — and must be a signer of the publication's delegator account.
 */
export async function askPublisher(origin: string, publication: ManagerPublication, requester: Address, fetchFn: typeof fetch = fetch): Promise<PublisherOutcome> {
  const { description } = encodeManagerPublication(publication);
  let res: Response;
  try {
    res = await fetchFn(origin + PUBLISH_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${WALLET_COOKIE}=${getAddress(requester)}` },
      body: JSON.stringify({ payload: description, version: 2 }),
      signal: AbortSignal.timeout(180_000),
    });
  } catch (e) {
    return { kind: "unavailable", reason: `could not reach ${origin}: ${errorMessage(e)}` };
  }
  const body: any = await res.json().catch(() => null);
  if (res.ok) {
    const hexOk = (v: unknown) => typeof v === "string" && isHex(v);
    const ok = body && typeof body === "object" && typeof body.triple === "boolean" && Array.isArray(body.transactions) && body.transactions.every((t: any) => t && typeof t.part === "string" && hexOk(t.hash)) && (body.tripleId === undefined || hexOk(body.tripleId));
    if (!ok) return { kind: "unavailable", reason: `${origin} answered something that is not a publication result` };
    return { kind: "published", tripleId: body.tripleId ?? null, atoms: Array.isArray(body.atoms) ? body.atoms : null, triple: body.triple, transactions: body.transactions.map((t: any) => ({ part: t.part, hash: t.hash })) };
  }
  if (REFUSALS.has(res.status)) return { kind: "refused", status: res.status, message: typeof body?.error === "string" ? body.error : `The Quest publisher refused it (HTTP ${res.status}).`, ...(body?.refusal !== undefined ? { refusal: body.refusal } : {}) };
  return { kind: "unavailable", reason: typeof body?.error === "string" ? `${body.error} (HTTP ${res.status})` : `HTTP ${res.status} from ${origin}` };
}

/** After a revocation: the Quest publisher withdraws its position from these claims. Best effort, never throws. */
export async function askUnpublish(origin: string, tripleIds: readonly (Hex | undefined)[], requester: Address, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const ids = tripleIds.filter((id): id is Hex => !!id);
  if (ids.length === 0) return false;
  try {
    const res = await fetchFn(origin + UNPUBLISH_PATH, { method: "POST", headers: { "content-type": "application/json", cookie: `${WALLET_COOKIE}=${getAddress(requester)}` }, body: JSON.stringify({ tripleIds: ids }), signal: AbortSignal.timeout(120_000) });
    return res.ok;
  } catch {
    return false;
  }
}
