/**
 * Quest vote delegation end-to-end, on a fork of the chain the Quest contracts are deployed on:
 * the signer state (`quest-delegation`), the check for carried voices (`quest-voices`) with its memory, and
 * `quest-relay` (dry run, yes, no, the publisher down then back, relays brought up to date, revocation).
 *
 * The chain is real (the framework's accounts, the DelegationManager, the QuestVoteEnforcer address, the
 * EntryPoint): accounts are deployed, the agent is added as a signer by a user operation of the member's
 * delegation account signed by the member's wallet (what the Quest profile's "Add my agent as a signer"
 * does), relays are checked through ERC-1271 and revoked through `EntryPoint.handleOps`.
 * The two web services are stand-ins served by this test: the Intuition indexer (the few query shapes the
 * skill sends, answered from a list in memory) and the Quest publisher (same requests, checks and answers
 * as `apps/web/src/routes/resources/publish-delegation.ts`, minus pinning and the on-chain claim).
 * Fork only:
 *
 *   anvil --fork-url https://testnet.rpc.intuition.systems/http --chain-id 13579 --port 8546 --hardfork prague
 *   E2E_RPC=http://127.0.0.1:8546 node --import tsx test/e2e-quest-delegation.ts
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { Implementation } from "@metamask/smart-accounts-kit";
import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import { createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseEther, stringToHex, toHex, zeroHash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, serializeSignature, sign, type PrivateKeyAccount } from "viem/accounts";
import { delegationDigest, delegationHash, randomSalt, type Delegation } from "../src/core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../src/core/networks.js";
import { buildUserOp, handleOpsCall, multiSigAbi, userOpDigest, userOpHash, userOpOutcome } from "../src/core/quest-signer.js";
import { decodeManagerPublication, deriveDelegationAccount, deriveVotingAccount, encodeLinkedTerms, encodeManagerLinkTerms, encodeManagerPublication, managerSalt, questConfig, type PublicationKind } from "../src/core/quest-voice.js";
import { LIVE, ROOT, check, done, fork, isolatedEnv, type Result } from "./harness.js";

if (LIVE) throw new Error("e2e-quest-delegation is fork-only");
const RPC = process.env.E2E_RPC ?? "http://127.0.0.1:8546";
const CHAIN = process.env.E2E_CHAIN ?? "testnet";
const net = resolveNetwork(CHAIN);
const config = questConfig(net);
const f = fork(RPC, net.chain);
const PUBLISHER = getAddress(config.publisher!);
const PREDICATE = ("0x" + "d7".repeat(32)) as Hex; // the stand-in indexer's `delegates to` atom

console.log(`Quest vote delegation e2e on ${CHAIN} via ${RPC}`);

// ───────────────────────────── the stand-in indexer and publisher ─────────────────────────────

type Row = { term_id: Hex; created_at: string; creator_id: Address; predicate_id: Hex; subject_id: Hex | null; object_id: Hex | null; description: string; objectData: string | null; holds: boolean };
const rows: Row[] = [];
let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
const atomIdAbi = parseAbi(["function calculateAtomId(bytes data) pure returns (bytes32)"]);
const atomIds = new Map<string, Hex>();
async function accountAtom(wallet: Address): Promise<Hex> {
  const key = getAddress(wallet);
  if (!atomIds.has(key)) atomIds.set(key, await f.client.readContract({ address: config.multivault, abi: atomIdAbi, functionName: "calculateAtomId", args: [stringToHex(key)] }));
  return atomIds.get(key)!;
}

/** Publishes a link of a chain the way it lands on the graph: `(thing, delegates to, account)` or `(account, has delegation manager, thing)`. */
async function publish(kind: PublicationKind, from: Address, to: Address, delegation: Delegation, creator: Address, holds = false): Promise<Hex> {
  const thing = encodeManagerPublication({ chainId: net.chainId, kind, from, to, delegation });
  const term_id = keccak256(stringToHex(`${kind}:${delegationHash(delegation)}:${creator}:${rows.length}`));
  const account = await accountAtom(to);
  rows.unshift(
    kind === "manager-link"
      ? { term_id, created_at: stamp(), creator_id: creator, predicate_id: config.hasDelegationManagerId!, subject_id: account, object_id: null, description: thing.description, objectData: null, holds }
      : { term_id, created_at: stamp(), creator_id: creator, predicate_id: PREDICATE, subject_id: null, object_id: account, description: thing.description, objectData: getAddress(to), holds },
  );
  return term_id;
}

