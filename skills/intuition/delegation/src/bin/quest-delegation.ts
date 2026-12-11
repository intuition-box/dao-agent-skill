/**
 * Quest: is the agent key a signer of the member's delegation account?
 *
 *   node delegation/run.mjs quest-delegation --chain testnet [--account 0x<member wallet>] [--quest-url <url>]
 *
 * Read-only. Reports the member's active delegation account (the one their live manager link names, v1
 * when they have none), whether it is deployed and genuine, its threshold and signers, whether the agent
 * key is one of them, and that the agent key is still a plain wallet. When the agent is not a signer,
 * `next` says what to ask the member: one click in their Quest profile ("Add my agent as a signer").
 * The skill never adds, removes or replaces a signer itself.
 */
import { formatEther } from "viem";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, out, parseArgs } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { activeManagerOf, publishedContext } from "../core/quest-published.js";
import { readSignerState, signerBlock } from "../core/quest-signer.js";
import { questSite, signerStep } from "../core/quest-site.js";
import { deriveVotingAccount } from "../core/quest-voice.js";
import { QuestError } from "../core/quest.js";
import { questWallet } from "../core/setup-code.js";
import { loadAgentConfig } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const site = questSite(args, net, wallet);
  const client = publicClient(net);
  try {
    const ctx = await publishedContext(net, client);
    const active = await activeManagerOf(ctx, wallet);
    const base = {
      status: "ok",
      chain: net.name,
      wallet,
      agent: { address: agent, gas: formatEther(await client.getBalance({ address: agent })) },
      questUrl: site.questUrl,
      questUrlFrom: site.from,
      votingAccount: await deriveVotingAccount(wallet),
    };
    if (active.kind === "ambiguous")
      return out({
        ...base,
        delegationAccount: null,
        managerLinks: active.links.map((l) => ({ hash: l.delegateLink, delegationAccount: l.manager.address, version: l.manager.version })),
        canRelay: false,
        blockedBy: "manager_ambiguous",
        next: `two live manager links name ${wallet}, so no delegation account can be picked: the member uses "revoke everything" on the voting account card of their Quest profile (${site.questUrl}), then sets up delegation again there`,
      });
    const state = await readSignerState(client, { account: active.manager.address, wallet, agent });
    const block = signerBlock(state) ?? (active.kind === "default" ? { code: "not_onboarded", reason: "the member has no live link between their voting account and their delegation account: they set up delegation in their Quest profile first" } : null);
    out({
      ...base,
      agent: { ...base.agent, plainWallet: !state.agentHasCode },
      delegationAccount: {
        address: state.address,
        version: active.manager.version,
        /** `manager link`: named by the wallet's live manager link; `default`: no live link, v1 assumed. */
        namedBy: active.kind === "linked" ? "manager link" : "default",
        deployed: state.deployed,
        genuine: state.genuine,
        threshold: state.threshold,
        signers: state.signers,
        walletIsSigner: state.walletIsSigner,
        agentIsSigner: state.agentIsSigner,
      },
      /** The agent key can sign for the member's delegation account right now: relays, and their own delegations when they ask. */
      canRelay: block === null,
      ...(block ? { blockedBy: block.code, reason: block.reason } : {}),
      next:
        block === null
          ? "the agent key signs for the member's delegation account: check the voices they carry (quest-voices) and relay with their yes (quest-relay); set their own delegates only when they say exactly who and how much (quest-delegate) — operations/quest-delegation.md"
          : block.code === "signer_required"
            ? signerStep(site.questUrl, agent)
            : block.code === "agent_key_has_code" || block.code === "delegation_account_not_genuine"
              ? `stop: ${block.reason}`
              : `${block.reason} (${site.questUrl}). Until then nothing can be relayed; quest-voices still shows what they carry`,
    });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});
