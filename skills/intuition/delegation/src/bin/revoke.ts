/**
 * Revoke delegations on-chain. Always the user's decision.
 *
 *  B3 — the user imports their key into OWS in their own terminal (as for sign-eoa), the agent runs:
 *    node <skill>/delegation/run.mjs revoke --chain mainnet --wallet intuition-signing [--scopes positions,create,gas]
 *  then guides the user to `ows wallet delete`. Only the user decides to revoke; the agent can't do it
 *  without the user's key.
 *  Disables every still-valid delegation of those scopes ever signed for this account (current and
 *  replaced ones), sent by the user's EOA (DelegationManager requires msg.sender == delegator).
 *
 *  If the account has too little TRUST for the fees, the agent's wallet first sends it just enough (the
 *  revocations themselves are always sent by the user's account).
 *
 *  Quest ceilings (signed by the same EOA with sign-eoa --via-account) are revoked the same way and listed
 *  as `ceiling-<scope>:…`; revoking a ceiling also stops every working link under it.
 *
 *  B2 — revocation is signed by the smart account's owner in MetaMask, on the setup page
 *  (`run.mjs setup-server`). This command prints that instruction.
 *
 *  --wallet <ows wallet>   the OWS wallet holding the user's key, imported by the user (default flow;
 *                          without it the command reads the key at a hidden prompt, as a fallback)
 */
import type { Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, fmt, log, main, out, parseArgs, say, speakToHumans, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { withUserWallet } from "../core/ows.js";
import { revokeFromAccount, stillValid, type Revocable } from "../core/revocation.js";
import { listAccounts, loadCeilingHistory, loadHistory } from "../core/store.js";
import type { ScopeName } from "../core/scopes.js";

main(async () => {
  const human = speakToHumans();
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const client = publicClient(net);
  const scopes = (str(args, "scopes") ?? str(args, "scope") ?? "positions,create,gas").split(",").map((s) => s.trim()) as ScopeName[];
  for (const s of scopes) if (!["positions", "create", "gas"].includes(s)) fail("bad_argument", `unknown scope "${s}"`);

  // B2 accounts are managed from the page; detect them without asking for any key.
  const accountFlag = str(args, "account");
  const candidates: Address[] = accountFlag ? [accountFlag as Address] : listAccounts(net.chainId);
  for (const a of candidates) {
    const hist = loadHistory(net.chainId, a);
    // Only redirect when this account has B2 permissions and nothing B3 to revoke here.
    if (hist.some((r) => r.path === "b2") && !hist.some((r) => r.path === "b3") && !loadCeilingHistory(net.chainId, a).length)
      if (accountFlag || candidates.length === 1)
        return out({
          status: "action_required",
          path: "b2",
          reason: "smart-account permissions are revoked by its owner in MetaMask, on the setup page",
          next: `node <skill>/delegation/run.mjs setup-server --chain ${net.name}  → "Manage or stop"`,
        });
  }

  await withUserWallet(str(args, "wallet"), async (wallet) => {
    const account = wallet.address;

    // Direct delegations and Quest ceilings of the chosen scopes: both are signed by this wallet.
    const all: Revocable[] = [
      ...scopes.flatMap((sc) => loadHistory(net.chainId, account, sc)).filter((r) => r.path === "b3"),
      ...scopes.flatMap((sc) => (sc === "gas" ? [] : loadCeilingHistory(net.chainId, account, sc))),
    ];
    if (!all.length) fail("no_delegation", `no permissions for your own wallet on record for ${account} on ${net.name}`);
    const valid = await stillValid(client, all);
    if (!valid.length) {
      if (human) return say(`\n✓ Nothing to revoke: every permission on record for ${account} is already revoked or expired.`);
      return out({ status: "ok", chain: net.name, account, results: {}, note: "nothing to revoke — every delegation on record is already revoked or expired" });
    }
    const { results, sponsored, failed } = await revokeFromAccount(client, net, wallet, valid);
    if (human) {
      const ok = Object.values(results).filter((v) => v.startsWith("revoked")).length;
      say(`\n${failed ? "⚠" : "✓"} Revoked ${ok} of ${valid.length} permission(s) for ${account} on Intuition ${net.name}.`);
      for (const [k, v] of Object.entries(results)) if (!v.startsWith("revoked")) say(`  ${k}: ${v}`);
      if (sponsored) say(`  The agent paid ${sponsored} TRUST of fees for you.`);
      say(failed ? "  Run it again to retry the failed ones." : "  Back in the chat, tell your agent it's done.");
      return;
    }
    out({
      status: failed ? "partial" : "ok",
      chain: net.name,
      account,
      results,
      ...(sponsored ? { feesSponsoredByAgent: sponsored } : {}),
      ...(wallet.ephemeral ? {} : { nextAfter: `the user deletes the imported key: ows wallet delete --wallet ${wallet.name} --confirm` }),
      ...(failed ? { next: "re-run revoke; if fees are the problem, send a little TRUST to the account" } : {}),
    });
  });
});