const eq = (a: string | null, b: unknown) => typeof b === "string" && a !== null && a.toLowerCase() === b.toLowerCase();
function matches(row: Row, where: any): boolean {
  for (const [k, v] of Object.entries<any>(where ?? {})) {
    if (k === "_or") {
      if (!(v as any[]).some((w) => matches(row, w))) return false;
    } else if (k === "predicate_id" || k === "object_id" || k === "subject_id" || k === "creator_id") {
      if (!eq(row[k], v._eq)) return false;
    } else if (k === "subject") {
      const like = String(v.value.thing.description._ilike).replaceAll("%", "").toLowerCase();
      if (!row.description.toLowerCase().includes(like)) return false;
    } else throw new Error(`the stand-in indexer does not know the filter "${k}"`);
  }
  return true;
}

const seen = { queries: 0, publishCookies: [] as string[], unpublished: [] as Hex[] };
let publisherUp = true;
const body = (req: IncomingMessage) =>
  new Promise<any>((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(JSON.parse(s || "null")));
  });
const disabledAbi = parseAbi(["function disabledDelegations(bytes32 hash) view returns (bool)"]);

const server = createServer(async (req, res) => {
  const send = (status: number, json: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };
  try {
    const input = await body(req);
    if (req.url === "/graphql") {
      seen.queries++;
      const { query, variables } = input as { query: string; variables: any };
      if (query.includes("GetAtomsByLabel")) return send(200, { data: { atoms: variables.label === "delegates to" ? [{ term_id: PREDICATE, type: "Thing" }] : [] } });
      const page = rows.filter((r) => matches(r, variables.where)).slice(variables.offset, variables.offset + variables.limit);
      const base = (r: Row) => ({ term_id: r.term_id, created_at: r.created_at, creator_id: r.creator_id, positions: r.holds && eq(PUBLISHER, variables.publisher) ? [{ shares: "1" }] : [] });
      if (query.includes("QuestManagerLinks")) return send(200, { data: { triples: page.map((r) => ({ ...base(r), object: { value: { thing: { description: r.description } } } })) } });
      if (query.includes("QuestDelegations")) return send(200, { data: { triples: page.map((r) => ({ ...base(r), subject: { value: { thing: { description: r.description } } }, object: { data: r.objectData } })) } });
      return send(200, { errors: [{ message: "the stand-in indexer does not know this query" }] });
    }
    const cookie = /(?:^|;\s*)bp-wallet=(0x[0-9a-fA-F]{40})/.exec(req.headers.cookie ?? "")?.[1] as Address | undefined;
    if (req.url === "/resources/publish-delegation") {
      // as the route: a connected wallet, a version-2 payload, a requester that signs for the delegator account
      if (!cookie) return send(401, { error: "Connect your wallet first." });
      seen.publishCookies.push(cookie);
      if (!publisherUp) return send(503, { error: "The Quest publisher is not configured." });
      const p = input?.version === 2 ? decodeManagerPublication(input.payload) : null;
      if (!p) return send(400, { error: "Invalid request." });
      const signs = await f.client.readContract({ address: p.delegation.delegator, abi: multiSigAbi, functionName: "isSigner", args: [cookie] }).catch(() => false);
      if (!signs) return send(403, { error: "You do not sign for this delegation account." });
      const term = await publish(p.kind, p.from, p.to, p.delegation, PUBLISHER, true);
      return send(200, { publisher: PUBLISHER, tripleId: term, atoms: [term], triple: true, transactions: [{ part: "triple", hash: keccak256(term) }], accountLinks: [] });
    }
    if (req.url === "/resources/unpublish-delegations") {
      if (!cookie) return send(401, { error: "Connect your wallet first." });
      for (const id of input.tripleIds as Hex[]) {
        const row = rows.find((r) => eq(r.term_id, id));
        const p = row && decodeManagerPublication(row.description);
        if (row && p && (await f.client.readContract({ address: FRAMEWORK.delegationManager, abi: disabledAbi, functionName: "disabledDelegations", args: [p.delegation.hash] }))) {
          row.holds = false;
          seen.unpublished.push(id);
        }
      }
      return send(200, { withdrawals: [] });
    }
    send(404, { error: "not found" });
  } catch (e: any) {
    send(500, { error: String(e?.message ?? e) });
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PORT = (server.address() as any).port as number;
const QUEST_URL = `http://127.0.0.1:${PORT}/app/profile`;
const env = isolatedEnv({ INTUITION_RPC_URL: RPC, INTUITION_CHAIN: CHAIN, INTUITION_GRAPHQL_URL: `http://127.0.0.1:${PORT}/graphql` });

/** Like the harness's `run`, but without blocking this process: it serves the indexer and the publisher. */
function run(cmd: string, ...args: string[]): Promise<Result> {
  if (!["provision-agent"].includes(cmd) && !args.includes("--chain")) args = [...args, "--chain", CHAIN];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "run.mjs"), cmd, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", () => {
      const last = stdout.trim().split("\n").filter(Boolean).pop();
      if (!last) return reject(new Error(`${cmd}: no output\nstderr: ${stderr}`));
      try {
        resolve(JSON.parse(last));
      } catch {
        reject(new Error(`${cmd}: non-JSON output ${last}\nstderr: ${stderr}`));
      }
    });
  });
}

