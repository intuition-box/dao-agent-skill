/**
 * Agent actions under a stored delegation. The agent submits and pays gas; the call executes as the
 * delegator (B3: the user's EOA; B2: the user's smart account, crediting the EOA). Quest variant: the
 * agent redeems the chain [working link, ceiling] and the call still executes as the user's EOA; with a
 * ceiling but no working link the command returns `action_required` / `link_required`. Every action tops up
 * the agent's gas if needed, runs the authority gate and a simulation first; --dry-run stops after the
 * simulation.
 *
 *   (every command takes --dry-run)
 *   run.mjs deposit        --chain C --account 0x… --term 0x… --assets 1.5 [--curve N] [--slippage 1]
 *   run.mjs withdraw       --chain C --account 0x… --term 0x… (--shares <wei> | --all) [--curve N] [--slippage 1]
 *   run.mjs create-atoms   --chain C --account 0x… --atom <ipfs://…|caip10:…> [--atom …] [--atom-hex 0x…] [--deposit <TRUST each>]
 *   run.mjs create-triples --chain C --account 0x… --triple <s>,<p>,<o> [--triple …] [--deposit <TRUST each>]
 *   run.mjs fund           --chain C --account 0x… --to smart-account|agent --amount <TRUST>   (B2, from a 7715 budget)
 *   run.mjs refill-gas     --chain C --account 0x… --amount <TRUST>                             (B3, from the gas delegation)
 *
 * --chain is required (the network the user chose for the session). Atom data follows SKILL.md: pin to
 * IPFS first (reference/schemas.md) and pass the ipfs:// URI, or a CAIP-10 URI for addresses.
 */
import { encodeFunctionData, formatEther, getAddress, isHex, stringToHex, type Address, type Hex } from "viem";
import { deleGatorAbi, multiVaultAbi } from "../core/abi.js";
import { accountKind, publicClient } from "../core/client.js";
import { ActionRequired, bool, chainFlag, fail, fmt, main, multiFlag, needAddress, out, parseArgs, parseTrust, str, uintFlag } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { agentWalletClient } from "../core/ows.js";
import { ensureAgentGas, gateGrant, runGrant, sendRedeem, simulateRedeem, type Grant } from "../core/redeem.js";
import { currentGrant, loadBudget, type BudgetPurpose, type CeilingRecord, type DelegationRecord } from "../core/store.js";
import { capUsage, ceilingGate } from "../core/verify.js";
import { hybridAccount } from "../core/hybrid.js";

