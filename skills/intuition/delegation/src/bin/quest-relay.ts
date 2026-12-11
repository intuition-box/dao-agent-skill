/**
 * Quest: pass voices the member carries on to their delegates — with the member's yes — or record their no.
 *
 *   node delegation/run.mjs quest-relay --chain testnet --voice 0x<hash> [--voice …] [--dry-run]
 *   node delegation/run.mjs quest-relay --chain testnet --all-new [--dry-run]
 *   node delegation/run.mjs quest-relay --chain testnet --decline --voice 0x<hash> [--voice …]
 *   node delegation/run.mjs quest-relay --chain testnet --revoke  --voice 0x<hash> [--voice …] [--dry-run]
 *   common: [--account 0x<member wallet>] [--quest-url <url>]
 *
 * A voice is relayed the way "Pass on to my delegates" does it in the Quest profile: to ALL the member's
 * delegates, each at their share of the voice's cap; relays of that voice that no longer match are revoked.
 * There is no `--to`: a relay to one chosen delegate, or at another cap, is not what the profile would keep
 * (the member's delegates themselves are set in their profile, or with `quest-delegate`).
 *
 * The agent key signs each relay for the member's delegation account (it must be one of its signers), the
 * signature is checked against the account, then the Quest publisher pins and publishes it. `--dry-run`
 * prints what would be signed, decoded from the delegations themselves, and signs nothing.
 * `--decline` only writes the member's no in the local memory. `--revoke` disables the member's relays of a
 * voice on chain (one user operation each, signed and sent by the agent key) and remembers a no.
 */
