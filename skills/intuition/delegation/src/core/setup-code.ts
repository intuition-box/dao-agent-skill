/**
 * Quest setup code: every current, still-usable ceiling of a wallet, in the one-line form the member
 * pastes in their Quest profile. Built from the stored ceilings each time, after re-checking them.
 */
import type { Address, PublicClient } from "viem";
import { fail } from "./cli.js";
import { fromJson } from "./delegation.js";
import type { Network } from "./networks.js";
import { agentDelegationAccount, encodeSetupCode, toCodeDelegation } from "./quest.js";
import { QUEST_SCOPES, loadCeiling, type QuestScope } from "./store.js";
import { ceilingGate } from "./verify.js";

export async function currentSetupCode(client: PublicClient, net: Network, wallet: Address, agent: Address) {
  const account = (await agentDelegationAccount(wallet)).address;
  const scopes: QuestScope[] = [];
  const skipped: Record<string, string> = {};
  const ceilings = [];
  for (const scope of QUEST_SCOPES) {
    const rec = loadCeiling(net.chainId, wallet, scope);
    if (!rec) continue;
    const bad = await ceilingGate(client, net, rec, agent);
    if (bad) {
      skipped[scope] = `${bad.code}: ${bad.reason}`;
      continue;
    }
    scopes.push(scope);
    ceilings.push(toCodeDelegation(fromJson(rec.delegation)));
  }
  if (!ceilings.length)
    fail("no_ceiling", `no usable ceiling for ${wallet} on ${net.name} — run the Quest agent setup (sign-eoa --via-account) first`, Object.keys(skipped).length ? { skipped } : {});
  return { code: encodeSetupCode({ chainId: net.chainId, wallet, agent, account, ceilings }), account, scopes, skipped };
}