// ───────────────────────────── the people ─────────────────────────────

type Person = { key: PrivateKeyAccount; pk: Hex; wallet: Address; voting: Address; da: Address };
async function person(): Promise<Person> {
  const pk = generatePrivateKey();
  const key = privateKeyToAccount(pk);
  return { key, pk, wallet: key.address, voting: await deriveVotingAccount(key.address), da: (await deriveDelegationAccount(key.address)).address };
}
const signFor = async (p: Person, d: Delegation): Promise<Delegation> => ({ ...d, signature: serializeSignature(await sign({ hash: delegationDigest(d, net.chainId), privateKey: p.pk })) });
const send = async (p: Person, to: Address, data: Hex, gas?: bigint) => {
  const w = createWalletClient({ account: p.key, chain: net.chain, transport: http(RPC) });
  const hash = await w.sendTransaction({ account: p.key, chain: net.chain, to, data, value: 0n, ...(gas ? { gas } : {}) });
  return f.client.waitForTransactionReceipt({ hash });
};
const IMPLEMENTATIONS = { MultiSigDeleGatorImpl: FRAMEWORK.multiSigDeleGatorImpl, HybridDeleGatorImpl: FRAMEWORK.hybridDeleGatorImpl, EIP7702StatelessDeleGatorImpl: FRAMEWORK.eip7702StatelessDeleGatorImpl } as any;
/** Deploys the person's voting account and delegation account v1, as the Quest profile does at onboarding. */
async function onboard(p: Person) {
  const voting = await getCounterfactualAccountData({ factory: FRAMEWORK.simpleFactory, implementations: IMPLEMENTATIONS, implementation: Implementation.Hybrid, deployParams: [p.wallet, [], [], []], deploySalt: "0x" });
  const da = await getCounterfactualAccountData({ factory: FRAMEWORK.simpleFactory, implementations: IMPLEMENTATIONS, implementation: Implementation.MultiSig, deployParams: [[p.wallet], 1n], deploySalt: managerSalt(1) });
  await send(p, FRAMEWORK.simpleFactory, voting.factoryData);
  await send(p, FRAMEWORK.simpleFactory, da.factoryData);
}
/** The person's manager link: voting account → delegation account, signed by the wallet, published by it. */
async function managerLink(p: Person, capTrust: string): Promise<Delegation> {
  const link = await signFor(p, { delegate: p.da, delegator: p.voting, authority: FRAMEWORK.rootAuthority, caveats: [{ enforcer: config.enforcer, terms: encodeManagerLinkTerms({ wallet: p.wallet, domainId: config.collectionId, capPerQuest: parseEther(capTrust), manager: p.da }), args: "0x" }], salt: randomSalt(), signature: "0x" });
  await publish("manager-link", p.wallet, p.wallet, link, p.wallet);
  return link;
}
/** `from` delegates its own voice to `to`, up to `capTrust` per quest: signed by its wallet for its delegation account, published by it. */
async function delegate(from: Person, link: Delegation, to: Person, toLink: Delegation | null, capTrust: string): Promise<Delegation> {
  const d = await signFor(from, { delegate: to.da, delegator: from.da, authority: delegationHash(link), caveats: [{ enforcer: config.enforcer, terms: encodeLinkedTerms({ wallet: from.wallet, domainId: config.collectionId, capPerQuest: parseEther(capTrust), delegateLink: toLink ? delegationHash(toLink) : zeroHash }), args: "0x" }], salt: randomSalt(), signature: "0x" });
  await publish("delegation", from.wallet, to.wallet, d, from.wallet);
  return d;
}