const op = process.argv[2];
process.argv.splice(2, 1);

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const client = publicClient(net);
  const account = needAddress(args, "account");
  const dryRun = bool(args, "dry-run");
  const agent = agentWalletClient(net).address;
  const mv = net.multiVault;

  /**
   * What the agent redeems for a scope, plus the root record (`rec`: the direct delegation, or the Quest
   * ceiling) that says who the delegator is and which methods the scope allows.
   */
  type Acting = { grant: Grant; rec: DelegationRecord | CeilingRecord };

  /**
   * Load the grant for a scope — a direct delegation, or the Quest chain [working link, ceiling] — and run
   * the authority gate first, so its verdict (revoked, expired…) wins over balance errors.
   */
  const need = async (scope: "positions" | "create" | "gas"): Promise<Acting> => {
    const cur =
      currentGrant(net.chainId, account, scope) ??
      fail("no_delegation", `no "${scope}" delegation for ${account} on ${net.name} — prepare a transaction for the user to sign instead, or set up the agent to act for them first`);
    if (cur.mode === "quest" && !cur.link) {
      // The ceiling alone can't be redeemed by the agent. Its own verdict (revoked, expired…) still comes first.
      const bad = await ceilingGate(client, net, cur.ceiling, agent);
      if (bad) fail(`authority_${bad.code}`, bad.reason, { scope, account, via: cur.ceiling.delegate });
      throw new ActionRequired(
        "link_required",
        `the "${scope}" permission for ${account} goes through their agent delegation account, and no working link is on record for it — run await-link: it opens the member's Quest profile, they set the limits there and sign, and the limits come back to the agent`,
        { chain: net.name, scope, account, agentDelegationAccount: cur.ceiling.delegate, next: `node <skill>/delegation/run.mjs await-link --chain ${net.name} --account ${account}   (fallback when the browser cannot reach the agent: setup-code, then import-link --code <link code>)` },
      );
    }
    const grant: Grant = cur.mode === "quest" ? { mode: "quest", ceiling: cur.ceiling, link: cur.link! } : cur;
    await gateGrant(client, net, grant, agent);
    return { grant, rec: grant.mode === "quest" ? grant.ceiling : grant.rec };
  };

  /** Who pays the TRUST: the delegator (EOA in B3, smart account in B2). Checked after any gas refill. */
  const assertFunds = async ({ grant, rec }: Acting, value: bigint) => {
    const bal = await client.getBalance({ address: rec.delegator });
    if (bal < value)
      fail("insufficient_funds", `${rec.path === "b2" ? "smart account" : "account"} ${rec.delegator} has ${fmt(bal)} TRUST, needs ${fmt(value)}`, {
        fundHint: rec.path === "b2" ? "run `fund --to smart-account` (7715 budget) or ask the user to send TRUST to the smart account" : "ask the user to add TRUST to their account",
      });
    // Quest: the ceiling and the working link each count their own spending; both must leave room.
    const capped = grant.mode === "quest" ? ([[grant.ceiling, "ceiling "], [grant.link, "Quest profile "]] as const) : ([[rec, ""]] as const);
    for (const [r, label] of capped) {
      const cap = await capUsage(client, r);
      if (cap && cap.spentWei + value > cap.capWei)
        fail("cap_exceeded", `this would exceed the ${rec.scope} ${label}cap: spent ${fmt(cap.spentWei)} of ${fmt(cap.capWei)} TRUST`, {
          left: fmt(cap.capWei - cap.spentWei),
          ...(label ? { limit: label.trim() === "ceiling" ? "ceiling" : "link" } : {}),
        });
    }
  };

  /** Gas first, so the refill can't invalidate the balance checks and simulation that follow. */
  const gasFirst = () => ensureAgentGas(client, net, account, agent, { dryRun });

  const curveOf = async () => {
    const c = uintFlag(args, "curve");
    if (c !== undefined) return c;
    const cfg = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getBondingCurveConfig" });
    return cfg.defaultCurveId;
  };
  const slippageBps = () => {
    const s = Number(str(args, "slippage") ?? "1");
    if (!(s >= 0 && s <= 50)) fail("bad_argument", "--slippage is a percent between 0 and 50");
    return BigInt(Math.round(s * 100));
  };
  const withSlippage = (x: bigint) => (x * (10_000n - slippageBps())) / 10_000n;
  const termArg = (): Hex => {
    const t = str(args, "term");
    if (!t || !isHex(t) || t.length !== 66) fail("bad_argument", "--term must be a bytes32 term id (0x + 64 hex)");
    return t as Hex;
  };
  const termExists = (id: Hex) => client.readContract({ address: mv, abi: multiVaultAbi, functionName: "isTermCreated", args: [id] });

  /** Post-write check: every expected term id now exists on-chain (deterministic ids, no log parsing). */
  const verifyCreated = async (ids: Hex[]) => {
    if (dryRun) return null;
    for (const id of ids) if (!(await termExists(id))) return false;
    return true;
  };

  /** Creations: B3 and B2+createFor credit the EOA; B2 without createFor credits the smart account. */
  const creationPlan = ({ rec }: Acting, fnFor: "createAtomsFor" | "createTriplesFor") => {
    const createFor = rec.summary.methods.some((m) => m.startsWith(fnFor));
    const creator = createFor || rec.path === "b3" ? account : rec.delegator;
    const extra = str(args, "deposit") ? parseTrust(str(args, "deposit")!, "--deposit") : 0n;
    if (extra > 0n && creator !== account)
      fail("deposit_would_go_to_smart_account", "on this network, an extra deposit at creation would credit the smart account, not the user — create with the minimum cost, then `deposit` (receiver = the user)");
    return { createFor, creator, extra };
  };

  switch (op) {
    case "deposit": {
      const rec = await need("positions");
      const termId = termArg();
      const curveId = await curveOf();
      const assets = parseTrust(str(args, "assets") ?? fail("missing_argument", "--assets <TRUST>"), "--assets");
      if (assets === 0n) fail("bad_argument", "--assets must be greater than 0");
      if (!(await termExists(termId))) fail("term_not_found", `term ${termId} does not exist on ${net.name}`);
      const gas = await gasFirst();
      await assertFunds(rec, assets);
      const [shares] = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "previewDeposit", args: [termId, curveId, assets] });
      const minShares = withSlippage(shares);
      if (minShares === 0n) fail("zero_shares", "previewDeposit returns 0 shares for this amount");
      const data = encode("deposit", [account, termId, curveId, minShares]);
      const r = await runGrant(client, net, rec.grant, agent, { target: mv, value: assets, data }, { dryRun });
      return out({ ...strip(r), termId, curveId: curveId.toString(), receiver: account, expectedShares: shares.toString(), minShares: minShares.toString(), gasRefill: gas });
    }

    case "withdraw": {
      const rec = await need("positions");
      const termId = termArg();
      const curveId = await curveOf();
      const max = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "maxRedeem", args: [account, termId, curveId] });
      const shares = bool(args, "all") ? max : (uintFlag(args, "shares") ?? fail("missing_argument", "--shares <wei> or --all"));
      if (shares === 0n) fail("no_shares", `${account} has no redeemable shares in ${termId} (curve ${curveId})`);
      if (shares > max) fail("too_many_shares", `${account} can redeem at most ${max} shares`);
      const gas = await gasFirst();
      const [assetsOut] = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "previewRedeem", args: [termId, curveId, shares] });
      const minAssets = withSlippage(assetsOut);
      const data = encode("redeem", [account, termId, curveId, shares, minAssets]);
      const r = await runGrant(client, net, rec.grant, agent, { target: mv, value: 0n, data }, { dryRun });
      return out({ ...strip(r), termId, curveId: curveId.toString(), shares: shares.toString(), expectedAssets: formatEther(assetsOut), minAssets: formatEther(minAssets), receiver: account, gasRefill: gas });
    }

    case "create-atoms": {
      const rec = await need("create");
      const atoms: Hex[] = [
        ...multiFlag("atom").map((a) => stringToHex(a)),
        ...multiFlag("atom-hex").map((h) => (isHex(h) && h.length > 2 ? (h as Hex) : fail("bad_argument", `bad --atom-hex ${h}`))),
      ];
      if (!atoms.length) fail("missing_argument", "--atom <data> (repeatable)");
      if (new Set(atoms.map((a) => a.toLowerCase())).size !== atoms.length) fail("bad_argument", "the same atom is listed twice");
      const { createFor, creator, extra } = creationPlan(rec, "createAtomsFor");
      const cost = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getAtomCost" });
      const ids: Hex[] = [];
      for (const a of atoms) {
        const id = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "calculateAtomId", args: [a] });
        if (await termExists(id)) fail("atom_exists", `atom ${id} already exists — deposit into it instead`, { termId: id });
        ids.push(id);
      }
      const assets = atoms.map(() => cost + extra);
      const value = assets.reduce((x, y) => x + y, 0n);
      const gas = await gasFirst();
      await assertFunds(rec, value);
      const data = createFor ? encode("createAtomsFor", [account, atoms, assets]) : encode("createAtoms", [atoms, assets]);
      const r = await runGrant(client, net, rec.grant, agent, { target: mv, value, data }, { dryRun });
      return out({ ...strip(r), termIds: ids, created: await verifyCreated(ids), creator, costEach: formatEther(cost), gasRefill: gas });
    }

    case "create-triples": {
      const rec = await need("create");
      const triples = multiFlag("triple").map((t) => {
        const parts = t.split(",").map((x) => x.trim());
        if (parts.length !== 3 || !parts.every((p) => isHex(p) && p.length === 66)) fail("bad_argument", `--triple must be <subjectId>,<predicateId>,<objectId> (bytes32), got "${t}"`);
        return parts as [Hex, Hex, Hex];
      });
      if (!triples.length) fail("missing_argument", "--triple <s>,<p>,<o> (repeatable)");
      const { createFor, creator, extra } = creationPlan(rec, "createTriplesFor");
      const cost = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getTripleCost" });
      const ids: Hex[] = [];
      for (const [s, p, o] of triples) {
        for (const t of [s, p, o]) if (!(await termExists(t))) fail("term_not_found", `term ${t} does not exist — create it first`);
        const id = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "calculateTripleId", args: [s, p, o] });
        if (await termExists(id)) fail("triple_exists", `triple ${id} already exists — deposit into it instead`, { termId: id });
        if (ids.includes(id)) fail("bad_argument", "the same triple is listed twice");
        ids.push(id);
      }
      const assets = triples.map(() => cost + extra);
      const value = assets.reduce((x, y) => x + y, 0n);
      const gas = await gasFirst();
      await assertFunds(rec, value);
      const cols = [0, 1, 2].map((i) => triples.map((t) => t[i]!));
      const data = createFor
        ? encode("createTriplesFor", [account, cols[0], cols[1], cols[2], assets])
        : encode("createTriples", [cols[0], cols[1], cols[2], assets]);
      const r = await runGrant(client, net, rec.grant, agent, { target: mv, value, data }, { dryRun });
      return out({ ...strip(r), termIds: ids, created: await verifyCreated(ids), creator, costEach: formatEther(cost), gasRefill: gas });
    }

    case "fund": {
      const toArg = str(args, "to") ?? "smart-account";
      if (toArg !== "smart-account" && toArg !== "agent") fail("bad_argument", "--to smart-account|agent");
      const purpose: BudgetPurpose = toArg === "agent" ? "gas" : "smart-account";
      const budget =
        loadBudget(net.chainId, account, purpose) ??
        fail("no_budget", `no ERC-7715 ${purpose} budget for ${account} on ${net.name} — the user can grant one on the setup page, or transfer TRUST`);
      let to: Address;
      if (purpose === "gas") to = agent;
      else {
        // Recompute the smart account from the owner and check it on-chain: never trust a file for the payee.
        const sa = await hybridAccount(client, account);
        if ((await accountKind(client, sa.address)) !== "hybrid") fail("no_smart_account", `no deployed smart account for ${account}`);
        const owner = await client.readContract({ address: sa.address, abi: deleGatorAbi, functionName: "owner" });
        if (getAddress(owner) !== account) fail("no_smart_account", `smart account ${sa.address} is owned by ${owner}`);
        to = sa.address;
      }
      if (budget.payee.toLowerCase() !== to.toLowerCase()) fail("payee_not_allowed", `this budget only pays ${budget.payee}`);
      const amount = parseTrust(str(args, "amount") ?? fail("missing_argument", "--amount <TRUST>"), "--amount");
      if (amount === 0n) fail("bad_argument", "--amount must be greater than 0");
      const call = { target: to, value: amount, data: "0x" as Hex };
      const sim = await simulateRedeem(client, agent, budget.context, call);
      if (sim) fail("simulation_failed", sim, { budget: purpose, to });
      if (dryRun) return out({ status: "simulated", chain: net.name, to, amount: fmt(amount), source: `7715 ${purpose} budget` });
      const r = await sendRedeem(client, net, budget.context, call);
      if (r.status !== "success") fail("reverted", `transaction reverted: ${r.hash}`);
      return out({ status: "success", chain: net.name, tx: r.hash, explorer: `${net.explorer}/tx/${r.hash}`, to, amount: fmt(amount), source: `7715 ${purpose} budget` });
    }

    case "refill-gas": {
      // Explicit refill: no automatic refill first (it would draw on the same allowance).
      const rec = await need("gas");
      const amount = parseTrust(str(args, "amount") ?? fail("missing_argument", "--amount <TRUST>"), "--amount");
      if (amount === 0n) fail("bad_argument", "--amount must be greater than 0");
      const r = await runGrant(client, net, rec.grant, agent, { target: agent, value: amount, data: "0x" }, { dryRun });
      return out({ ...strip(r), to: agent, amount: fmt(amount) });
    }

    default:
      fail("bad_command", "commands: deposit | withdraw | create-atoms | create-triples | fund | refill-gas");
  }
});

/** MultiVault calldata. Function names and argument shapes come from this file only. */
function encode(fn: string, args: unknown[]): Hex {
  return encodeFunctionData({ abi: multiVaultAbi, functionName: fn as any, args: args as any });
}

/** Drop the raw receipt from the printed result (logs are large); keep the essentials. */
function strip(r: any) {
  if (!r?.receipt) return r;
  const { receipt, ...rest } = r;
  return { ...rest, blockNumber: receipt.blockNumber?.toString(), logs: receipt.logs?.length ?? 0 };
}
