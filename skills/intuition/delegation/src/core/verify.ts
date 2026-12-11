/**
 * Verification shared by signing (before a delegation is saved) and the agent's authority gate
 * (before every redemption). Mirrors reference/delegation-authority.md.
 */
import { decodeAbiParameters, recoverTypedDataAddress, type Address, type Hex, type PublicClient } from "viem";
import { deleGatorAbi, delegationManagerAbi } from "./abi.js";
import {
  delegationDigest,
  delegationDomain,
  delegationHash,
  delegationMessage,
  delegationTypes,
  fromJson,
  permissionContext,
  type Delegation,
} from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { accountKind } from "./client.js";
import { QuestError, checkAccountOnChain, checkCeilingRecord, checkLinkAgainstCeiling } from "./quest.js";
import type { CeilingRecord, DelegationRecord, LinkRecord } from "./store.js";

export type SignatureCheck = { hash: Hex; hashMatchesChain: boolean; erc1271Ok: boolean; ecdsaSigner: Address | null; disabled: boolean };

/** Checks a freshly signed delegation against the chain. Used before saving any delegation. */
export async function checkSignedDelegation(client: PublicClient, net: Network, d: Delegation): Promise<SignatureCheck> {
  const local = delegationHash(d);
  const onChain = await client.readContract({
    address: FRAMEWORK.delegationManager,
    abi: delegationManagerAbi,
    functionName: "getDelegationHash",
    args: [d],
  });
  const magic = await client
    .readContract({
      address: d.delegator,
      abi: deleGatorAbi,
      functionName: "isValidSignature",
      args: [delegationDigest(d, net.chainId), d.signature],
    })
    .catch(() => "0x00000000" as Hex);
  const ecdsaSigner = await recoverTypedDataAddress({
    domain: delegationDomain(net.chainId),
    types: delegationTypes,
    primaryType: "Delegation",
    message: delegationMessage(d),
    signature: d.signature,
  }).catch(() => null);
  const disabled = await client.readContract({
    address: FRAMEWORK.delegationManager,
    abi: delegationManagerAbi,
    functionName: "disabledDelegations",
    args: [onChain],
  });
  return {
    hash: onChain,
    hashMatchesChain: onChain.toLowerCase() === local.toLowerCase(),
    erc1271Ok: magic.toLowerCase() === "0x1626ba7e",
    ecdsaSigner,
    disabled,
  };
}

export type GateResult = { ok: true; delegation: Delegation } | { ok: false; code: string; reason: string };

/**
 * Authority gate (agent side). Every check is cheap; run all of them before every redemption.
 *  1 chain + manager binding   2 delegate == this agent   3 hash recompute (file not tampered)
 *  4 permission context matches the delegation   5 root authority   6 not revoked, manager not paused
 *  7 not expired   8 delegator still executable (code present)
 * Caveat compliance + executability are then proven by simulating the exact redemption.
 */