const prov = await run("provision-agent");
const agent = prov.agent as Address;
await f.fund(agent, "1");
const [A, B, C, D, E, F] = await Promise.all([person(), person(), person(), person(), person(), person()]);
for (const p of [A, B, E]) await f.fund(p!.wallet, "10");
const [owner, member, delegateC, delegateD, owner2, delegateF] = [A!, B!, C!, D!, E!, F!];
const who = ["--account", member.wallet];
/** The entry of a list that names this delegate's wallet (lists follow the graph's order, newest first). */
const forWallet = (list: any[], p: Person, field = "to") => list.find((x) => x[field] === p.wallet);
const caps = (list: any[]) => Object.fromEntries(list.map((x) => [x.to, x.capPerQuest]));
console.log(`  member ${member.wallet} (delegation account ${member.da})\n  agent ${agent}`);

// 1. before the member set anything up ------------------------------------------------------------
const none = await run("quest-delegation", ...who, "--quest-url", QUEST_URL);
check("quest-delegation before onboarding: the default account, not deployed, nothing can be relayed", none.status === "ok" && none.delegationAccount?.address === member.da && none.delegationAccount.namedBy === "default" && none.delegationAccount.deployed === false && none.canRelay === false && none.blockedBy === "delegation_account_not_deployed", none);
check("…the Quest address given once is remembered", none.questUrl === QUEST_URL && none.questUrlFrom === "flag" && JSON.parse(readFileSync(join(env.INTUITION_HOME!, "delegations", String(net.chainId), member.wallet.toLowerCase(), "quest.json"), "utf8")).questUrl === QUEST_URL);
const empty = await run("quest-voices", ...who);
check("quest-voices with nothing carried: nothing new, say nothing", empty.status === "ok" && empty.voices.length === 0 && empty.new.length === 0 && empty.delegates.length === 0 && /nothing new/.test(empty.next) && empty.questUrl === QUEST_URL, empty);

// 2. everyone onboards; A delegates to the member; the member has two delegates ---------------------
for (const p of [owner, member, owner2]) await onboard(p);
const linkA = await managerLink(owner, "1");
const linkB = await managerLink(member, "5");
const linkC = await managerLink(delegateC, "2"); // C has set up delegation (its accounts need not exist to receive); D has not
const linkE = await managerLink(owner2, "2");
const voiceA = await delegate(owner, linkA, member, linkB, "0.4");
await delegate(member, linkB, delegateC, linkC, "3");
await delegate(member, linkB, delegateD, null, "1");
const hashA = delegationHash(voiceA);

const notSigner = await run("quest-delegation", ...who);
check("quest-delegation: the account the manager link names, genuine, threshold 1, the wallet its only signer", notSigner.delegationAccount?.namedBy === "manager link" && notSigner.delegationAccount.deployed && notSigner.delegationAccount.genuine && notSigner.delegationAccount.threshold === 1 && notSigner.delegationAccount.signers.length === 1 && notSigner.delegationAccount.walletIsSigner === true && notSigner.delegationAccount.agentIsSigner === false && notSigner.votingAccount === member.voting, notSigner);
check("…the agent is a plain wallet and is told what to ask for", notSigner.agent.plainWallet === true && notSigner.canRelay === false && notSigner.blockedBy === "signer_required" && notSigner.next.includes("Add my agent as a signer") && notSigner.next.includes(QUEST_URL) && notSigner.next.includes(agent) && notSigner.questUrlFrom === "stored", notSigner);

