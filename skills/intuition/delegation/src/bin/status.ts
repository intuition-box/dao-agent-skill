/**
 * What can the agent do right now? Per account on the chain: path, delegator kind, each delegation
 * (active / revoked / expired), cap used, 7715 budget, agent gas. Quest accounts also show, per scope, the
 * ceiling, the working link, and the limits in force (the tighter of the two), plus a browser handoff
 * that is still waiting for the member (`await-link`).
 *
 *   node delegation/run.mjs status [--chain mainnet] [--account 0x…]
 */
import { formatEther, getAddress, type Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { accountKind, publicClient, supportsCreateFor } from "../core/client.js";
import { main, needAddress, out, parseArgs, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { agentWalletName } from "../core/ows.js";
import { QUEST_SCOPES, currentGrant, listAccounts, loadAgentConfig, loadBudget, loadCeiling, loadCeilingHistory, loadDelegation, loadHandoff, loadHistory, loadLink } from "../core/store.js";
import { handoffAnswers } from "../core/handoff.js";
import { capUsage } from "../core/verify.js";
import { SELECTOR_NAMES } from "../core/describe.js";
import { agentDelegationAccount, ceilingRedeemer, checkAccountOnChain, tighter } from "../core/quest.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(str(args, "chain"));
  const client = publicClient(net);
  const agentCfg = loadAgentConfig();
  const accounts: Address[] = str(args, "account") ? [needAddress(args, "account")] : listAccounts(net.chainId).map((a) => getAddress(a));

  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const rows = [];
  for (const account of accounts) {
    /** Replaced delegations of this scope that were never revoked — still usable on-chain until they expire. */
    const olderValid = async (scope: "positions" | "create" | "gas", current: string) => {
      let n = 0;
      for (const r of loadHistory(net.chainId, account, scope)) {
        if (r.delegationHash.toLowerCase() === current.toLowerCase()) continue;
        if (r.summary.expiresAt !== null && r.summary.expiresAt <= chainNow) continue;
        const off = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [r.delegationHash] });
        if (!off) n++;
      }
      return n;
    };
    const delegations: Record<string, unknown> = {};
    let path: string | null = null;
    let delegator: Address | null = null;
    for (const scope of ["positions", "create", "gas"] as const) {
      const rec = loadDelegation(net.chainId, account, scope);
      if (!rec) continue;
      path = rec.path;
      delegator = rec.delegator;
      const disabled = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [rec.delegationHash] });
      const expired = rec.summary.expiresAt !== null && rec.summary.expiresAt <= chainNow;
      const cap = await capUsage(client, rec);
      delegations[scope] = {
        state: disabled ? "revoked" : expired ? "expired" : "active",
        expiresAt: rec.summary.expiresAt ? new Date(rec.summary.expiresAt * 1000).toISOString() : null,
        cap: cap ? { total: formatEther(cap.capWei), spent: formatEther(cap.spentWei), left: formatEther(cap.capWei - cap.spentWei) } : "none",
        delegate: fromJson(rec.delegation).delegate,
        olderStillValid: await olderValid(scope, rec.delegationHash),
        ...(rec.summary.periodic ? { refill: `${formatEther(BigInt(rec.summary.periodic.amountWei))} TRUST / ${rec.summary.periodic.periodSeconds / 86400} days` } : {}),
      };
    }
    // Quest: ceilings (wallet → agent delegation account) and working links (that account → agent).
    const isOff = (hash: `0x${string}`) => client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [hash] });
    const iso = (t: number | null) => (t !== null ? new Date(t * 1000).toISOString() : null);
    const capView = (c: { capWei: bigint; spentWei: bigint } | null) => (c ? { total: formatEther(c.capWei), spent: formatEther(c.spentWei), left: formatEther(c.capWei > c.spentWei ? c.capWei - c.spentWei : 0n) } : "none");
    const questScopes: Record<string, unknown> = {};
    let questAccount: Address | null = null;
    for (const scope of QUEST_SCOPES) {
      const ceiling = loadCeiling(net.chainId, account, scope);
      if (!ceiling) continue;
      path ??= ceiling.path;
      delegator ??= ceiling.delegator;
      questAccount = ceiling.delegate;
      const cState = (await isOff(ceiling.delegationHash)) ? "revoked" : ceiling.summary.expiresAt !== null && ceiling.summary.expiresAt <= chainNow ? "expired" : "active";
      const cCap = await capUsage(client, ceiling);
      let older = 0;
      for (const r of loadCeilingHistory(net.chainId, account, scope)) {
        if (r.delegationHash.toLowerCase() === ceiling.delegationHash.toLowerCase()) continue;
        if (r.summary.expiresAt !== null && r.summary.expiresAt <= chainNow) continue;
        if (!(await isOff(r.delegationHash))) older++;
      }
      const stored = loadLink(net.chainId, account, scope);
      const link = stored && stored.ceilingHash.toLowerCase() === ceiling.delegationHash.toLowerCase() ? stored : null;
      const lState = !link
        ? null
        : (await isOff(link.delegationHash))
          ? "revoked"
          : link.summary.expiresAt !== null && link.summary.expiresAt <= chainNow
            ? "expired"
            : link.summary.notBefore !== null && link.summary.notBefore >= chainNow
              ? "not yet valid"
              : "active";
      const lCap = link ? await capUsage(client, link) : null;
      const ceilingMethods = ceiling.summary.methods.map((m) => m.split("(")[0]!);
      const linkMethods = link?.summary.methods ? link.summary.methods.map((s) => SELECTOR_NAMES.get(s) ?? s) : null;
      const left = tighter(cCap ? (cCap.capWei > cCap.spentWei ? cCap.capWei - cCap.spentWei : 0n) : null, lCap ? (lCap.capWei > lCap.spentWei ? lCap.capWei - lCap.spentWei : 0n) : null);
      const usable = cState === "active" && lState === "active";
      const cur = currentGrant(net.chainId, account, scope);
      questScopes[scope] = {
        // false when a direct delegation of this scope was signed after the ceiling: the agent then uses that one.
        inUse: cur?.mode === "quest",
        ceiling: {
          state: cState,
          expiresAt: iso(ceiling.summary.expiresAt),
          cap: capView(cCap),
          methods: ceilingMethods,
          redeemer: ceilingRedeemer(fromJson(ceiling.delegation)),
          olderStillValid: older,
        },
        link: link
          ? { state: lState, expiresAt: iso(link.summary.expiresAt), cap: capView(lCap), methods: linkMethods ?? "all of the ceiling's", importedAt: link.createdAt }
          : stored
            ? { state: "stale", note: "the stored link was made for an earlier ceiling — the member pastes the current setup code in their Quest profile and sends a new link code" }
            : null,
        // What the agent can actually do now: both must hold, so the tighter limit of the two applies.
        inForce: {
          state: usable ? "active" : cState !== "active" ? `ceiling ${cState}` : !link ? "link required" : `link ${lState}`,
          methods: linkMethods ?? ceilingMethods,
          capLeft: left === null ? "none" : formatEther(left),
          capSetBy: left === null ? null : lCap && (!cCap || lCap.capWei - lCap.spentWei <= cCap.capWei - cCap.spentWei) ? "link" : "ceiling",
          expiresAt: iso(tighter(ceiling.summary.expiresAt, link?.summary.expiresAt ?? null)),
          expirySetBy:
            ceiling.summary.expiresAt === null && (link?.summary.expiresAt ?? null) === null
              ? null
              : link?.summary.expiresAt != null && (ceiling.summary.expiresAt === null || link.summary.expiresAt <= ceiling.summary.expiresAt)
                ? "link"
                : "ceiling",
        },
      };
    }
    let quest: Record<string, unknown> | null = null;
    if (questAccount) {
      const derived = (await agentDelegationAccount(account)).address;
      const problem = derived.toLowerCase() !== questAccount.toLowerCase() ? { code: "account_mismatch", reason: `the ceilings name ${questAccount}, the wallet's agent delegation account is ${derived}` } : await checkAccountOnChain(client, derived, account);
      // A browser handoff in progress (await-link): the member is setting limits in their Quest profile.
      const handoff = loadHandoff(net.chainId, account);
      const waiting =
        handoff?.state === "waiting"
          ? { state: "waiting", listening: await handoffAnswers(handoff), startedAt: handoff.startedAt, expiresAt: handoff.expiresAt, ...(handoff.lastError ? { lastError: handoff.lastError } : {}), next: "await-link --check" }
          : null;
      quest = { agentDelegationAccount: questAccount, accountState: problem ? problem.code : "deployed, owned by the wallet", ...(waiting ? { handoff: waiting } : {}), scopes: questScopes };
    }

    const budgets: Record<string, unknown> = {};
    for (const purpose of ["smart-account", "gas"] as const) {
      const b = loadBudget(net.chainId, account, purpose);
      if (b) budgets[purpose] = { payee: b.payee, perPeriod: formatEther(BigInt(b.periodAmountWei)), periodDays: b.periodSeconds / 86400, expiry: b.expiry ? new Date(b.expiry * 1000).toISOString() : null };
    }
    rows.push({
      account,
      path,
      delegator,
      delegatorKind: delegator ? await accountKind(client, delegator) : null,
      delegatorBalance: delegator ? formatEther(await client.getBalance({ address: delegator })) : null,
      delegations,
      ...(quest ? { quest } : {}),
      budgets7715: Object.keys(budgets).length ? budgets : null,
    });
  }

  out({
    status: "ok",
    chain: net.name,
    agent: agentCfg ? { owsWallet: agentWalletName(), address: agentCfg.address, gas: formatEther(await client.getBalance({ address: agentCfg.address })) } : null,
    multiVault: { address: net.multiVault, createForSupported: await supportsCreateFor(client, net) },
    accounts: rows,
  });
});
