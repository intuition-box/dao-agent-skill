/**
 * B3 setup — the user's own EOA acts as delegator after an EIP-7702 upgrade.
 *
 * Default flow (operations/delegation-setup-b3.md): the agent collects the limits in the conversation and
 * gives the user one line — `ows wallet import … && clear && <this command> ; ows wallet delete …` — that
 * they run in their own terminal; the agent touches nothing until they say it's done. It shows the permissions decoded from the exact data to be signed, runs a safety check
 * (everything locked to the user's wallet, only the capped gas refill paid to the agent), and signs only
 * after the user types "yes". Then the user deletes the key (`ows wallet delete`). It refuses to run
 * without a terminal; `--yes` works only with INTUITION_UNATTENDED_SIGNING=1, for automated tests.
 *
 *   node <skill>/delegation/run.mjs sign-eoa --chain mainnet --wallet intuition-signing \
 *     --cap-positions 5 --cap-create 1 --expiry-days 30 --gas-amount 1 --gas-days 7 [--revoke-previous]
 *
 * Fallback when the OWS CLI can't be installed: run without --wallet in a terminal; the command asks for
 * the limits and reads the key at a hidden prompt into a temporary encrypted vault deleted at the end.
 *
 * Steps: preflight (account kind, agent gas) → earlier still-valid delegations (revoked with
 * --revoke-previous: before the upgrade if one is needed, else after the new ones are saved) → 7702
 * upgrade to EIP7702StatelessDeleGator if needed (authorization signed by the user's key, transaction paid
 * by the agent) → sign each scope with OWS → verify (struct hash vs chain, ECDSA signer, ERC-1271) → save.
 *
 * Quest variant (operations/agent-setup-quest.md): with --via-account <agent delegation account> the
 * positions / create permissions are signed as *ceilings* to the wallet's agent delegation account (derived
 * here from the wallet; the flag must match), each with a redeemer restriction naming the agent's wallet.
 * The gas refill stays a direct permission. After signing, the command saves the setup code and creates
 * the agent delegation account if it does not exist yet (a permissionless factory call, sent and paid by
 * the agent like the upgrade — a failure there is reported, never fatal: `await-link` retries it). The
 * agent then hands the setup code to the member's Quest profile (`await-link`), where the day-to-day
 * limits are set.
 *
 * Flags:
 *   --wallet <ows wallet>                 the OWS wallet holding the user's key (imported by the user)
 *   --via-account <address>               Quest: sign ceilings to this agent delegation account (must be the one derived from the wallet)
 *   --scopes positions,create[,gas]       default positions,create (+ gas when --gas-amount is given)
 *   --preset monthly|test|unlimited       spending limits + expiry from `caps` (or set them one by one below)
 *   --cap-positions <TRUST|unlimited>     cumulative TRUST the agent may deposit — required, no default
 *   --cap-create <TRUST|unlimited>        cumulative TRUST the agent may spend creating — required, no default
 *   --expiry-days <n|none>                default 30 (365 with --via-account)
 *   --gas-amount <TRUST> --gas-days <n>   recurring refill of the agent's gas (proposed: 1 TRUST / 7 days)
 *   --no-gas                              no refill
 *   --yes                                 tests only (needs INTUITION_UNATTENDED_SIGNING=1 and --wallet)
 *   --revoke-previous                     revoke earlier still-valid delegations of this account
 */