const first = await run("quest-voices", ...who);
const v1 = first.voices?.[0];
check("quest-voices works without the agent being a signer: one voice, who delegated, its limits", first.status === "ok" && first.voices.length === 1 && v1.hash === hashA && v1.owner === owner.wallet && v1.from === owner.wallet && v1.kind === "delegation" && v1.capPerQuest === "0.4" && v1.domain === "every quest" && v1.ownerBudget === "0" && v1.expiresAt === null && typeof v1.since === "string", first);
check("…it is new, relayable, to both delegates at their shares", v1.isNew === true && v1.canRelay === true && v1.relayState === "none" && v1.relayedTo.length === 0 && first.new.length === 1 && v1.wouldSign.length === 2 && caps(v1.wouldSign)[delegateC.wallet] === "0.3" && caps(v1.wouldSign)[delegateD.wallet] === "0.1", v1);
check("…the member's delegates are listed with their shares", first.delegates.length === 2 && forWallet(first.delegates, delegateC, "wallet").share === 75 && forWallet(first.delegates, delegateC, "wallet").capPerQuest === "3" && forWallet(first.delegates, delegateD, "wallet").share === 25, first.delegates);
check("…and next says to ask, and that relaying needs the signer step", first.signer.canSign === false && first.signer.blockedBy === "signer_required" && /ask ONE question/.test(first.next) && first.next.includes("Add my agent as a signer") && first.next.includes(`--decline --voice ${hashA}`) && /Never relay without a yes/.test(first.next), first.next);
const second = await run("quest-voices", ...who);
check("seen is not answered: the voice is still new at the next check, first seen once", second.voices[0].isNew === true && second.voices[0].firstSeenAt === first.voices[0].firstSeenAt && second.voices[0].answer === null, second.voices[0]);

const dry = await run("quest-relay", ...who, "--voice", hashA, "--dry-run");
const ds = forWallet(dry.wouldSign ?? [], delegateC);
check("quest-relay --dry-run prints what would be signed, decoded from the delegation, and signs nothing", dry.status === "ok" && dry.dryRun === true && dry.canSign === false && dry.wouldSign.length === 2 && ds.voiceOf === owner.wallet && ds.to === delegateC.wallet && ds.toDelegationAccount === delegateC.da && ds.signedFor === member.da && ds.capPerQuest === "0.3" && ds.delegateOnboarded === true && forWallet(dry.wouldSign, delegateD).delegateOnboarded === false && forWallet(dry.wouldSign, delegateD).capPerQuest === "0.1" && ds.delegation.authority === hashA && ds.delegation.caveats[0].decoded.wallet === owner.wallet && ds.typedData.domain.verifyingContract === FRAMEWORK.delegationManager && dry.wouldRevoke.length === 0, dry);
const early = await run("quest-relay", ...who, "--voice", hashA);
check("quest-relay without the signer step: asks for it, signs nothing, publishes nothing", early.status === "action_required" && early.code === "signer_required" && early.next.includes("Add my agent as a signer") && seen.publishCookies.length === 0 && rows.filter((r) => r.creator_id === PUBLISHER).length === 0 && !existsSync(join(env.INTUITION_HOME!, "delegations", String(net.chainId), member.wallet.toLowerCase(), "quest-relays.json")), early);
const to = await run("quest-relay", ...who, "--voice", hashA, "--to", delegateC.wallet);
check("there is no --to: a voice goes to all the member's delegates, as in their profile", to.status === "error" && to.code === "bad_argument" && /no --to/.test(to.reason ?? ""), to);