export async function authorityGate(client: PublicClient, net: Network, rec: DelegationRecord, agent: Address): Promise<GateResult> {
  const no = (code: string, reason: string): GateResult => ({ ok: false, code, reason });
  if (rec.chainId !== net.chainId) return no("wrong_chain", `delegation is for chain ${rec.chainId}, session is ${net.chainId}`);
  if (rec.delegationManager.toLowerCase() !== FRAMEWORK.delegationManager.toLowerCase())
    return no("wrong_manager", `unexpected DelegationManager ${rec.delegationManager}`);
  const d = fromJson(rec.delegation);
  if (d.delegate.toLowerCase() !== agent.toLowerCase())
    return no("wrong_delegate", `delegation is for ${d.delegate}, agent is ${agent} (was the agent wallet changed? see provision-agent)`);
  if (d.delegator.toLowerCase() !== rec.delegator.toLowerCase()) return no("tampered", "record delegator differs from the signed delegation");
  if (rec.path === "b3" && d.delegator.toLowerCase() !== rec.account.toLowerCase()) return no("tampered", "for your-own-wallet setups the delegator must be the account itself");
  const h = delegationHash(d);
  if (h.toLowerCase() !== rec.delegationHash.toLowerCase()) return no("tampered", "stored hash does not match the delegation struct");
  if (permissionContext([d]).toLowerCase() !== rec.permissionContext.toLowerCase())
    return no("tampered", "stored permission context does not encode the stored delegation");
  if (d.authority.toLowerCase() !== FRAMEWORK.rootAuthority) return no("unsupported_chain", "only root delegations are supported");
  const [disabled, paused] = await Promise.all([
    client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [h] }),
    client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "paused" }),
  ]);
  if (disabled) return no("revoked", "the user revoked this delegation");
  if (paused) return no("paused", "DelegationManager redemptions are paused");
  const ts = d.caveats.find((c) => c.enforcer.toLowerCase() === FRAMEWORK.enforcers.timestamp.toLowerCase());
  if (ts) {
    const before = BigInt("0x" + ts.terms.slice(2 + 32, 2 + 64));
    // Chain time, not the local clock: the enforcer compares against block.timestamp.
    const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
    if (before !== 0n && now + 60n >= before) return no("expired", `delegation expired at ${new Date(Number(before) * 1000).toISOString()}`);
  }
  const kind = await accountKind(client, d.delegator);
  const expected = rec.path === "b3" ? "7702-delegator" : "hybrid";
  if (kind !== expected)
    return no("not_executable", `delegator ${d.delegator} is "${kind}", expected "${expected}"${rec.path === "b3" && kind === "eoa" ? " (its EIP-7702 upgrade was removed)" : ""}`);
  return { ok: true, delegation: d };
}

/**
 * The ceiling half of the chain gate, also run on its own when no working link is stored yet: record
 * sound (untampered, root, wallet → its agent delegation account, redeemer == this agent), not revoked,
 * not expired. Returns null when the ceiling is usable.
 */
export async function ceilingGate(client: PublicClient, net: Network, ceilingRec: CeilingRecord, agent: Address): Promise<{ code: string; reason: string } | null> {
  const bad = await checkCeilingRecord(ceilingRec, net, agent);
  if (bad) return bad;
  const off = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [ceilingRec.delegationHash] });
  if (off) return { code: "revoked", reason: "the user revoked the ceiling (the permission signed in their terminal)" };
  const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
  for (const ts of fromJson(ceilingRec.delegation).caveats.filter((c) => c.enforcer.toLowerCase() === FRAMEWORK.enforcers.timestamp.toLowerCase())) {
    const before = BigInt("0x" + ts.terms.slice(2 + 32, 2 + 64));
    if (before !== 0n && now + 60n >= before) return { code: "expired", reason: `the ceiling expired at ${new Date(Number(before) * 1000).toISOString()} — set up again` };
  }
  return null;
}

export type ChainGateResult = { ok: true; chain: Delegation[]; permissionContext: Hex } | { ok: false; code: string; reason: string };

/**
 * Authority gate for the Quest chain [working link, ceiling] (leaf first). The same checks as
 * `authorityGate`, applied to both delegations, plus the links between them:
 *  1 chain + manager binding (both)   2 link delegate == this agent, ceiling redeemer == this agent,
 *  ceiling delegate == link delegator == the wallet's agent delegation account   3 both hashes recompute
 *  4 link authority == ceiling hash, ceiling authority == root, link caveats only tighten
 *  5 neither is revoked, manager not paused   6 neither is expired   7 the wallet is still a 7702
 *  DeleGator and the agent delegation account is a deployed Hybrid DeleGator owned by the wallet alone.
 * The permission context is rebuilt from the two stored structs, never read from disk.
 */
