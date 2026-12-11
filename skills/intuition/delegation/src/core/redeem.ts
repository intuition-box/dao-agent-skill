/**
 * Redemption engine: authority gate → simulate `redeemDelegations` from the agent → send → receipt.
 * Also keeps the agent's gas topped up from the user's gas delegation (B3) or 7715 budget (B2).
 */
import { parseEther, type Address, type Hex, type PublicClient } from "viem";
import { errorMessage, findRevertData } from "./client.js";
import { explainRevert } from "./errors.js";
import { MODE_SINGLE_DEFAULT, delegationHash, encodeExecution, redeemCalldata } from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { agentWalletClient } from "./ows.js";
import { DEFAULTS } from "./scopes.js";
import { loadBudget, loadDelegation, type CeilingRecord, type DelegationRecord, type LinkRecord } from "./store.js";
import { authorityGate, chainGate, decodePermissionContext } from "./verify.js";
import { fail, fmt, log } from "./cli.js";

export type Call = { target: Address; value: bigint; data: Hex };

export async function simulateRedeem(client: PublicClient, agent: Address, ctx: Hex, call: Call): Promise<string | null> {
  try {
    await client.call({ account: agent, to: FRAMEWORK.delegationManager, data: redeemCalldata(ctx, call.target, call.value, call.data) });
    return null;
  } catch (e) {
    return explainRevert(findRevertData(e), errorMessage(e));
  }
}