// 3. the member adds the agent as a signer (what the profile's button does) ------------------------
{
  const callData = encodeFunctionData({ abi: parseAbi(["function addSigner(address _newSigner)"]), functionName: "addSigner", args: [agent] });
  const op = await buildUserOp(f.client, { sender: member.da, callData, callGasLimit: 300_000n });
  const signature = serializeSignature(await sign({ hash: userOpDigest(op, net.chainId), privateKey: member.pk }));
  const call = handleOpsCall({ ...op, signature }, member.wallet);
  const receipt = await send(member, call.to, call.data, call.gas);
  const outcome = userOpOutcome(receipt.logs, userOpHash(net.chainId, { ...op, signature }));
  check("the member's wallet adds the agent by a user operation of the delegation account: addSigner(agent)", receipt.status === "success" && outcome.ok, outcome);
}
const signer = await run("quest-delegation", ...who);
check("quest-delegation: the agent key now signs for the account, which is still the member's at threshold 1", signer.delegationAccount?.agentIsSigner === true && signer.delegationAccount.walletIsSigner === true && signer.delegationAccount.signers.length === 2 && signer.delegationAccount.threshold === 1 && signer.canRelay === true && signer.blockedBy === undefined && signer.agent.plainWallet === true, signer);

// 4. the member says yes; the publisher is down, then back -------------------------------------------
publisherUp = false;
const down = await run("quest-relay", ...who, "--voice", hashA);
const relaysFile = () => Object.values<any>(JSON.parse(readFileSync(join(env.INTUITION_HOME!, "delegations", String(net.chainId), member.wallet.toLowerCase(), "quest-relays.json"), "utf8")).relays);
check("the publisher down: the relay is signed and kept, the member is told what they can do", down.status === "action_required" && down.code === "publish_unavailable" && down.signedKept === true && [delegateC.wallet, delegateD.wallet].includes(down.to) && down.relayed.length === 0 && /try again later/.test(down.next) && /pinning_configuration_required/.test(down.next) && down.publication.mustBeCreatedBy === member.wallet && down.publication.thing.name === `Quest relay ${down.relay}` && down.publication.claim.object.account === down.to, down);
check("…one signed relay on record, none published, the member not yet marked as having answered", relaysFile().length === 1 && relaysFile()[0].state === "signed" && rows.filter((r) => r.creator_id === PUBLISHER).length === 0 && (await run("quest-voices", ...who)).voices[0].isNew === true);
check("…the publisher was asked in the agent's name", seen.publishCookies.length === 1 && seen.publishCookies[0] === agent, seen.publishCookies);

publisherUp = true;
const yes = await run("quest-relay", ...who, "--voice", hashA);
check("the publisher back: both relays published; the kept one is not signed again", yes.status === "ok" && yes.action === "relayed" && yes.relayed.length === 2 && yes.relayed[0].relay === down.relay && yes.relayed[0].to === down.to && yes.relayed[0].signedNow === false && yes.relayed[1].signedNow === true && caps(yes.relayed)[delegateC.wallet] === "0.3" && caps(yes.relayed)[delegateD.wallet] === "0.1" && yes.relayed.every((r: any) => r.publishedBy === "quest-publisher" && r.voiceOf === owner.wallet) && yes.revoked.length === 0, yes);
check("…records say published", relaysFile().length === 2 && relaysFile().every((r) => r.state === "published" && r.tripleId));
const published = rows.filter((r) => r.creator_id === PUBLISHER).map((r) => decodeManagerPublication(r.description)!);
const erc1271 = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const accepted = await Promise.all(published.map((p) => f.client.readContract({ address: member.da, abi: erc1271, functionName: "isValidSignature", args: [delegationDigest(p.delegation, net.chainId), p.delegation.signature] })));
check("…what was published: two relays from the member's delegation account, standing on A's delegation, whose agent signatures the account accepts on chain", published.length === 2 && published.every((p) => p.kind === "relay" && p.from === member.wallet && p.delegation.delegator === member.da && p.delegation.authority === hashA) && accepted.every((a) => a === "0x1626ba7e"), { published, accepted });

