/**
 * Quest: print the setup code again — the one line the member pastes in their Quest profile when the
 * browser handoff (`await-link`) cannot be used. It is rebuilt from the stored ceilings (after re-checking
 * them) and saved next to them.
 *
 *   node delegation/run.mjs setup-code --chain testnet [--account 0x<user wallet>]
 *
 * Without --account it uses the only wallet that has ceilings on this chain.
 */
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, out, parseArgs } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { currentSetupCode, questWallet } from "../core/setup-code.js";
import { loadAgentConfig, saveSetupCode } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const built = await currentSetupCode(publicClient(net), net, wallet, agent);
  out({
    status: "ok",
    chain: net.name,
    chainId: net.chainId,
    wallet,
    agent,
    agentDelegationAccount: built.account,
    scopes: built.scopes,
    ...(Object.keys(built.skipped).length ? { skipped: built.skipped } : {}),
    setupCode: built.code,
    setupCodeFile: saveSetupCode(net.chainId, wallet, built.code),
    next: "fallback of await-link (which hands this code to the Quest profile without pasting): show the setup code to the member on one line; they paste it in their Quest profile, set the limits there, and paste the link code back (import-link)",
  });
});
