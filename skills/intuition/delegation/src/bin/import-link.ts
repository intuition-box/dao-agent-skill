/**
 * Quest: import the working link(s) the member signed in their Quest profile, from a "link code" the
 * member pastes. This is the fallback of `await-link` (which receives the same code from the browser,
 * without pasting) for when the browser cannot reach the agent. The command checks the code against the
 * stored ceilings and the chain, and stores each link only if every check passes (all links of a code, or
 * none). The skill never signs a link. The checks and the storage are `core/import-link.ts`.
 *
 *   node delegation/run.mjs import-link --chain testnet --code quest-agent-link.v1.…
 *   node delegation/run.mjs import-link --chain testnet --code-file /path/to/code.txt
 *
 * Checks (each with its own error code, see reference/delegation.md): code version and shape; chain;
 * wallet / agent delegation account / agent equal the stored ceilings and this agent's wallet; per link:
 * delegator, delegate, authority = hash of the current, usable ceiling (which gives the scope), caveats only
 * tighten; on-chain: the account is a deployed Hybrid DeleGator owned by the wallet alone, it accepts the
 * signature (ERC-1271), and neither the link nor its ceiling is disabled. A new link replaces the current
 * one of its scope.
 */
import { existsSync, readFileSync } from "node:fs";
import { chainFlag, fail, main, out, parseArgs, str } from "../core/cli.js";
import { importLinkCode } from "../core/import-link.js";
import { resolveNetwork } from "../core/networks.js";
import { QuestError } from "../core/quest.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const file = str(args, "code-file");
  if (file && !existsSync(file)) fail("bad_argument", `--code-file ${file} does not exist`);
  const code = str(args, "code") ?? (file ? readFileSync(file, "utf8") : fail("missing_argument", "--code <link code> or --code-file <path>"));

  try {
    const { scopes: _scopes, ...r } = await importLinkCode(net, code);
    out({ status: "ok", ...r, next: "run status to read the limits in force, then act with operations/delegated-write.md" });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});
