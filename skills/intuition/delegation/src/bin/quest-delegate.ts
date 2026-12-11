/**
 * Quest: choose the member's delegates for them — on their explicit instruction — or remove them all.
 *
 *   node delegation/run.mjs quest-delegate --chain testnet --cap <TRUST per quest> --to 0x<address>=<share%> [--to …] [--dry-run]
 *   node delegation/run.mjs quest-delegate --chain testnet --none [--dry-run]
 *   common: [--account 0x<member wallet>] [--quest-url <url>]
 *
 * What is given is the member's WHOLE allocation, as "My delegates" → Save in their Quest profile: a total
 * per quest and one share per delegate (the shares add up to 100; a delegate's cap is total × share), for
 * every quest, with no expiry. A live delegation that already gives exactly that is left alone; one whose
 * cap changed, or whose delegate is no longer listed, is revoked (one user operation of the delegation
 * account each, signed and sent by the agent key, which pays the gas); each new one is signed by the agent
 * key for the member's delegation account, checked against the account, and published by the Quest
 * publisher. Running it again with the allocation in place does nothing.
 *
 * `--dry-run` prints what would be signed (decoded from the delegations themselves), published and revoked,
 * and signs nothing. `--none` removes every delegation of the member's own voice.
 * The relays of carried voices are not touched: the result names those that no longer match (`relays`).
 */
