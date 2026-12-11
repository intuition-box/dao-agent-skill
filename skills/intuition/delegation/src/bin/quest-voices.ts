/**
 * Quest: the voices the member carries, and which of them are new — the check to run once at the start of
 * every interaction with a member who has a Quest setup.
 *
 *   node delegation/run.mjs quest-voices --chain testnet [--account 0x<member wallet>] [--quest-url <url>]
 *
 * Read-only on the chain and the graph (it only updates the local memory of what was seen). Lists:
 *  - `voices`: every delegation and relay published to the member's wallet that verifies as the Quest app
 *    verifies it (published by its signer or the Quest publisher, genuine accounts, signature accepted, chain
 *    rebuilt and not revoked, not expired), with who delegated, since when, the limits, whether and to whom
 *    the member already relayed it, whether it can be relayed, and `isNew`;
 *  - `delegates`: the member's own delegates with their shares — a relay goes to those, at the same split;
 *  - `signer`: whether the agent key can sign a relay now.
 * It works when the agent key is not a signer: `next` then says that relaying needs the signer step.
 */
import { getAddress } from "viem";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, out, parseArgs } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { questSite, signerStep } from "../core/quest-site.js";
import { delegatesView, readVoiceState, rememberSeen, signerView, voiceView } from "../core/quest-state.js";
import { QuestError } from "../core/quest.js";
import { questWallet } from "../core/setup-code.js";
import { loadAgentConfig, loadVoices, saveVoices } from "../core/store.js";

const names = (list: string[]) => (list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`);

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const site = questSite(args, net, wallet);
  try {
    const state = await readVoiceState(net, publicClient(net), wallet, agent);
    const at = new Date().toISOString();
    const memory = rememberSeen(loadVoices(net.chainId, wallet), state.voices, at);
    saveVoices(net.chainId, wallet, memory);

    const voices = state.voices.map((v) => voiceView(state, v, memory));
    const fresh = voices.filter((v) => v.isNew);
    const relayable = fresh.filter((v) => v.canRelay && v.wouldSign.length > 0);
    const stuck = fresh.filter((v) => !relayable.includes(v));
    /** Said yes to, relayed, and since then the member's delegates or shares moved: the relays no longer match. */
    const outdated = voices.filter((v) => !v.isNew && v.answer === "relayed" && v.relayState === "partial" && v.canRelay);
    const delegates = delegatesView(state);
    const to = names(delegates.map((d) => `${d.wallet} (${d.share} %)`));
    const flags = (list: typeof voices) => list.map((v) => `--voice ${v.hash}`).join(" ");

    const parts: string[] = [];
    if (fresh.length === 0 && outdated.length === 0) parts.push("nothing new: say nothing about voices and continue with what the member asked");
    if (relayable.length) {
      parts.push(
        `${relayable.length} new voice(s) the member carries, from ${names([...new Set(relayable.map((v) => getAddress(v.from)))])}: tell the member who delegated to them and ask ONE question — whether to relay ${relayable.length === 1 ? "it" : "them"} to their delegates ${to}. ` +
          (state.block === null
            ? `On yes: quest-relay --chain ${net.name} ${flags(relayable)} (add --dry-run first to read back what will be signed). `
            : state.block.code === "signer_required"
              ? `Relaying needs one step first — ${signerStep(site.questUrl, agent)}. `
              : `Relaying is not possible yet: ${state.block.reason}. `) +
          `On no: quest-relay --chain ${net.name} --decline ${flags(relayable)}. Never relay without a yes`,
      );
    }
    if (stuck.length) {
      parts.push(
        `${stuck.length} new voice(s) that cannot be relayed now (${[...new Set(stuck.map((v) => v.cannotRelay?.reason ?? "nothing to sign"))].join(", ")}): tell the member once who delegated to them and why it is not passed on (voices[].cannotRelay.detail), then record that they were told: quest-relay --chain ${net.name} --decline ${flags(stuck)}`,
      );
    }
    if (outdated.length) {
      parts.push(
        `${outdated.length} voice(s) the member already said yes to are no longer passed on as their delegates now stand (their delegates or shares changed): tell them in one sentence and ask whether to bring the relays up to date — on yes: quest-relay --chain ${net.name} ${flags(outdated)}`,
      );
    }
    if (fresh.length || outdated.length) parts.push("then continue with what the member asked");

    out({
      status: "ok",
      chain: net.name,
      wallet,
      checkedAt: at,
      questUrl: site.questUrl,
      signer: signerView(state),
      delegates,
      voices,
      /** The voices to tell the member about now. Empty: say nothing. */
      new: fresh.map((v) => v.hash),
      /** Voices relayed with the member's yes whose relays no longer match their delegates. Empty: say nothing. */
      outdated: outdated.map((v) => v.hash),
      ...(state.unusable.length ? { ignored: { count: state.unusable.length, note: "published to this wallet but not valid (unreadable, not published by their signer, revoked, bad signature, …): never shown as voices", faults: Object.entries(state.unusable.reduce<Record<string, number>>((n, u) => ((n[u.fault.kind] = (n[u.fault.kind] ?? 0) + 1), n), {})).map(([kind, count]) => ({ kind, count })) } } : {}),
      next: parts.join(". ") + ".",
    });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});