import { formatEther, type Address } from "viem";
import { presets, readCosts } from "../core/presets.js";
import { FRAMEWORK, resolveNetwork, type Network } from "../core/networks.js";
import { accountKind, assertDomain, publicClient } from "../core/client.js";
import { basename, dirname } from "node:path";
import { homedir } from "node:os";
import { say, speakToHumans, ask, bool, chainFlag, confirm, fail, fmt, isTty, log, main, needAddress, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { delegationHash, delegationTypedDataJson, fromJson, permissionContext, randomSalt, splitSignature, toJson, type Delegation } from "../core/delegation.js";
import { agentWalletClient, signAuthorization, signTypedDataJson, withUserWallet, type UserWallet } from "../core/ows.js";
import { revokeFromAccount, revokeKey, stillValid, type Revocable } from "../core/revocation.js";
import { DEFAULTS, buildCeiling, buildScope, type ScopeName } from "../core/scopes.js";
import { loadAgentConfig, loadCeiling, loadCeilingHistory, loadDelegation, loadHistory, saveCeiling, saveDelegation, saveSetupCode, type CeilingRecord, type DelegationRecord } from "../core/store.js";
import { agentDelegationAccount } from "../core/quest.js";
import { accountDeployJson, ensureAgentDelegationAccount, type AccountDeploy } from "../core/quest-account.js";
import { currentSetupCode } from "../core/setup-code.js";
import { checkSignedDelegation } from "../core/verify.js";
import { describeDelegation } from "../core/describe.js";

const DAY = 86_400;

/** Flag value, or an interactive answer (re-asked until valid). No silent defaults for limits. */
async function choose<T>(label: string, flag: string | undefined, interactive: boolean, def: string | undefined, parse: (v: string) => T): Promise<T> {
  if (flag !== undefined) return parse(flag);
  if (!interactive) return fail("missing_argument", `${label}: pass it explicitly in non-interactive runs`);
  for (;;) {
    const answer = await ask(label, def);
    try {
      return parse(answer);
    } catch (e: any) {
      log(`  ${e?.message ?? e}`);
    }
  }
}

const capParser = (label: string) => (v: string) => {
  const t = v.trim().toLowerCase();
  if (!t) fail("bad_argument", `${label}: enter a TRUST amount, or "unlimited"`);
  if (t === "unlimited" || t === "none") return null;
  const wei = parseTrust(t, label);
  if (wei === 0n) fail("bad_argument", `${label}: must be greater than 0`);
  return wei;
};
const daysParser = (v: string) => {
  if (v.toLowerCase() === "none") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 3650) fail("bad_argument", `expiry days must be 1–3650 or "none", got "${v}"`);
  return n;
};

/** An "unlimited" answer is confirmed explicitly, because it lets the agent spend the whole balance. */
async function confirmUnlimited(label: string, cap: bigint | null, interactive: boolean) {
  if (cap !== null || !interactive) return;
  log(`  "${label}" unlimited: the agent could spend this account's whole TRUST balance on it, until you revoke.`);
  if (!(await confirm("  Keep it unlimited?"))) fail("cancelled", "nothing was signed — run again and enter a limit");
}

/** Gas limit of the 7702 upgrade transaction; the same bound is used for the preflight and the reserve. */
const UPGRADE_GAS = 240_000n;
/** Upper bound the agent pays for the upgrade (2× current gas price for drift). */
const upgradeFee = async (net: Network) => (await publicClient(net).getGasPrice()) * 2n * UPGRADE_GAS;

/**
 * Everything that could stop the run, checked before anything is revoked or sent: account kind and the
 * agent's ability to pay for the upgrade. Returns whether this run will upgrade the account.
 */
async function preflight(net: Network, account: Address): Promise<boolean> {
  const client = publicClient(net);
  const kind = await accountKind(client, account);
  if (kind === "7702-delegator") return false;
  if (kind === "7702-other")
    fail("account_delegated_elsewhere", `${account} already delegates (EIP-7702) to another contract — not overwriting it. Use the smart-account setup (browser + MetaMask) for this account instead.`);
  if (kind !== "eoa") fail("not_an_eoa", `${account} is a contract (${kind}); this setup needs a regular wallet — use the smart-account setup (browser + MetaMask)`);
  const agent = agentWalletClient(net);
  if ((await client.getBalance({ address: agent.address })) < (await upgradeFee(net)))
    fail("agent_no_gas", `the agent ${agent.address} pays for the upgrade but has too little TRUST on ${net.name} — send it ~0.1 first. Nothing was changed.`);
  return true;
}

