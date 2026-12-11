/**
 * Where the member's Quest is, for the commands that talk about their profile or to the Quest publisher.
 * The address comes from the `Quest:` line of the prompt the member pasted at setup: `await-link` stores it
 * (`…/quest.json`); `--quest-url` replaces it; without either it is the production profile.
 */
import type { Address } from "viem";
import { fail, str, type Args } from "./cli.js";
import { DEFAULT_QUEST_URL } from "./handoff.js";
import type { Network } from "./networks.js";
import { loadQuestSite, saveQuestSite } from "./store.js";

/** https, or http on this computer (development); no fragment, no credentials. */
export function checkQuestUrl(given: string): string {
  let u: URL;
  try {
    u = new URL(given);
  } catch {
    return fail("bad_argument", `--quest-url is not a web address: "${given}"`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) fail("bad_argument", `--quest-url must start with https:// (http:// only for localhost), got "${given}"`);
  if (given.includes("#")) fail("bad_argument", "--quest-url must not contain a # part");
  if (u.username || u.password) fail("bad_argument", "--quest-url must not contain a user name or password");
  return given;
}

export type QuestSiteInfo = {
  /** The member's Quest profile. */
  questUrl: string;
  /** Scheme and host: where the Quest publisher answers. */
  origin: string;
  from: "flag" | "stored" | "default";
};

/** The member's Quest: `--quest-url` (then remembered), else the address stored at setup, else production. */
export function questSite(args: Args, net: Network, wallet: Address): QuestSiteInfo {
  const flag = str(args, "quest-url");
  if (flag) {
    const questUrl = checkQuestUrl(flag);
    saveQuestSite(net.chainId, wallet, questUrl);
    return { questUrl, origin: new URL(questUrl).origin, from: "flag" };
  }
  const stored = loadQuestSite(net.chainId, wallet);
  if (stored?.questUrl) {
    const questUrl = checkQuestUrl(stored.questUrl);
    return { questUrl, origin: new URL(questUrl).origin, from: "stored" };
  }
  return { questUrl: DEFAULT_QUEST_URL, origin: new URL(DEFAULT_QUEST_URL).origin, from: "default" };
}

/** What to ask the member for when the agent key is not a signer of their delegation account yet. */
export const signerStep = (questUrl: string, agent: Address) =>
  `ask the member — after telling them once what a signer can do (reference/delegation.md → "The agent key as a signer of the delegation account") — to open their Quest profile (${questUrl}) and, on the "Delegation account" card, click "Add my agent as a signer" for the agent ${agent}; then run quest-delegation again`;