const after = await run("quest-voices", ...who);
const va = after.voices[0];
check("quest-voices after the yes: nothing new, the voice is passed on to both delegates (read back from the graph and verified)", after.new.length === 0 && after.outdated.length === 0 && va.isNew === false && va.answer === "relayed" && typeof va.relayedAt === "string" && va.relayState === "done" && va.relayedTo.length === 2 && va.wouldSign.length === 0 && /nothing new/.test(after.next), after);
const repeat = await run("quest-relay", ...who, "--voice", hashA);
check("relaying again signs nothing", repeat.status === "ok" && repeat.relayed.length === 0 && repeat.alreadyUpToDate.length === 1 && relaysFile().length === 2, repeat);

// 5. a second voice arrives; the member says no ------------------------------------------------------
const voiceE = await delegate(owner2, linkE, member, linkB, "1");
const hashE = delegationHash(voiceE);
const arrived = await run("quest-voices", ...who);
check("a new voice is the only one reported as new", arrived.voices.length === 2 && arrived.new.length === 1 && arrived.new[0] === hashE && arrived.signer.canSign === true && arrived.next.includes(`quest-relay --chain ${CHAIN} --voice ${hashE}`) && arrived.next.includes(owner2.wallet), arrived);
const no = await run("quest-relay", ...who, "--decline", "--voice", hashE);
check("--decline records the no and signs nothing", no.status === "ok" && no.action === "declined" && no.declined[0].voice === hashE && typeof no.declined[0].declinedAt === "string" && relaysFile().length === 2 && seen.publishCookies.length === 3, no);
const quiet = await run("quest-voices", ...who);
const ve = quiet.voices.find((v: any) => v.hash === hashE);
check("a declined voice is not asked about again", quiet.new.length === 0 && ve.isNew === false && ve.answer === "declined" && ve.declinedAt === no.declined[0].declinedAt && ve.relayState === "none" && /nothing new/.test(quiet.next), quiet);
const unknown = await run("quest-relay", ...who, "--voice", "0x" + "12".repeat(32));
check("a hash that is not a carried voice is refused", unknown.status === "error" && unknown.code === "voice_not_found", unknown);

// 6. the member's delegates change --------------------------------------------------------------------
await delegate(member, linkB, delegateF, null, "1");
const moved = await run("quest-voices", ...who);
const me = moved.voices.find((v: any) => v.hash === hashE);
const ma = moved.voices.find((v: any) => v.hash === hashA);
check("something changed: the declined voice is asked about again, and says why", moved.new.length === 1 && moved.new[0] === hashE && me.isNew === true && me.askedAgainBecause === "delegates_changed" && me.declinedAt === no.declined[0].declinedAt && moved.delegates.length === 3, moved);
check("…and the voice already said yes to is reported as no longer matching, not as new", ma.isNew === false && ma.relayState === "partial" && moved.outdated.length === 1 && moved.outdated[0] === hashA && ma.wouldRevoke.length === 2 && ma.wouldSign.length === 3 && /bring the relays up to date/.test(moved.next), ma);
const dry2 = await run("quest-relay", ...who, "--voice", hashA, "--dry-run");
check("--dry-run of the update: two relays to revoke, three to sign, the agent's gas named", dry2.wouldRevoke.length === 2 && dry2.wouldSign.length === 3 && /TRUST of gas/.test(dry2.cost) && dry2.canSign === true, dry2);
const balanceBefore = await f.client.getBalance({ address: agent });
const update = await run("quest-relay", ...who, "--voice", hashA);
check("the update: the two outdated relays revoked by user operations the agent key signed and sent, three relays at the new shares", update.status === "ok" && update.revoked.length === 2 && update.relayed.length === 3 && update.revoked.every((r: any) => /^0x[0-9a-f]{64}$/.test(r.tx) && r.unpublishAsked === true) && caps(update.relayed)[delegateC.wallet] === "0.24" && caps(update.relayed)[delegateD.wallet] === "0.08" && caps(update.relayed)[delegateF.wallet] === "0.08", update);
const disabled = (hash: Hex) => f.client.readContract({ address: FRAMEWORK.delegationManager, abi: disabledAbi, functionName: "disabledDelegations", args: [hash] });
check("…the old relays are disabled on chain, the publisher withdrew from them, the agent paid the gas", (await Promise.all(yes.relayed.map((r: any) => disabled(r.relay)))).every(Boolean) && seen.unpublished.length === 2 && (await f.client.getBalance({ address: agent })) < balanceBefore && !(await disabled(hashA)));
const settled = await run("quest-voices", ...who);
const sa = settled.voices.find((v: any) => v.hash === hashA);
check("…and the voice reads as passed on to the three delegates", sa.relayState === "done" && sa.relayedTo.length === 3 && settled.outdated.length === 0 && settled.new.length === 1, sa);
const state = await f.client.readContract({ address: member.da, abi: multiSigAbi, functionName: "getSigners" });
check("the account's signers and threshold are untouched by all of this", state.length === 2 && (await f.client.readContract({ address: member.da, abi: multiSigAbi, functionName: "getThreshold" })) === 1n, state);