async function upgradeIfNeeded(net: Network, wallet: UserWallet, account: Address) {
  const client = publicClient(net);
  const kind = await accountKind(client, account);
  if (kind === "7702-delegator") return { upgraded: false, tx: null };
  // Re-check right before upgrading: the account may have changed since the preflight.
  if (kind !== "eoa") fail("account_changed", `${account} is now "${kind}" — not overwriting it`);
  const agent = agentWalletClient(net);

  const nonce = await client.getTransactionCount({ address: account });
  const sig = signAuthorization(wallet, net, FRAMEWORK.eip7702StatelessDeleGatorImpl, nonce);
  const { r, s, yParity } = splitSignature(("0x" + sig.signature.replace(/^0x/, "")) as `0x${string}`, sig.recoveryId);
  const authorizationList = [{ address: FRAMEWORK.eip7702StatelessDeleGatorImpl, chainId: net.chainId, nonce, r, s, yParity }];
  log(`  sending the EIP-7702 upgrade (paid by the agent ${agent.address})…`);
  const est = await client
    .estimateGas({ account: agent.address, to: agent.address, value: 0n, authorizationList } as any)
    .catch(() => 60_000n);
  const doubled = (est > 46_000n ? est : 46_000n) * 2n;
  const gas = doubled < UPGRADE_GAS ? doubled : UPGRADE_GAS; // never above what the preflight reserved
  const hash = await agent.client.sendTransaction({
    account: agent.client.account!,
    chain: net.chain,
    to: agent.address,
    value: 0n,
    gas,
    authorizationList,
  } as any);
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") fail("upgrade_reverted", `upgrade transaction reverted: ${hash}`);
  if ((await accountKind(client, account)) !== "7702-delegator") fail("upgrade_failed", `upgrade ${hash} mined but ${account} does not point at the DeleGator`);
  return { upgraded: true, tx: hash };
}