export async function chainGate(client: PublicClient, net: Network, ceilingRec: CeilingRecord, linkRec: LinkRecord, agent: Address): Promise<ChainGateResult> {
  const no = (code: string, reason: string): ChainGateResult => ({ ok: false, code, reason });
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const bad = await ceilingGate(client, net, ceilingRec, agent);
  if (bad) return no(bad.code, bad.reason);
  if (linkRec.kind !== "link" || linkRec.scope !== ceilingRec.scope) return no("tampered", "the stored link is not a working link for this scope");
  if (linkRec.chainId !== net.chainId) return no("wrong_chain", `the link is for chain ${linkRec.chainId}, session is ${net.chainId}`);
  if (!eq(linkRec.delegationManager, FRAMEWORK.delegationManager)) return no("wrong_manager", `unexpected DelegationManager ${linkRec.delegationManager}`);
  if (!eq(linkRec.account, ceilingRec.account)) return no("tampered", "the link and the ceiling are for different wallets");
  const ceiling = fromJson(ceilingRec.delegation);
  const link = fromJson(linkRec.delegation);
  if (!eq(link.delegate, agent)) return no("wrong_delegate", `the link is for ${link.delegate}, agent is ${agent} (was the agent wallet changed? see provision-agent)`);
  const linkHash = delegationHash(link);
  if (!eq(linkHash, linkRec.delegationHash)) return no("tampered", "the stored link hash does not match the link struct");
  if (!eq(linkRec.ceilingHash, ceilingRec.delegationHash)) return no("tampered", "the stored link was made for another ceiling");
  try {
    checkLinkAgainstCeiling(link, ceiling, { account: ceiling.delegate, agent });
  } catch (e) {
    if (e instanceof QuestError) return no("link_invalid", e.message);
    throw e;
  }
  const [linkOff, paused] = await Promise.all([
    client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [linkHash] }),
    client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "paused" }),
  ]);
  if (linkOff) return no("link_revoked", "the working link was revoked — the member sets limits again in their Quest profile");
  if (paused) return no("paused", "DelegationManager redemptions are paused");
  // Chain time, not the local clock: the enforcer compares against block.timestamp.
  const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
  for (const ts of link.caveats.filter((c) => eq(c.enforcer, FRAMEWORK.enforcers.timestamp))) {
    const after = BigInt("0x" + ts.terms.slice(2, 2 + 32));
    const before = BigInt("0x" + ts.terms.slice(2 + 32, 2 + 64));
    if (before !== 0n && now + 60n >= before)
      return no("link_expired", `the working link expired at ${new Date(Number(before) * 1000).toISOString()} — the member sets limits again in their Quest profile`);
    if (after !== 0n && now <= after) return no("link_not_yet_valid", `the working link is valid only after ${new Date(Number(after) * 1000).toISOString()}`);
  }
  const kind = await accountKind(client, ceiling.delegator);
  if (kind !== "7702-delegator")
    return no("not_executable", `delegator ${ceiling.delegator} is "${kind}", expected "7702-delegator"${kind === "eoa" ? " (its EIP-7702 upgrade was removed)" : ""}`);
  const acct = await checkAccountOnChain(client, ceiling.delegate, ceiling.delegator);
  if (acct) return no("not_executable", acct.reason);
  const chain = [link, ceiling];
  return { ok: true, chain, permissionContext: permissionContext(chain) };
}

/** Cumulative-cap usage (NativeTokenTransferAmountEnforcer.spentMap). Each delegation of a chain has its own counter. */
export async function capUsage(
  client: PublicClient,
  rec: { delegationHash: Hex; summary: { capWei: string | null } },
): Promise<{ capWei: bigint; spentWei: bigint } | null> {
  if (!rec.summary.capWei) return null;
  const spent = await client.readContract({
    address: FRAMEWORK.enforcers.nativeTokenTransferAmount,
    abi: [{ type: "function", name: "spentMap", stateMutability: "view", inputs: [{ type: "address" }, { type: "bytes32" }], outputs: [{ type: "uint256" }] }],
    functionName: "spentMap",
    args: [FRAMEWORK.delegationManager, rec.delegationHash],
  });
  return { capWei: BigInt(rec.summary.capWei), spentWei: spent as bigint };
}

/** Decode the delegation chain inside a permission context (used for 7715 contexts). */
export function decodePermissionContext(ctx: Hex): Delegation[] {
  const [chain] = decodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "delegate", type: "address" },
          { name: "delegator", type: "address" },
          { name: "authority", type: "bytes32" },
          { name: "caveats", type: "tuple[]", components: [{ name: "enforcer", type: "address" }, { name: "terms", type: "bytes" }, { name: "args", type: "bytes" }] },
          { name: "salt", type: "uint256" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    ctx,
  );
  return chain as unknown as Delegation[];
}
