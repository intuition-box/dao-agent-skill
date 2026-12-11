/**
 * Internal: the detached listener process `await-link` starts (not a run.mjs command). Kept apart from
 * `await-link.ts` so that it starts fast — it loads the link checks only when a code arrives.
 *
 *   node --import tsx src/bin/quest-listener.ts --chain <chain> --account <user wallet> --timeout-ms <n>
 *
 * Its state goes to …/quest-handoff.json (`core/handoff.ts`), its output to …/quest-handoff.log. It exits
 * after the first accepted link code, at the timeout, or when a newer `await-link` stops it.
 */
import { getAddress, isAddress } from "viem";
import { startHandoffListener } from "../core/handoff.js";
import { resolveNetwork } from "../core/networks.js";

const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

try {
  const net = resolveNetwork(flag("chain"));
  const account = flag("account");
  const timeoutMs = Number(flag("timeout-ms"));
  if (!account || !isAddress(account) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("usage: quest-listener --chain <chain> --account <user wallet> --timeout-ms <n>");
  const listener = await startHandoffListener({ net, wallet: getAddress(account), timeoutMs });
  // Stopped by a newer await-link: leave the state file to it.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => process.exit(0));
  // Load the checks now, so the first code is not slowed down by it.
  void import("../core/import-link.js").catch(() => {});
  const final = await listener.done;
  console.log(`${new Date().toISOString()} ${final.state}`);
  process.exit(0);
} catch (e: any) {
  console.error(`${new Date().toISOString()} listener failed: ${e?.stack ?? e}`);
  process.exit(1);
}