main(async () => {
  const human = speakToHumans();
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const walletFlag = str(args, "wallet");
  // Signing is the user's act: they run this in their own terminal, read what they're about to sign, and
  // type "yes". --yes (no confirmation) exists only for automated tests and needs an explicit env switch.
  const unattended = bool(args, "yes") && process.env.INTUITION_UNATTENDED_SIGNING === "1";
  if (bool(args, "yes") && !unattended)
    fail("needs_terminal", "signing needs your confirmation: run this command yourself in your terminal, without --yes");
  if (unattended && !walletFlag) fail("bad_argument", "--yes needs --wallet");
  const interactive = !unattended;
  if (interactive && !isTty()) fail("needs_terminal", "run this command yourself in your terminal: it shows what you are about to sign and asks you to confirm");
  const client = publicClient(net);

  const agentCfg = loadAgentConfig();
  if (!agentCfg) fail("no_agent", "run provision-agent first (it creates the agent wallet the delegations are granted to)");
  const agent = agentCfg!.address;

  // Quest variant: ceilings to the wallet's agent delegation account instead of direct delegations.
  const viaFlag = args.flags["via-account"] !== undefined ? needAddress(args, "via-account") : null;

  log(`\nSetting up your own wallet on Intuition ${net.name} (chain ${net.chainId}) — agent ${agent}\n`);
  await assertDomain(client, net);

  // What to sign ----------------------------------------------------------------------------
  let scopes = (str(args, "scopes") ?? "positions,create").split(",").map((s) => s.trim()) as ScopeName[];
  for (const s of scopes) if (!["positions", "create", "gas"].includes(s)) fail("bad_argument", `unknown scope "${s}"`);

  if (viaFlag) {
    log(`These permissions go to your agent delegation account ${viaFlag}, not to the agent directly.`);
    log("Only the agent's key can use them. The limits you set now are the ceiling; the day-to-day limits");
    log("are then set from your Quest profile, and can only be tighter.\n");
  }
  log("The agent will be able to act on Intuition for your account, within the limits you set now:");
  log("  positions — deposit into and withdraw from vaults; shares and withdrawn TRUST always go to your account.");
  log("              The limit counts TRUST deposited. Withdrawals aren't counted: the agent can withdraw any");
  log("              position of this account (the TRUST comes back to you, minus exit fees).");
  log("  create    — create atoms and triples, registered as created by your account. The limit counts TRUST spent.\n");

  // A preset fills the caps and the expiry (explicit flags still win).
  const presetId = str(args, "preset");
  if (presetId) {
    const p = presets(await readCosts(client, net)).find((x) => x.id === presetId) ?? fail("bad_argument", `--preset must be monthly, test or unlimited`);
    const asFlag = (w: bigint | null) => (w === null ? "unlimited" : formatEther(w));
    args.flags["cap-positions"] ??= asFlag(p.capPositionsWei);
    args.flags["cap-create"] ??= asFlag(p.capCreateWei);
    args.flags["expiry-days"] ??= String(p.expiryDays);
  }

  const capPositions = scopes.includes("positions")
    ? await choose("Max total TRUST the agent may deposit (an amount, or 'unlimited'):", str(args, "cap-positions"), interactive, undefined, capParser("cap-positions"))
    : null;
  if (scopes.includes("positions")) await confirmUnlimited("deposit", capPositions, interactive);
  const capCreate = scopes.includes("create")
    ? await choose("Max total TRUST the agent may spend creating atoms/triples (an amount, or 'unlimited'):", str(args, "cap-create"), interactive, undefined, capParser("cap-create"))
    : null;
  if (scopes.includes("create")) await confirmUnlimited("create", capCreate, interactive);
  const expiryDays = await choose("Permissions expire after how many days (or 'none')?", str(args, "expiry-days"), interactive, String(viaFlag ? DEFAULTS.ceilingExpiryDays : DEFAULTS.expiryDays), daysParser);
  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const expiresAt = expiryDays === null ? null : chainNow + expiryDays * DAY;

  // Gas refill (proposed, optional) -----------------------------------------------------------
  let gasAmount: bigint | null = null;
  let gasDays = DEFAULTS.gasPeriodDays;
  if (bool(args, "no-gas")) scopes = scopes.filter((s) => s !== "gas");
  else if (str(args, "gas-amount") || scopes.includes("gas")) {
    gasAmount = parseTrust(str(args, "gas-amount") ?? DEFAULTS.gasPeriodAmount, "gas-amount");
    gasDays = Number(str(args, "gas-days") ?? DEFAULTS.gasPeriodDays);
    if (!scopes.includes("gas")) scopes.push("gas");
  } else if (interactive) {
    log("\nThe agent pays the network fee for every action. It can refill itself from your account, only to its");
    log(`own address, up to a fixed amount per period (recommended ${DEFAULTS.gasPeriodAmount} TRUST every ${DEFAULTS.gasPeriodDays} days). Otherwise you top it up by hand.`);
    if (await confirm("Set up the recurring gas refill?")) {
      gasAmount = await choose("TRUST per period:", undefined, true, DEFAULTS.gasPeriodAmount, (v) => {
        const w = parseTrust(v, "gas amount");
        if (w === 0n) fail("bad_argument", "must be greater than 0");
        return w;
      });
      gasDays = await choose("Period in days:", undefined, true, String(DEFAULTS.gasPeriodDays), (v) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0 || n > 365) fail("bad_argument", "a whole number of days, 1–365");
        return n;
      });
      scopes.push("gas");
    }
  }
  if (scopes.includes("gas") && (!Number.isInteger(gasDays) || gasDays <= 0 || gasDays > 365)) fail("bad_argument", "gas period must be a whole number of days, 1–365");
  if (scopes.includes("gas") && gasAmount === 0n) fail("bad_argument", "gas amount must be greater than 0");

  await withUserWallet(walletFlag, async (wallet) => {
    const account = wallet.address;
    if (account.toLowerCase() === agent.toLowerCase()) fail("bad_argument", "your wallet cannot be the agent's wallet");

    // Quest: the agent delegation account is derived from the wallet here, never taken from the flag.
    const via = viaFlag ? (await agentDelegationAccount(account)).address : null;
    if (viaFlag && via!.toLowerCase() !== viaFlag.toLowerCase())
      fail("account_mismatch", `--via-account ${viaFlag} is not the agent delegation account of your wallet ${account} (that is ${via}) — nothing was signed. Copy the command again from your Quest profile, connected with this wallet.`, { wallet: account, expected: via, given: viaFlag });
    if (via && (via.toLowerCase() === agent.toLowerCase() || via.toLowerCase() === account.toLowerCase())) fail("account_mismatch", "the agent delegation account cannot be the agent's wallet or your wallet");
    /** Scopes signed as ceilings (wallet → agent delegation account). The gas refill is always direct. */
    const isCeiling = (scope: ScopeName): scope is "positions" | "create" => via !== null && scope !== "gas";

    // What exactly will be signed: build the delegations now, then describe them from their caveats
    // (not from the flags) and refuse anything unsafe. Signed later, unchanged.
    const toSign = new Map<ScopeName, { d: Delegation; scopeSummary: ReturnType<typeof buildScope>["summary"] }>();
    for (const scope of scopes) {
      const o = {
        account,
        multiVault: net.multiVault,
        capWei: scope === "positions" ? capPositions : scope === "create" ? capCreate : null,
        expiresAt,
        agent,
        gasPeriodAmountWei: gasAmount ?? undefined,
        gasPeriodSeconds: gasDays * DAY,
        now: chainNow,
      };
      const { caveats, summary: scopeSummary } = isCeiling(scope) ? buildCeiling(scope, o) : buildScope(scope, "b3", o);
      toSign.set(scope, { d: { delegate: isCeiling(scope) ? via! : agent, delegator: account, authority: FRAMEWORK.rootAuthority, caveats, salt: randomSalt(), signature: "0x" }, scopeSummary });
    }
    const titles: Record<ScopeName, string> = { positions: "Deposit and withdraw", create: "Create atoms and claims", gas: "Gas refill" };
    log(`\n══ You are about to sign ${toSign.size} permission(s) on Intuition ${net.name} ══`);
    log(`Your wallet: ${account}`);
    if (via) log(`Your agent delegation account: ${via}  (an account only your wallet owns)`);
    log(`Agent:       ${agent}  (the only one who can use them)\n`);
    const problems: string[] = [];
    for (const [scope, { d }] of toSign) {
      const desc = describeDelegation(d, { account, agent, multiVault: net.multiVault, ...(isCeiling(scope) ? { via: via! } : {}) });
      log(`• ${titles[scope]}${isCeiling(scope) ? " — ceiling" : ""}`);
      for (const l of desc.lines) log(`    ${l}`);
      for (const p of desc.problems) problems.push(`${titles[scope]}: ${p}`);
    }
    if (problems.length) fail("unsafe_delegation", `refusing to sign — ${problems.join("; ")}`);
    log("\n  Safety check ✓  Nothing here lets the agent send your TRUST anywhere except your own positions");
    log("                  (and, if enabled, the capped gas refill to the agent's wallet).");
    log("  You can revoke at any time. These permissions were decoded from the exact data you will sign.\n");
    if (interactive && (await ask("Type yes to sign them, anything else to cancel:")).trim().toLowerCase() !== "yes")
      fail("cancelled", "nothing was signed");

    // 1. Preflight: nothing is revoked or sent unless the whole run can complete. --------------
    const willUpgrade = await preflight(net, account);

    // 2. Earlier delegations still valid on-chain. Listed: replaced ones (any non-current delegation,
    //    and the current ones of the scopes being re-signed); when this run upgrades the account, also
    //    the current ones of other scopes — clearing an account's code only suspends delegations, and
    //    the upgrade revives them. Without an upgrade they are revoked AFTER the new ones are saved (no
    //    gap without a delegation); with an upgrade, BEFORE it (revived ones never become executable). ---
    const resigned = new Set<string>(scopes);
    const currentOther = new Map(
      (["positions", "create", "gas"] as const)
        .filter((sc) => !resigned.has(sc))
        .flatMap((sc) => [loadDelegation(net.chainId, account, sc), sc === "gas" ? null : loadCeiling(net.chainId, account, sc)].map((r) => [r?.delegationHash.toLowerCase(), sc] as const))
        .filter((e): e is readonly [string, "positions" | "create" | "gas"] => Boolean(e[0])),
    );
    // Direct delegations and Quest ceilings: both are signed by this wallet and revoked the same way.
    const onRecord: (DelegationRecord | CeilingRecord)[] = [...loadHistory(net.chainId, account).filter((r) => r.path === "b3"), ...loadCeilingHistory(net.chainId, account)];
    const earlier = (await stillValid(client, onRecord)).filter((r) => willUpgrade || !currentOther.has(r.delegationHash.toLowerCase()));
    let doRevoke = false;
    if (earlier.length) {
      log(`\n${earlier.length} earlier permission(s) of this account are still valid on-chain${willUpgrade ? " or would be revived by the upgrade" : ""}:`);
      for (const r of earlier)
        log(`  ${r.kind === "ceiling" ? "ceiling " : ""}${r.scope} ${r.delegationHash.slice(0, 10)}… cap ${r.summary.capWei ? fmt(BigInt(r.summary.capWei)) + " TRUST" : "UNLIMITED"}, ${r.summary.expiresAt ? "expires " + new Date(r.summary.expiresAt * 1000).toISOString() : "no expiry"}${currentOther.has(r.delegationHash.toLowerCase()) ? " (currently in use — you would need to sign it again)" : ""}`);
      doRevoke = interactive
        ? ["y", "yes"].includes((await ask("Revoke them? Recommended (your account pays a tiny fee) (yes/no)", "yes")).toLowerCase())
        : bool(args, "revoke-previous");
      if (!doRevoke) log("  Left as is. Revoke them later with: run.mjs revoke");
    }
    let revokedPrevious: string[] = [];
    let revokeResults: Record<string, string> = {};
    let sponsoredFees: string | null = null;
    const revokeEarlier = async (reserveAgentWei: bigint, noGasNext: string) => {
      const r = await revokeFromAccount(client, net, wallet, earlier as Revocable[], { reserveAgentWei, noGasNext });
      revokeResults = r.results;
      sponsoredFees = r.sponsored;
      revokedPrevious = earlier.filter((e) => (r.results[revokeKey(e)] ?? "").startsWith("revoked")).map((e) => e.delegationHash);
      log(`  revoked ${revokedPrevious.length} of ${earlier.length}`);
      return r.failed;
    };
    if (doRevoke && willUpgrade) {
      const failedAny = await revokeEarlier(await upgradeFee(net), "run sign-eoa again (nothing was upgraded or signed)");
      if (failedAny)
        fail("revoke_incomplete", "some earlier permissions could not be revoked, so the account was NOT upgraded (that would revive them). Run sign-eoa again.", {
          results: revokeResults,
          revokedPrevious,
        });
    }

    // 3. EIP-7702 upgrade --------------------------------------------------------------------
    log("\n▸ Smart-account check (EIP-7702 → EIP7702StatelessDeleGator)");
    const upgrade = await upgradeIfNeeded(net, wallet, account);
    log(upgrade.upgraded ? `  ✓ upgraded in ${upgrade.tx}` : "  ✓ already upgraded");

    // 4. Sign + verify + save -----------------------------------------------------------------
    const saved: Record<string, unknown> = {};
    for (const [scope, { d, scopeSummary }] of toSign) {
      d.signature = signTypedDataJson(wallet, net, delegationTypedDataJson(d, net.chainId));
      const v = await checkSignedDelegation(client, net, d);
      if (!v.hashMatchesChain) fail("verify_failed", `${scope}: local struct hash differs from DelegationManager.getDelegationHash`);
      if (v.ecdsaSigner?.toLowerCase() !== account.toLowerCase()) fail("verify_failed", `${scope}: signature does not recover to ${account}`);
      if (!v.erc1271Ok) fail("verify_failed", `${scope}: ${account}.isValidSignature rejected the signature`);
      const common = {
        version: 1 as const,
        path: "b3" as const,
        chainId: net.chainId,
        account,
        delegator: account,
        delegationManager: FRAMEWORK.delegationManager,
        delegationHash: delegationHash(d),
        permissionContext: permissionContext([d]),
        summary: scopeSummary,
        delegation: toJson(d),
        createdAt: new Date().toISOString(),
      };
      if (isCeiling(scope)) {
        const rec: CeilingRecord = { ...common, kind: "ceiling", scope, delegate: via!, agent };
        saved[scope] = { file: saveCeiling(rec), hash: rec.delegationHash, ceiling: true };
        log(`  ✓ ${scope} ceiling signed and verified`);
        continue;
      }
      const rec: DelegationRecord = { ...common, kind: "delegation", scope, delegate: agent };
      saved[scope] = { file: saveDelegation(rec), hash: rec.delegationHash };
      log(`  ✓ ${scope} signed and verified`);
    }

    // Quest: the setup code carries every current ceiling of this wallet (also ones signed in an earlier run).
    let setup: { code: string; file: string; scopes: string[] } | null = null;
    if (via) {
      const built = await currentSetupCode(client, net, account, agent);
      setup = { code: built.code, file: saveSetupCode(net.chainId, account, built.code), scopes: built.scopes };
    }

    // 5. Without an upgrade, replaced delegations are revoked now that their successors are saved.
    //    The new delegations are saved at this point, so a failure here is reported, never fatal.
    if (doRevoke && !willUpgrade) {
      try {
        await revokeEarlier(0n, "run revoke");
      } catch (e: any) {
        revokeResults = { error: `FAILED: ${e?.message ?? e} — run revoke` };
        log(`  could not revoke the earlier permissions: ${e?.message ?? e}`);
      }
    }

    // 6. Quest: create the agent delegation account, from the agent's wallet — last, so that the agent's
    //    gas first serves the revocations above. The member's wallet may be refused by the chain for a
    //    while right after its upgrade, so the Quest profile can't be relied on to do it. The ceilings
    //    are signed and saved at this point: a failure is reported, never fatal.
    let deploy: AccountDeploy | null = null;
    if (via) {
      log("\n▸ Agent delegation account");
      deploy = await ensureAgentDelegationAccount(client, net, account, () => agentWalletClient(net));
      log(deploy.deployed ? (deploy.deployTx ? `  ✓ created in ${deploy.deployTx} (paid by the agent)` : "  ✓ already created") : `  could not be created now: ${deploy.failure} — your agent will try again`);
    }

    // From on-chain state, so scopes revoked by an earlier, aborted run are reported too.
    const scopesNowWithoutDelegation: string[] = [];
    for (const sc of ["positions", "create", "gas"] as const) {
      if (resigned.has(sc)) continue;
      const cur = [loadDelegation(net.chainId, account, sc), sc === "gas" ? null : loadCeiling(net.chainId, account, sc)].filter((r) => r !== null);
      if (cur.length && (await stillValid(client, cur)).length === 0) scopesNowWithoutDelegation.push(sc);
    }
    if (scopesNowWithoutDelegation.length) log(`  No active permission left for: ${scopesNowWithoutDelegation.join(", ")} — run sign-eoa --scopes ${scopesNowWithoutDelegation.join(",")} to grant it again.`);
    log(wallet.ephemeral ? "\nDone. Your key was only held in a temporary vault, now deleted.\n" : "\nDone.\n");
    if (human) {
      const folder = dirname(String((Object.values(saved)[0] as any)?.file ?? ""));
      const files = Object.values(saved).map((v: any) => basename(String(v.file))).join(", ");
      say(`\n✓ Signed ${Object.keys(saved).length} permission(s) for ${account} on Intuition ${net.name}.`);
      say(`  Saved in ${folder.replace(homedir(), "~")}/  (${files})`);
      if (upgrade.upgraded) say(`  Your wallet was upgraded first: ${net.explorer}/tx/${upgrade.tx}`);
      if (revokedPrevious.length) say(`  Revoked ${revokedPrevious.length} earlier permission(s).`);
      if (earlier.length - revokedPrevious.length > 0) say(`  ${earlier.length - revokedPrevious.length} earlier permission(s) are still valid — run revoke to cancel them.`);
      if (scopesNowWithoutDelegation.length) say(`  No active permission left for: ${scopesNowWithoutDelegation.join(", ")}.`);
      if (setup) {
        if (deploy?.deployed) say(deploy.deployTx ? `  Your agent delegation account ${deploy.address} was created (paid by the agent): ${net.explorer}/tx/${deploy.deployTx}` : `  Your agent delegation account ${deploy.address} already exists.`);
        else if (deploy) say(`  Your agent delegation account ${deploy.address} could not be created now (${deploy.failure}). Your agent will try again.`);
        say(`\n  Next: back in the chat, tell your agent it's done. It opens your Quest profile in your browser:`);
        say(`  set your day-to-day limits there and sign with your wallet. Your agent gets them back by itself —`);
        say(`  there is nothing to copy or paste.`);
        say(`  (Your setup is saved in ${setup.file.replace(homedir(), "~")}. It holds no key: only your agent delegation`);
        say(`  account can use it, and only your wallet owns that account.)`);
      } else say(`  Back in the chat, tell your agent it's done.`);
      return;
    }
    out({
      status: "ok",
      chain: net.name,
      path: "b3",
      account,
      agent,
      ...(via && setup && deploy ? { via: "agent-delegation-account", ...accountDeployJson(deploy), setupCode: setup.code, setupCodeFile: setup.file, setupCodeScopes: setup.scopes } : {}),
      upgrade,
      delegations: saved,
      previousStillValid: earlier.length - revokedPrevious.length,
      ...(scopesNowWithoutDelegation.length ? { scopesNowWithoutDelegation } : {}),
      revokedPrevious,
      ...(Object.values(revokeResults).some((v) => v.startsWith("FAILED")) ? { revokeFailures: revokeResults } : {}),
      ...(sponsoredFees ? { feesSponsoredByAgent: sponsoredFees } : {}),
      keyHandling: wallet.ephemeral ? "temporary vault, deleted" : `OWS wallet "${wallet.name}" — still imported`,
      ...(wallet.ephemeral ? {} : { next: `the user deletes the imported key: ows wallet delete --wallet ${wallet.name} --confirm` }),
      ...(setup ? { nextQuest: "the agent runs await-link --chain …: it opens the member's Quest profile with this setup, the member sets the day-to-day limits there and signs, and the limits come back to the agent (fallback when the browser cannot reach the agent: setup-code, then import-link)" } : {}),
    });
  });
});