import { formatEther, isHex, size, type Hex } from "viem";
import { publicClient } from "../core/client.js";
import { ActionRequired, bool, chainFlag, fail, main, multiFlag, out, parseArgs } from "../core/cli.js";
import { delegationTypedDataJson } from "../core/delegation.js";
import { resolveNetwork } from "../core/networks.js";
import { agentSignTypedData, agentWalletClient } from "../core/ows.js";
import { describeRelay, planRelay, publicationOf, PublishStopped, revokeOne, signAndPublish, type PlannedRelay, type RelayDeps, type RelayResult, type RevokeResult } from "../core/quest-relay.js";
import { REVOCATION_GAS, type AgentSend } from "../core/quest-signer.js";
import { questSite, signerStep } from "../core/quest-site.js";
import { delegatesKey, delegatesView, readVoiceState, rememberAnswer, rememberSeen, voiceView } from "../core/quest-state.js";
import { decodeEnforcerTerms } from "../core/quest-voice.js";
import { QuestError } from "../core/quest.js";
import { questWallet } from "../core/setup-code.js";
import { loadAgentConfig, loadVoices, saveVoices } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const site = questSite(args, net, wallet);
  const dryRun = bool(args, "dry-run");
  const decline = bool(args, "decline");
  const revoke = bool(args, "revoke");
  if (decline && revoke) fail("bad_argument", "--decline and --revoke cannot be combined (--revoke already remembers a no)");
  if (args.flags.to !== undefined) fail("bad_argument", "there is no --to: a voice is relayed to all the member's delegates at their shares, as their Quest profile does. To relay to someone, the member first makes them a delegate: in their profile, or by naming them to the agent (quest-delegate)");
  const asked = multiFlag("voice").map((v) => {
    if (!isHex(v) || size(v) !== 32) fail("bad_argument", `--voice must be a delegation hash (0x + 64 hex), got "${v}"`);
    return v.toLowerCase() as Hex;
  });
  const allNew = bool(args, "all-new");
  if (asked.length === 0 && !allNew) fail("missing_argument", "name the voices: --voice 0x<hash> (repeatable; hashes come from quest-voices) or --all-new");

  const client = publicClient(net);
  try {
    const state = await readVoiceState(net, client, wallet, agent);
    const at = new Date().toISOString();
    let memory = rememberSeen(loadVoices(net.chainId, wallet), state.voices, at);
    const views = new Map(state.voices.map((v) => [v.hash.toLowerCase(), { voice: v, view: voiceView(state, v, memory) }]));
    const delegatesNow = delegatesKey(state.shares);
    const pick = (keep: (v: { view: ReturnType<typeof voiceView> }) => boolean) => (allNew ? [...new Set([...asked, ...[...views].filter(([, v]) => v.view.isNew && keep(v)).map(([k]) => k as Hex)])] : [...new Set(asked)]);
    const need = (hash: Hex) => views.get(hash) ?? fail("voice_not_found", `${hash} is not a voice the member carries now (revoked, expired, or never delegated to ${wallet}): run quest-voices for the current list`);

    // ── the member said no ──
    if (decline) {
      const targets = pick(() => true).map(need);
      for (const t of targets) memory = rememberAnswer(memory, t.voice, "declined", delegatesNow, at);
      saveVoices(net.chainId, wallet, memory);
      return out({
        status: "ok",
        action: "declined",
        chain: net.name,
        wallet,
        declined: targets.map((t) => ({ voice: t.voice.hash, voiceOf: t.voice.owner, from: t.voice.from, declinedAt: at })),
        next: "remembered: these voices are not asked about again unless the member's delegates change. Nothing was signed or sent. Relays already made of them are untouched (quest-relay --revoke ends those)",
      });
    }

    const blocked = () => {
      const b = state.block!;
      return new ActionRequired(b.code, b.reason, { chain: net.name, wallet, questUrl: site.questUrl, next: b.code === "signer_required" ? signerStep(site.questUrl, agent) : `${b.reason}. Nothing was signed` });
    };
    const send: AgentSend = async (call) => {
      const w = agentWalletClient(net);
      const hash = await w.client.sendTransaction({ account: w.client.account!, chain: net.chain, ...call });
      const receipt = await client.waitForTransactionReceipt({ hash });
      return { hash, status: receipt.status, logs: receipt.logs };
    };
    const deps: RelayDeps = { net, client, sign: (json) => agentSignTypedData(net, json), send, origin: site.origin };
    const gasFor = async (count: number) => {
      if (count === 0) return;
      const [price, balance] = await Promise.all([client.getGasPrice(), client.getBalance({ address: agent })]);
      const needed = REVOCATION_GAS * price * BigInt(count);
      if (balance < needed) throw new ActionRequired("agent_gas_low", `revoking ${count} relay(s) costs the agent up to ${formatEther(needed)} TRUST of gas; it holds ${formatEther(balance)}`, { agent, needed: formatEther(needed), balance: formatEther(balance), next: `the member sends at least ${formatEther(needed - balance)} TRUST to the agent ${agent} on ${net.name} (or refill-gas), then run the command again. Nothing was signed` });
    };

    // ── end the member's relays of a voice ──
    if (revoke) {
      const targets = [...new Set(asked)];
      if (targets.length === 0) fail("missing_argument", "--revoke needs --voice 0x<hash>");
      const relays = state.relays.filter((r) => targets.includes(r.parent.toLowerCase() as Hex));
      const none = targets.filter((t) => !relays.some((r) => r.parent.toLowerCase() === t));
      if (none.length) fail("nothing_to_revoke", `the member has no live relay of ${none.join(", ")}`);
      const listed = relays.map((r) => ({ relay: r.hash, voice: r.parent, to: r.delegate, capPerQuest: formatEther(r.cap) }));
      if (dryRun) return out({ status: "ok", action: "revoke", dryRun: true, chain: net.name, wallet, canSign: state.block === null, ...(state.block ? { blockedBy: state.block.code } : {}), wouldRevoke: listed, cost: `up to ${formatEther(REVOCATION_GAS * (await client.getGasPrice()) * BigInt(relays.length))} TRUST of gas, paid by the agent`, next: "nothing was signed. Without --dry-run each relay is disabled by one user operation of the delegation account, signed and sent by the agent key" });
      if (state.block) throw blocked();
      await gasFor(relays.length);
      const revoked: RevokeResult[] = [];
      for (const r of relays) revoked.push(await revokeOne(deps, state, r));
      for (const t of targets) {
        const v = views.get(t);
        if (v) memory = rememberAnswer(memory, v.voice, "declined", delegatesNow, at);
      }
      saveVoices(net.chainId, wallet, memory);
      return out({ status: "ok", action: "revoked", chain: net.name, wallet, revoked, next: "the delegates can no longer cast these voices through the member; the member still carries them. They are not asked about again unless the member's delegates change" });
    }

    // ── the member said yes ──
    const targets = pick((v) => v.view.canRelay && v.view.wouldSign.length > 0).map(need);
    if (targets.length === 0) return out({ status: "ok", action: "relay", chain: net.name, wallet, relayed: [], revoked: [], next: "no new voice to relay" });
    const cannot = targets.filter((t) => !t.view.canRelay);
    if (cannot.length) fail("cannot_relay", cannot.map((t) => `${t.voice.hash}: ${t.view.cannotRelay!.detail}`).join("; "), { voices: cannot.map((t) => ({ voice: t.voice.hash, ...t.view.cannotRelay })) });

    const work: { t: (typeof targets)[number]; planned: PlannedRelay[]; revokes: (typeof state.relays)[number][] }[] = [];
    for (const t of targets) {
      const plan = state.plans.get(t.voice.hash.toLowerCase())!;
      const planned: PlannedRelay[] = [];
      for (const item of plan.sign) planned.push(await planRelay(state, t.voice, item));
      work.push({ t, planned, revokes: plan.revoke });
    }
    const signCount = work.reduce((n, w) => n + w.planned.length, 0);
    const revokeCount = work.reduce((n, w) => n + w.revokes.length, 0);

    if (dryRun) {
      return out({
        status: "ok",
        action: "relay",
        dryRun: true,
        chain: net.name,
        wallet,
        canSign: state.block === null,
        ...(state.block ? { blockedBy: state.block.code, reason: state.block.reason } : {}),
        delegates: delegatesView(state).map((d) => ({ wallet: d.wallet, share: d.share })),
        wouldSign: work.flatMap((w) =>
          w.planned.map((p) => ({
            ...describeRelay(state, p),
            /** The delegation itself, as the agent key would sign it on the DelegationManager's domain (the salt is drawn anew at signing). */
            delegation: { delegate: p.unsigned.delegate, delegator: p.unsigned.delegator, authority: p.unsigned.authority, caveats: p.unsigned.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, decoded: decodeEnforcerTerms(c.terms) })) },
            typedData: JSON.parse(delegationTypedDataJson(p.unsigned, net.chainId)),
          })),
        ),
        wouldRevoke: work.flatMap((w) => w.revokes.map((r) => ({ relay: r.hash, voice: r.parent, to: r.delegate, capPerQuest: formatEther(r.cap), why: "it no longer matches the member's delegates or shares" }))),
        wouldPublish: { through: `${site.origin}/resources/publish-delegation`, as: `(relay, delegates to, the delegate's wallet)`, cost: "none for the member or the agent: the Quest publisher pays" },
        cost: revokeCount ? `signing is free; ${revokeCount} revocation(s) cost the agent up to ${formatEther(REVOCATION_GAS * (await client.getGasPrice()) * BigInt(revokeCount))} TRUST of gas` : "none: a relay is a signature, nothing is sent on chain by the agent",
        alreadyUpToDate: work.filter((w) => w.planned.length === 0 && w.revokes.length === 0).map((w) => w.t.voice.hash),
        next: signCount + revokeCount === 0 ? "nothing to sign: these voices are already passed on to the member's delegates" : "nothing was signed. Read this back to the member in plain words (whose voice, to whom, up to how much per quest); with their yes run the same command without --dry-run",
      });
    }

    if (signCount + revokeCount > 0 && state.block) throw blocked();
    await gasFor(revokeCount);
    const relayed: RelayResult[] = [];
    const revoked: RevokeResult[] = [];
    try {
      for (const w of work) {
        // as the profile does: what is outdated stops first, then the new relays are signed
        for (const r of w.revokes) revoked.push(await revokeOne(deps, state, r));
        for (const p of w.planned) relayed.push(await signAndPublish(deps, state, p));
        memory = rememberAnswer(memory, w.t.voice, "relayed", delegatesNow, at);
        saveVoices(net.chainId, wallet, memory);
      }
    } catch (e) {
      saveVoices(net.chainId, wallet, memory);
      if (!(e instanceof PublishStopped)) throw e;
      const done = { relayed, revoked };
      const what = { voice: e.planned.voice.hash, to: e.planned.item.delegate, relay: e.relay.hash };
      if (e.outcome.kind === "refused") fail("publish_refused", `the Quest publisher refused the relay of ${what.voice} to ${what.to}: ${e.outcome.message}`, { ...what, httpStatus: e.outcome.status, ...(e.outcome.refusal !== undefined ? { refusal: e.outcome.refusal } : {}), ...done, next: "the relay is signed but not published, so no delegate can use it. Tell the member what the publisher answered; do not try to publish it another way" });
      throw new ActionRequired("publish_unavailable", `the relay of ${what.voice} to ${what.to} is signed but the Quest publisher did not publish it: ${e.message}`, {
        ...what,
        ...done,
        signedKept: true,
        publication: publicationOf(state, net.chainId, e.planned, e.relay),
        next:
          `until it is published the delegate cannot use it. What the member can do: (1) try again later — run the same command; the signature is kept and nothing is signed twice; ` +
          `(2) pass the voice on themselves from their Quest profile (${site.questUrl}, "Pass on to my delegates"); ` +
          `(3) publish it as their own wallet: pin publication.thing following reference/schemas.md (this needs their pinning configuration; without it stop with pinning_configuration_required), then create the atom and the claim publication.claim with the delegated create-atoms / create-triples so that the member's wallet is its creator — a claim created by the agent's wallet is not recognised. Never ask for or invent a pinning key`,
      });
    }
    out({
      status: "ok",
      action: "relayed",
      chain: net.name,
      wallet,
      relayed,
      revoked,
      alreadyUpToDate: work.filter((w) => w.planned.length === 0 && w.revokes.length === 0).map((w) => w.t.voice.hash),
      next: relayed.length + revoked.length === 0 ? "these voices were already passed on to the member's delegates: nothing was signed" : "tell the member in one sentence whose voice went to which delegate and up to how much per quest. The indexer may take a moment before quest-voices shows it",
    });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});