export async function sendRedeem(client: PublicClient, net: Network, ctx: Hex, call: Call) {
  const { client: w, address } = agentWalletClient(net);
  const data = redeemCalldata(ctx, call.target, call.value, call.data);
  const gas = await client.estimateGas({ account: address, to: FRAMEWORK.delegationManager, data });
  // Orbit/Nitro chains fold the L1 data fee into gas; estimates can drift by submit time → 1.5× buffer.
  const hash = await w.sendTransaction({
    account: w.account!,
    chain: net.chain,
    to: FRAMEWORK.delegationManager,
    data,
    value: 0n,
    gas: (gas * 3n) / 2n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { hash, status: receipt.status, gasUsed: receipt.gasUsed, receipt };
}

/** What the agent redeems: one direct delegation, or the Quest chain [working link, ceiling]. */
export type Grant = { mode: "direct"; rec: DelegationRecord } | { mode: "quest"; ceiling: CeilingRecord; link: LinkRecord };

/**
 * Authority gate for a grant (reference/delegation-authority.md). Returns the permission context to
 * redeem — for a chain it is rebuilt from the two stored structs; fails with `authority_<code>` otherwise.
 */
export async function gateGrant(client: PublicClient, net: Network, g: Grant, agent: Address): Promise<Hex> {
  if (g.mode === "direct") {
    const gate = await authorityGate(client, net, g.rec, agent);
    if (!gate.ok) fail(`authority_${gate.code}`, gate.reason, { scope: g.rec.scope, account: g.rec.account });
    return g.rec.permissionContext;
  }
  const gate = await chainGate(client, net, g.ceiling, g.link, agent);
  if (!gate.ok) return fail(`authority_${gate.code}`, gate.reason, { scope: g.ceiling.scope, account: g.ceiling.account, via: g.ceiling.delegate });
  return gate.permissionContext;
}

/**
 * Run a call under a grant: gate, simulate, optionally send. Returns the JSON result.
 * Callers that may need a gas refill must call `ensureAgentGas` BEFORE their own balance checks and
 * this simulation, so the refill can't invalidate them.
 */
export async function runGrant(client: PublicClient, net: Network, g: Grant, agent: Address, call: Call, opts: { dryRun: boolean }) {
  const ctx = await gateGrant(client, net, g, agent);
  const rec = g.mode === "direct" ? g.rec : g.ceiling;
  const base = {
    chain: net.name,
    path: rec.path,
    scope: rec.scope,
    account: rec.account,
    delegator: rec.delegator,
    ...(g.mode === "quest"
      ? { via: "agent-delegation-account", agentDelegationAccount: g.ceiling.delegate, delegationHash: g.link.delegationHash, ceilingHash: g.ceiling.delegationHash }
      : { delegationHash: rec.delegationHash }),
    target: call.target,
    value: call.value.toString(),
  };
  const sim = await simulateRedeem(client, agent, ctx, call);
  if (sim) fail("simulation_failed", sim, base);
  if (opts.dryRun) return { status: "simulated", ...base };
  const r = await sendRedeem(client, net, ctx, call);
  if (r.status !== "success") fail("reverted", `transaction reverted: ${r.hash}`, { tx: r.hash, ...base });
  return { status: "success", tx: r.hash, explorer: `${net.explorer}/tx/${r.hash}`, gasUsed: r.gasUsed.toString(), ...base, receipt: r.receipt };
}

/** Run a call under one stored direct delegation (see `runGrant`). */
export const runDelegated = (client: PublicClient, net: Network, rec: DelegationRecord, agent: Address, call: Call, opts: { dryRun: boolean }) =>
  runGrant(client, net, { mode: "direct", rec }, agent, call, opts);

/**
 * If the agent is low on gas, pull a refill: B3 `gas` delegation (periodic, recipient pinned to the agent)
 * or the B2 ERC-7715 gas budget. Call it before balance checks and simulations of the next action.
 * Refills min(0.2 TRUST, what the period still allows). A refill is itself a transaction the agent pays
 * for, so at (near) zero balance it can't self-refill: that is `agent_no_gas`, the user must send TRUST.
 */
export async function ensureAgentGas(client: PublicClient, net: Network, account: Address, agent: Address, opts: { dryRun: boolean }) {
  const bal = await client.getBalance({ address: agent });
  const min = parseEther(DEFAULTS.minAgentGas);
  if (bal >= min) return { refilled: false };
  const oneTx = (await client.getGasPrice()) * 400_000n;
  if (bal < oneTx) fail("agent_no_gas", `the agent ${agent} has ${fmt(bal)} TRUST — not enough to pay even the refill; ask the user to send it a little TRUST (≈0.1)`);
  if (opts.dryRun) return { refilled: false };

  const sources: { label: string; ctx: Hex; available: () => Promise<bigint | null> }[] = [];
  const gasRec = loadDelegation(net.chainId, account, "gas");
  if (gasRec) sources.push({ label: "the gas delegation", ctx: gasRec.permissionContext, available: () => periodAvailable(client, gasRec.delegationHash, gasRec.delegation.caveats) });
  const budget = loadBudget(net.chainId, account, "gas");
  if (budget)
    sources.push({
      label: "the 7715 gas budget",
      ctx: budget.context,
      available: async () => {
        // The periodic limit sits on one delegation of the permission chain; its hash keys the allowance.
        const holder = decodePermissionContext(budget.context).find((d) =>
          d.caveats.some((c) => c.enforcer.toLowerCase() === FRAMEWORK.enforcers.nativeTokenPeriodTransfer.toLowerCase()),
        );
        return holder ? periodAvailable(client, delegationHash(holder), holder.caveats) : null;
      },
    });

  const target = parseEther(DEFAULTS.minAgentGas) * 4n;
  for (const src of sources) {
    const avail = await src.available();
    const amount = avail === null ? target : avail < target ? avail : target;
    if (amount === 0n) continue;
    const call = { target: agent, value: amount, data: "0x" as Hex };
    const sim = await simulateRedeem(client, agent, src.ctx, call);
    if (sim) {
      log(`gas refill from ${src.label} not possible now: ${sim}`);
      continue;
    }
    log(`agent gas ${fmt(bal)} < ${DEFAULTS.minAgentGas}: refilling ${fmt(amount)} from ${src.label}`);
    const r = await sendRedeem(client, net, src.ctx, call);
    if (r.status === "success") return { refilled: true, amount: fmt(amount), tx: r.hash };
    log(`gas refill transaction reverted: ${r.hash}`);
  }
  log(`agent gas is low (${fmt(bal)} TRUST) and no refill is available — ask the user to top it up`);
  return { refilled: false };
}

/** Remaining allowance this period on a NativeTokenPeriodTransferEnforcer caveat (null if none). */
async function periodAvailable(client: PublicClient, hash: Hex, caveats: { enforcer: string; terms: string }[]): Promise<bigint | null> {
  const c = caveats.find((x) => x.enforcer.toLowerCase() === FRAMEWORK.enforcers.nativeTokenPeriodTransfer.toLowerCase());
  if (!c) return null;
  try {
    const [available] = (await client.readContract({
      address: FRAMEWORK.enforcers.nativeTokenPeriodTransfer,
      abi: [
        {
          type: "function",
          name: "getAvailableAmount",
          stateMutability: "view",
          inputs: [{ type: "bytes32" }, { type: "address" }, { type: "bytes" }],
          outputs: [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }],
        },
      ],
      functionName: "getAvailableAmount",
      args: [hash, FRAMEWORK.delegationManager, c.terms as Hex],
    })) as readonly [bigint, boolean, bigint];
    return available;
  } catch {
    return null;
  }
}

export { MODE_SINGLE_DEFAULT, encodeExecution };