import { formatEther, getAddress } from "viem";
import { publicClient } from "../core/client.js";
import { ActionRequired, bool, chainFlag, fail, main, multiFlag, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { delegationTypedDataJson } from "../core/delegation.js";
import { resolveNetwork } from "../core/networks.js";
import { agentSignTypedData, agentWalletClient } from "../core/ows.js";
import { DelegationPublishStopped, applyAllocation, describeCurrent, describeDelegation, parseTo, planAllocation, publisherAnswers, type Allocation, type AllocationDone, type AllocationPlan, type DelegateDeps } from "../core/quest-delegate.js";
import { REVOCATION_GAS, type AgentSend } from "../core/quest-signer.js";
import { questSite, signerStep } from "../core/quest-site.js";
import { readVoiceState } from "../core/quest-state.js";
import { capOf, decodeEnforcerTerms } from "../core/quest-voice.js";
import { QuestError } from "../core/quest.js";
import { questWallet } from "../core/setup-code.js";
import { loadAgentConfig } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const site = questSite(args, net, wallet);
  const dryRun = bool(args, "dry-run");
  const none = bool(args, "none");
  const to = multiFlag("to");
  const capFlag = str(args, "cap");
  if (args.flags.to === true || args.flags.cap === true) fail("bad_argument", "--to and --cap each take a value: --cap <TRUST per quest> --to 0x<address>=<share in percent>");
  if (none && (to.length > 0 || capFlag !== undefined)) fail("bad_argument", "--none removes every delegation: it cannot be combined with --to or --cap");
  if (!none && to.length === 0) fail("missing_argument", "name the delegates: --to 0x<address>=<share in percent> (repeatable, the shares add up to 100) with --cap <TRUST per quest>; or --none to remove every delegation");
  if (!none && capFlag === undefined) fail("missing_argument", "--cap <TRUST per quest> is the total the delegates may deposit per quest, split between them by their shares");

  const client = publicClient(net);
  try {
    const allocation: Allocation = none ? { total: 0n, delegates: [] } : { total: parseTrust(capFlag!, "--cap"), delegates: to.map(parseTo) };
    const state = await readVoiceState(net, client, wallet, agent);
    const send: AgentSend = async (call) => {
      const w = agentWalletClient(net);
      const hash = await w.client.sendTransaction({ account: w.client.account!, chain: net.chain, ...call });
      const receipt = await client.waitForTransactionReceipt({ hash });
      return { hash, status: receipt.status, logs: receipt.logs };
    };
    const deps: DelegateDeps = { net, client, sign: (json) => agentSignTypedData(net, json), send, origin: site.origin };
    const plan = await planAllocation(deps, state, allocation);

    const account = state.active.kind === "ambiguous" ? null : state.active.manager.address;
    const asked = none
      ? { delegates: [] }
      : { totalPerQuest: formatEther(allocation.total), delegates: allocation.delegates.map((d) => ({ wallet: d.delegate, share: d.percent, capPerQuest: formatEther(capOf(allocation.total, d.percent)) })) };
    const base = { chain: net.name, wallet, delegationAccount: account, asked };
    const kept = plan.kept.map((k) => ({ ...describeCurrent(state, k.current), share: k.percent }));
    const relays = relaysView(net.name, plan, none);
    const revokeCount = plan.revoke.length;
    const gasPrice = revokeCount ? await client.getGasPrice() : 0n;
    const gasNeeded = REVOCATION_GAS * gasPrice * BigInt(revokeCount);

    if (revokeCount + plan.sign.length === 0) {
      return out({ status: "ok", action: "unchanged", ...(dryRun ? { dryRun: true } : {}), ...base, delegates: kept, relays, next: none ? "the member has no delegation of their own voice: nothing to remove, nothing was signed" : "this allocation is already in place: nothing was signed or sent" });
    }

    if (dryRun) {
      return out({
        status: "ok",
        action: none ? "remove" : "delegate",
        dryRun: true,
        ...base,
        canSign: state.block === null,
        ...(state.block ? { blockedBy: state.block.code, reason: state.block.reason } : {}),
        current: plan.current.map((c) => describeCurrent(state, c)),
        wouldKeep: kept,
        wouldRevoke: plan.revoke.map((c) => ({ ...describeCurrent(state, c), why: allocation.delegates.some((d) => d.delegate === getAddress(c.delegate)) ? "its cap or quests are not what is asked now: a signed delegation cannot change, it is replaced" : "its delegate is no longer listed" })),
        wouldSign: plan.sign.map((p) => ({
          ...describeDelegation(state, p),
          /** The delegation itself, as the agent key would sign it on the DelegationManager's domain (the salt is drawn anew at signing). */
          delegation: { delegate: p.unsigned.delegate, delegator: p.unsigned.delegator, authority: p.unsigned.authority, caveats: p.unsigned.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, decoded: decodeEnforcerTerms(c.terms) })) },
          typedData: JSON.parse(delegationTypedDataJson(p.unsigned, net.chainId)),
        })),
        wouldPublish: plan.sign.length ? { through: `${site.origin}/resources/publish-delegation`, payload: { type: "quest-delegation", version: 2, chainId: net.chainId, kind: "delegation", from: wallet, to: plan.sign.map((p) => p.to) }, as: "(delegation, delegates to, the delegate's wallet)", cost: "none for the member or the agent: the Quest publisher pays" } : null,
        wouldUnpublish: revokeCount ? { through: `${site.origin}/resources/unpublish-delegations`, claims: plan.revoke.flatMap((c) => (c.tripleId ? [c.tripleId] : [])) } : null,
        order: "revocations first, then each new delegation is signed and published (the order of the profile's Save)",
        cost: revokeCount ? `signing is free; ${revokeCount} revocation(s) cost the agent up to ${formatEther(gasNeeded)} TRUST of gas` : "none: a delegation is a signature, nothing is sent on chain by the agent",
        relays,
        next: "nothing was signed. Read this back to the member in plain words — who gets which share and up to how much per quest, and which delegations stop — and ask ONE confirmation; with their yes run the same command without --dry-run",
      });
    }

    if (state.block) {
      const b = state.block;
      throw new ActionRequired(b.code, b.reason, { chain: net.name, wallet, questUrl: site.questUrl, next: b.code === "signer_required" ? signerStep(site.questUrl, agent).replace("then run quest-delegation again", "then run the same command again") : `${b.reason}. Nothing was signed` });
    }
    if (revokeCount) {
      const balance = await client.getBalance({ address: agent });
      if (balance < gasNeeded) throw new ActionRequired("agent_gas_low", `revoking ${revokeCount} delegation(s) costs the agent up to ${formatEther(gasNeeded)} TRUST of gas; it holds ${formatEther(balance)}`, { agent, needed: formatEther(gasNeeded), balance: formatEther(balance), next: `the member sends at least ${formatEther(gasNeeded - balance)} TRUST to the agent ${agent} on ${net.name} (or refill-gas), then run the command again. Nothing was signed` });
    }
    // a new delegation is only worth something published: nothing is revoked or signed while the publisher cannot be reached
    if (plan.sign.length && !(await publisherAnswers(site.origin))) {
      throw new ActionRequired("publish_unavailable", `the Quest publisher at ${site.origin} cannot be reached`, { ...base, next: `nothing was signed or revoked. Try again later, or the member saves their delegates themselves in their Quest profile (${site.questUrl})` });
    }

    const done: AllocationDone = { revoked: [], unpublishAsked: false, signed: [] };
    try {
      await applyAllocation(deps, state, plan, done);
    } catch (e) {
      const left = { revoke: plan.revoke.length - done.revoked.length, sign: plan.sign.length - done.signed.length };
      if (e instanceof DelegationPublishStopped) {
        const what = { to: e.planned.to, delegation: e.delegation.hash };
        if (e.outcome.kind === "refused") fail("publish_refused", `the Quest publisher refused the delegation to ${what.to}: ${e.outcome.message}`, { ...what, httpStatus: e.outcome.status, ...(e.outcome.refusal !== undefined ? { refusal: e.outcome.refusal } : {}), ...done, left, next: "the delegation is signed but not published, so the delegate cannot use it and the profile does not show it. Tell the member what the publisher answered and what did land (revoked, signed); do not try to publish it another way" });
        throw new ActionRequired("publish_unavailable", `the delegation to ${what.to} is signed but the Quest publisher did not publish it: ${e.message}`, { ...what, ...done, left, signedKept: true, next: `tell the member what landed (revoked, signed) and what is left. Run the same command again later: the signature is kept, nothing is signed twice, and only the steps left are done. Or the member saves their delegates themselves in their Quest profile (${site.questUrl})` });
      }
      if (e instanceof QuestError) fail(e.code, e.message, { ...done, left, next: done.revoked.length + done.signed.length ? "it stopped midway: tell the member what landed (revoked, signed). Running the same command again does only the steps left" : "nothing was signed or sent" });
      throw e;
    }
    out({
      status: "ok",
      action: none ? "removed" : "delegated",
      ...base,
      delegates: [...kept.map((k) => ({ ...k, state: "kept" })), ...done.signed.map((s) => ({ delegation: s.delegation, to: s.to, capPerQuest: s.capPerQuest, domain: "every quest", share: s.share, state: "signed" }))],
      signed: done.signed,
      revoked: done.revoked,
      unpublishAsked: done.unpublishAsked,
      relays,
      next:
        (none ? "tell the member in one sentence that nobody votes with their voice any more. " : "tell the member in one sentence who now votes with their voice, at which share and up to how much per quest. ") +
        "The indexer may take a moment before their Quest profile and quest-voices show it" +
        (relays.outdated.length ? `. Then: ${relays.next}` : ""),
    });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});

/** The carried voices whose relays no longer match once the plan is in place, and what to ask the member. */
function relaysView(chain: string, plan: AllocationPlan, none: boolean) {
  const outdated = plan.relays;
  const flags = outdated.map((r) => `--voice ${r.voice}`).join(" ");
  const untouched = "this command never signs or revokes a relay";
  return {
    /** Voices the member carries and already passed on, whose relays do not match the delegates asked for. Empty: say nothing. */
    outdated,
    next:
      outdated.length === 0
        ? `no relay of a carried voice is affected (${untouched})`
        : none
          ? `the member still relays ${outdated.length} carried voice(s) to the delegates they had: those relays stay live (${untouched}). Tell them in one sentence and ask ONE question — whether to end them; on yes: quest-relay --chain ${chain} --revoke ${flags}`
          : `${outdated.length} voice(s) the member carries are still relayed at their former delegates and shares — a delegate removed here keeps a relay until it is revoked (${untouched}). Tell them in one sentence and ask ONE question — whether to bring the relays up to date; on yes: quest-relay --chain ${chain} ${flags} (--dry-run first)`,
  };
}