// 7. the member stops passing a voice on ---------------------------------------------------------------
const nothing = await run("quest-relay", ...who, "--revoke", "--voice", hashE);
check("--revoke with no relay of that voice: nothing to revoke", nothing.status === "error" && nothing.code === "nothing_to_revoke", nothing);
const stop = await run("quest-relay", ...who, "--revoke", "--voice", hashA);
check("--revoke ends the three relays of the voice on chain", stop.status === "ok" && stop.action === "revoked" && stop.revoked.length === 3 && (await Promise.all(update.relayed.map((r: any) => disabled(r.relay)))).every(Boolean), stop);
const ended = await run("quest-voices", ...who);
const ea = ended.voices.find((v: any) => v.hash === hashA);
check("…the member still carries the voice, it is no longer passed on, and it is not asked about again", ea.relayState === "none" && ea.relayedTo.length === 0 && ea.answer === "declined" && ea.isNew === false && ended.outdated.length === 0, ea);

// 8. the owner takes the voice back; the member removes the agent -------------------------------------
{
  // A disables its delegation from its own delegation account (the profile's revoke)
  const callData = encodeFunctionData({ abi: parseAbi(["struct Caveat { address enforcer; bytes terms; bytes args; }", "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }", "function disableDelegation(Delegation delegation)"]), functionName: "disableDelegation", args: [voiceA] });
  const op = await buildUserOp(f.client, { sender: owner.da, callData, callGasLimit: 300_000n });
  const signature = serializeSignature(await sign({ hash: userOpDigest(op, net.chainId), privateKey: owner.pk }));
  const call = handleOpsCall({ ...op, signature }, owner.wallet);
  await send(owner, call.to, call.data, call.gas);
}
const gone = await run("quest-voices", ...who);
check("a voice its owner revoked is no longer carried (it is counted as ignored, never shown)", gone.voices.length === 1 && gone.voices[0].hash === hashE && gone.ignored?.count >= 1 && gone.ignored.faults.some((x: any) => x.kind === "chain"), gone);
{
  const callData = encodeFunctionData({ abi: parseAbi(["function removeSigner(address _oldSigner)"]), functionName: "removeSigner", args: [agent] });
  const op = await buildUserOp(f.client, { sender: member.da, callData, callGasLimit: 300_000n });
  const signature = serializeSignature(await sign({ hash: userOpDigest(op, net.chainId), privateKey: member.pk }));
  const call = handleOpsCall({ ...op, signature }, member.wallet);
  await send(member, call.to, call.data, call.gas);
}
const removed = await run("quest-delegation", ...who);
const refused = await run("quest-relay", ...who, "--voice", hashE);
check("once the member removes the agent, it is told so and can sign nothing for the account", removed.delegationAccount.agentIsSigner === false && removed.blockedBy === "signer_required" && refused.status === "action_required" && refused.code === "signer_required", { removed, refused });
check("the agent's wallet is still a plain wallet", ((await f.client.getCode({ address: agent })) ?? "0x") === "0x");
const status = await run("status", ...who);
check("status still answers for this wallet", status.status === "ok" || status.status === "action_required", status);
check("the indexer stand-in was only ever read", seen.queries > 0 && toHex(seen.queries).length > 2);

server.close();
done();
