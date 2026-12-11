/**
 * Quest: what is open for the member right now, and what they have not been told yet — the check to run with
 * `quest-voices` at the start of every interaction, and again, fresh, whenever the member asks what is next,
 * what is new or what there is to do.
 *
 *   node delegation/run.mjs quest-agenda --chain testnet [--account 0x<member wallet>] [--quest-url <url>] [--admins 0x…,0x…]
 *   node delegation/run.mjs quest-agenda --chain testnet [--account 0x…] --told <checkedAt of the read the member was told about>
 *
 * Read-only on the chain and the graph. Lists:
 *  - `open`: the quests whose session is open, soonest to close first, each with its end, the time left and
 *    every entry (title, link, who submitted it, when, the member's own vote, `isNew`);
 *  - `upcoming`, `proposals`: scheduled quests not open yet, and proposals the member can support or oppose;
 *  - `membership`: whether the member's votes enter the result;
 *  - `admins`: which admin list decided the schedules, and whether it was assumed;
 *  - `new`, `priorities`, `next`: what to tell the member, in order, and what to do.
 * A read never marks anything as told: an item stays new until `--told` says the member heard of it.
 */
import { getAddress, isAddress, parseAbi } from "viem";
import { multiVaultAbi } from "../core/abi.js";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, out, parseArgs, str } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { agendaView, markTold, readAgenda, rememberSeen, type AdminSources } from "../core/quest-agenda.js";
import { graphql } from "../core/quest-published.js";
import { questSite } from "../core/quest-site.js";
import { questConfig } from "../core/quest-voice.js";
import { questWallet } from "../core/setup-code.js";
import { loadAgenda, saveAgenda } from "../core/store.js";

const enforcerAbi = parseAbi(["function isAdmin(address account) view returns (bool)"]);

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const wallet = questWallet(args, net);
  const self = `quest-agenda --chain ${net.name} --account ${wallet}`;

  const told = str(args, "told");
  if (args.flags.told !== undefined) {
    const memory = loadAgenda(net.chainId, wallet);
    if (!told || Number.isNaN(Date.parse(told))) fail("bad_argument", "--told takes the checkedAt of the quest-agenda read whose news the member was told");
    if (!memory.lastCheckedAt || Date.parse(told!) > Date.parse(memory.lastCheckedAt)) fail("bad_argument", `no quest-agenda read at ${told} on record for this wallet (the last one was ${memory.lastCheckedAt ?? "never"}): pass the checkedAt of a read you ran`);
    const at = new Date().toISOString();
    const done = markTold(memory, told!, at);
    saveAgenda(net.chainId, wallet, done.memory);
    return out({ status: "ok", action: "told", chain: net.name, wallet, through: told, toldAt: at, marked: done.marked, next: done.marked.length ? "recorded: these are no longer new. Continue with what the member asked" : "nothing was left to record" });
  }

  const adminsFlag = str(args, "admins");
  const flag = adminsFlag?.split(",").map((a) => a.trim()).filter(Boolean);
  if (args.flags.admins !== undefined && (!flag?.length || !flag.every((a) => isAddress(a, { strict: false })))) fail("bad_argument", "--admins takes wallet addresses separated by commas");

  const site = questSite(args, net, wallet);
  const client = publicClient(net);
  const membersUrl = `${site.origin}/app/members`;
  let enforcer: `0x${string}` | null = null;
  try {
    enforcer = questConfig(net).enforcer;
  } catch {
    enforcer = null; // the Quest contracts are not deployed on this chain
  }
  const sources: AdminSources = {
    ...(flag ? { flag: flag.map((a) => getAddress(a)) } : {}),
    site: {
      url: membersUrl,
      fetchText: async () => {
        const res = await fetch(membersUrl, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      },
    },
    ...(enforcer ? { contract: (account) => client.readContract({ address: enforcer!, abi: enforcerAbi, functionName: "isAdmin", args: [account] }) } : {}),
  };

  const { defaultCurveId } = await client.readContract({ address: net.multiVault, abi: multiVaultAbi, functionName: "getBondingCurveConfig" });
  const now = new Date();
  const snap = await readAgenda({ gql: graphql(net), wallet, curveId: defaultCurveId.toString(), now, admins: sources });
  const at = now.toISOString();
  const before = loadAgenda(net.chainId, wallet);
  const memory = rememberSeen(before, snap, at);
  saveAgenda(net.chainId, wallet, memory);
  const view = agendaView(snap, memory, site);

  const count = view.new.entries.length + view.new.quests.length + view.new.proposals.length;
  const parts: string[] = [];
  if (snap.admins.source === "unknown") parts.push(`NOT DECIDED: ${snap.admins.note}. Until then say only what is listed (the quests exist, these wallets hold these schedules) and that you cannot tell which quest is open`);
  else if (snap.admins.assumed) parts.push(`the schedules below are ASSUMED (${snap.admins.note.replace(/^ASSUMED: /, "")})`);
  if (snap.admins.source !== "unknown") {
    const competing = [...view.open, ...view.upcoming].filter((q) => q.schedule.competing);
    if (competing.length) parts.push(`${competing.length} quest(s) have another schedule that does not count (schedule.competing says whose and why): give the dates in schedule.start / schedule.end, and if the member asks about the other dates, say who holds them and that the app ignores them`);
    if (count === 0) parts.push("nothing new for the member: say nothing about quests unprompted and continue with what they asked");
    else {
      const first = before.lastCheckedAt === undefined;
      parts.push(
        `${count} thing(s) the member has not been told about (${view.new.entries.length} entr${view.new.entries.length === 1 ? "y" : "ies"}, ${view.new.quests.length} quest(s), ${view.new.proposals.length} proposal(s))${first ? " — this is the first check for this wallet, so everything open counts as not told: keep it to the open quests and the entries marked afterMyLastVote, and give the rest as counts" : ""}. ` +
          `Tell them briefly, in the order of priorities (title, who submitted it, the link, the deadline), even if they asked something else — one or two sentences, then continue with their request. ` +
          `Once your message to the member says it, record it: ${self} --told ${at}. Do not record what you did not say`,
      );
    }
    parts.push(
      view.priorities.length
        ? `if the member asked what is next, what is new or what there is to do: lead with priorities, in order, each with its deadline`
        : `if the member asked what is next, what is new or what there is to do: answer from this output — ${view.open.length ? view.open.map((q) => `"${q.title}" closes in ${q.timeLeft}, they vote on ${q.myVotes.entries} of ${q.entryCount} entries`).join("; ") : "no quest is open"}${view.proposals.length ? `; ${view.proposals.length} proposal(s) can be supported or opposed` : ""}`,
    );
    if (snap.quests.length === 0) parts.push(`there is no quest claim on the ${net.name} graph`);
    parts.push("never vote, stake or submit because of this list: only on the member's instruction");
  }
  if (view.membership.checked && !view.membership.votesCount && view.open.length) parts.push("the member's votes do not enter the result (membership.note): say so before they vote");

  out({
    status: "ok",
    chain: net.name,
    wallet,
    checkedAt: at,
    questUrl: site.questUrl,
    admins: snap.admins,
    ...view,
    ...(snap.questsTruncated ? { questsTruncated: true } : {}),
    /** How to record that the member was told what `new` lists. */
    ...(count ? { toldCommand: `${self} --told ${at}` } : {}),
    next: parts.join(". ") + ".",
  });
});
