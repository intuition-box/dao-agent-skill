/**
 * Quest variant ("agent delegation account"). Instead of delegating wallet → agent directly:
 *
 *   wallet (7702 EOA) ──ceiling──▶ agent delegation account ──working link──▶ agent wallet
 *
 *  - The agent delegation account is a MetaMask HybridDeleGator owned by the user's wallet alone (no
 *    passkey), at a counterfactual address derived from the wallet. (Not a MultiSigDeleGator: that one
 *    refuses signers that have code, and a wallet upgraded with EIP-7702 has code.)
 *  - The ceiling is signed in the user's terminal (`sign-eoa --via-account`): the usual scope caveats plus
 *    a RedeemerEnforcer caveat naming the agent's wallet.
 *  - The working link is signed by the user's wallet in the Quest web app and can only tighten the
 *    ceiling. The skill never signs it: the Quest profile sends a "link code" to the local listener of
 *    `await-link` (or the member pastes it, `import-link`); the same checks run either way.
 *  - The agent redeems the chain [link, ceiling] (leaf first); the call runs as the user's wallet.
 *
 * Exchange formats (shared with the Quest app), one line each: `<prefix>.<base64url(UTF-8 JSON), no padding>`.
 */
import { Implementation } from "@metamask/smart-accounts-kit";
import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import { getAddress, isAddress, isHex, keccak256, stringToHex, toHex, type Address, type Hex, type PublicClient } from "viem";
import { delegationManagerAbi, hybridAbi } from "./abi.js";
import { accountKind } from "./client.js";
import { delegationDigest, delegationHash, fromJson, toJson, type Caveat, type Delegation } from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import type { CeilingRecord, LinkLimits, LinkRecord, QuestScope } from "./store.js";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const E = FRAMEWORK.enforcers;

// ───────────────────────────── the agent delegation account ─────────────────────────────

/** CREATE2 salt of every agent delegation account: keccak256(utf8("quest.agent-delegation-account.v1")). */
export const QUEST_ACCOUNT_SALT: Hex = keccak256(stringToHex("quest.agent-delegation-account.v1"));

/**
 * Counterfactual agent delegation account of `wallet`: SimpleFactory CREATE2, ERC1967Proxy to
 * HybridDeleGatorImpl, `initialize(wallet, [], [], [])` (no passkey). Same derivation as the Quest app
 * (the kit's `getCounterfactualAccountData`), with the v1.3.0 addresses pinned in FRAMEWORK. Built like
 * the B2 smart account (`hybrid.ts`) but with its own salt (B2 uses the empty salt), so the two can never
 * be the same address. `factoryData` is the SimpleFactory call that deploys it.
 */
export async function agentDelegationAccount(wallet: Address): Promise<{ address: Address; factoryData: Hex }> {
  const r = await getCounterfactualAccountData({
    factory: FRAMEWORK.simpleFactory,
    // Only the Hybrid implementation is read; the others are named so a wrong `implementation` can't pick up a stray address.
    implementations: {
      HybridDeleGatorImpl: FRAMEWORK.hybridDeleGatorImpl,
      EIP7702StatelessDeleGatorImpl: FRAMEWORK.eip7702StatelessDeleGatorImpl,
    } as Parameters<typeof getCounterfactualAccountData>[0]["implementations"],
    implementation: Implementation.Hybrid,
    deployParams: [getAddress(wallet), [], [], []],
    deploySalt: QUEST_ACCOUNT_SALT,
  });
  return { address: getAddress(r.address), factoryData: r.factoryData };
}

// ───────────────────────────── exchange codes ─────────────────────────────

export const SETUP_PREFIX = "quest-agent-setup.v1";
export const LINK_PREFIX = "quest-agent-link.v1";

/** Delegation as it travels in the codes: `salt` is a 0x-prefixed 32-byte hex string. */
export type CodeDelegation = { delegate: Address; delegator: Address; authority: Hex; caveats: Caveat[]; salt: Hex; signature: Hex };
type CodeBody = { v: 1; chainId: number; wallet: Address; agent: Address; account: Address };
export type SetupCode = CodeBody & { ceilings: CodeDelegation[] };
export type LinkCode = CodeBody & { links: CodeDelegation[] };

export class QuestError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (code: string, message: string): never => {
  throw new QuestError(code, message);
};

export const toCodeDelegation = (d: Delegation): CodeDelegation => ({
  delegate: d.delegate,
  delegator: d.delegator,
  authority: d.authority,
  caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args })),
  salt: toHex(d.salt, { size: 32 }),
  signature: d.signature,
});

const encodeCode = (prefix: string, body: unknown) => `${prefix}.${Buffer.from(JSON.stringify(body), "utf8").toString("base64url")}`;

export function encodeSetupCode(c: Omit<SetupCode, "v">): string {
  return encodeCode(SETUP_PREFIX, { v: 1, chainId: c.chainId, wallet: c.wallet, agent: c.agent, account: c.account, ceilings: c.ceilings });
}

/** The Quest app produces link codes; the skill encodes them only in tests. */
export function encodeLinkCode(c: Omit<LinkCode, "v">): string {
  return encodeCode(LINK_PREFIX, { v: 1, chainId: c.chainId, wallet: c.wallet, agent: c.agent, account: c.account, links: c.links });
}

const MAX_CODE_LENGTH = 64_000;

function parseDelegation(x: any, where: string, bad: string): Delegation {
  const no = (why: string) => refuse(bad, `${where}: ${why}`);
  if (!x || typeof x !== "object" || Array.isArray(x)) no("not an object");
  for (const k of ["delegate", "delegator"]) if (typeof x[k] !== "string" || !isAddress(x[k], { strict: false })) no(`"${k}" is not an address`);
  if (typeof x.authority !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x.authority)) no(`"authority" is not a 32-byte hex value`);
  if (typeof x.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x.salt)) no(`"salt" is not a 0x-prefixed 32-byte hex string`);
  if (typeof x.signature !== "string" || !isHex(x.signature) || x.signature.length % 2 !== 0) no(`"signature" is not hex`);
  if (!Array.isArray(x.caveats)) no(`"caveats" is not a list`);
  const caveats: Caveat[] = x.caveats.map((c: any, i: number) => {
    if (!c || typeof c !== "object") no(`caveat ${i} is not an object`);
    if (typeof c.enforcer !== "string" || !isAddress(c.enforcer, { strict: false })) no(`caveat ${i}: "enforcer" is not an address`);
    for (const k of ["terms", "args"]) if (typeof c[k] !== "string" || !isHex(c[k]) || c[k].length % 2 !== 0) no(`caveat ${i}: "${k}" is not hex`);
    return { enforcer: getAddress(c.enforcer), terms: c.terms.toLowerCase() as Hex, args: c.args.toLowerCase() as Hex };
  });
  return {
    delegate: getAddress(x.delegate),
    delegator: getAddress(x.delegator),
    authority: x.authority.toLowerCase() as Hex,
    caveats,
    salt: BigInt(x.salt),
    signature: x.signature as Hex,
  };
}

type Decoded = { chainId: number; wallet: Address; agent: Address; account: Address; delegations: Delegation[] };

function decodeCode(code: string, prefix: string, other: string, field: "links" | "ceilings", bad: string): Decoded {
  const text = code.trim();
  if (text.length > MAX_CODE_LENGTH) refuse(bad, "the code is too long");
  const dot = text.lastIndexOf(".");
  const head = dot > 0 ? text.slice(0, dot) : "";
  if (head === other) refuse("wrong_code_type", `this is a ${other === SETUP_PREFIX ? "setup code (the one you paste in your Quest profile)" : "link code"}, not a ${prefix === LINK_PREFIX ? "link code" : "setup code"}`);
  if (head !== prefix) {
    const family = prefix.slice(0, prefix.lastIndexOf(".v"));
    if (head.startsWith(`${family}.v`)) refuse("unsupported_version", `this code is version "${head.slice(family.length + 1)}"; this skill reads ${prefix} — update the skill`);
    refuse(bad, `the code must start with "${prefix}."`);
  }
  const payload = text.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) refuse(bad, "the part after the prefix is not base64url (was the code cut or wrapped when copied?)");
  let body: any;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    refuse(bad, "the code does not decode to JSON (was it cut when copied?)");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) refuse(bad, "the code does not hold a JSON object");
  if (body.v !== 1) refuse("unsupported_version", `the code says version ${JSON.stringify(body.v)}; this skill reads version 1`);
  if (!Number.isInteger(body.chainId)) refuse(bad, `"chainId" is not a number`);
  for (const k of ["wallet", "agent", "account"]) if (typeof body[k] !== "string" || !isAddress(body[k], { strict: false })) refuse(bad, `"${k}" is not an address`);
  if (!Array.isArray(body[field]) || body[field].length === 0) refuse(bad, `"${field}" is missing or empty`);
  if (body[field].length > 8) refuse(bad, `too many ${field}`);
  return {
    chainId: body.chainId,
    wallet: getAddress(body.wallet),
    agent: getAddress(body.agent),
    account: getAddress(body.account),
    delegations: body[field].map((d: unknown, i: number) => parseDelegation(d, `${field}[${i}]`, bad)),
  };
}

/** Decode a link code (shape only — `checkLink*` decide whether it is acceptable). Throws QuestError. */
export const decodeLinkCode = (code: string): Decoded => decodeCode(code, LINK_PREFIX, SETUP_PREFIX, "links", "bad_link_code");
export const decodeSetupCode = (code: string): Decoded => decodeCode(code, SETUP_PREFIX, LINK_PREFIX, "ceilings", "bad_setup_code");

// ───────────────────────────── ceilings ─────────────────────────────

const selectorsOf = (terms: Hex): Hex[] => (terms.slice(2).match(/.{8}/g) ?? []).map((s) => `0x${s.toLowerCase()}` as Hex);
const timestampOf = (terms: Hex) => ({ after: BigInt("0x" + terms.slice(2, 34)), before: BigInt("0x" + terms.slice(34, 66)) });
const findCaveats = (d: Delegation, enforcer: Address) => d.caveats.filter((c) => same(c.enforcer, enforcer));

/** The single address a ceiling's RedeemerEnforcer caveat names, or null if it is missing or names anything else. */
export function ceilingRedeemer(ceiling: Delegation): Address | null {
  const r = findCaveats(ceiling, E.redeemer);
  if (r.length !== 1 || r[0]!.terms.length !== 2 + 40) return null;
  return getAddress(r[0]!.terms);
}

/** Selectors a ceiling allows (its AllowedMethodsEnforcer caveat). */
export function ceilingSelectors(ceiling: Delegation): Hex[] {
  const m = findCaveats(ceiling, E.allowedMethods);
  return m.length === 1 ? selectorsOf(m[0]!.terms) : [];
}

/**
 * Structural checks of a stored ceiling, from its signed struct (never from the record's summary):
 * untampered, root authority, wallet → that wallet's agent delegation account, redeemer = exactly `agent`.
 * Returns null when sound, else { code, reason }.
 */
export async function checkCeilingRecord(rec: CeilingRecord, net: Network, agent: Address): Promise<{ code: string; reason: string } | null> {
  const no = (code: string, reason: string) => ({ code, reason });
  if (rec.kind !== "ceiling") return no("tampered", "the record is not a ceiling");
  if (rec.chainId !== net.chainId) return no("wrong_chain", `the ceiling is for chain ${rec.chainId}, session is ${net.chainId}`);
  if (!same(rec.delegationManager, FRAMEWORK.delegationManager)) return no("wrong_manager", `unexpected DelegationManager ${rec.delegationManager}`);
  const d = fromJson(rec.delegation);
  if (!same(delegationHash(d), rec.delegationHash)) return no("tampered", "the stored ceiling hash does not match the ceiling struct");
  if (!same(d.delegator, rec.account) || !same(d.delegator, rec.delegator)) return no("tampered", "the ceiling must be signed by the account itself");
  if (!same(d.delegate, rec.delegate)) return no("tampered", "record delegate differs from the signed ceiling");
  if (!same(d.authority, FRAMEWORK.rootAuthority)) return no("tampered", "the ceiling is not a root delegation");
  const derived = (await agentDelegationAccount(rec.account)).address;
  if (!same(d.delegate, derived)) return no("tampered", `the ceiling is granted to ${d.delegate}, not to the wallet's agent delegation account ${derived}`);
  const redeemer = ceilingRedeemer(d);
  if (!redeemer) return no("tampered", "the ceiling does not restrict who can redeem it to one address");
  if (!same(redeemer, agent)) return no("wrong_delegate", `the ceiling can only be redeemed by ${redeemer}, agent is ${agent} (was the agent wallet changed? see provision-agent)`);
  return null;
}

// ───────────────────────────── working links ─────────────────────────────

/**
 * A working link may only tighten its ceiling: caveats ⊆ { AllowedMethods, NativeTokenTransferAmount,
 * Timestamp }, each at most once, methods a subset of the ceiling's. Pure — run at import and again
 * before every redemption. Returns the decoded limits; throws QuestError.
 */
export function checkLinkAgainstCeiling(link: Delegation, ceiling: Delegation, ctx: { account: Address; agent: Address }): LinkLimits {
  if (!same(link.delegator, ctx.account)) refuse("link_wrong_delegator", `the link is signed for ${link.delegator}, not the agent delegation account ${ctx.account}`);
  if (!same(link.delegate, ctx.agent)) refuse("link_wrong_delegate", `the link is granted to ${link.delegate}, not to this agent ${ctx.agent}`);
  if (!same(ceiling.delegate, ctx.account)) refuse("link_unknown_ceiling", "the ceiling is not granted to this agent delegation account");
  if (!same(link.authority, delegationHash(ceiling))) refuse("link_unknown_ceiling", "the link does not hang from this ceiling");

  const limits: LinkLimits = { methods: null, capWei: null, expiresAt: null, notBefore: null };
  const seen = new Set<string>();
  for (const c of link.caveats) {
    const key = c.enforcer.toLowerCase();
    if (seen.has(key)) refuse("link_bad_caveat", `the link repeats the restriction ${c.enforcer}`);
    seen.add(key);
    if (c.args !== "0x") refuse("link_bad_caveat", `the link carries unsigned extra data (args) on ${c.enforcer}`);
    const bytes = (c.terms.length - 2) / 2;
    if (same(c.enforcer, E.allowedMethods)) {
      if (bytes === 0 || bytes % 4 !== 0) refuse("link_bad_caveat", "the link's method list is malformed");
      const allowed = new Set(ceilingSelectors(ceiling));
      const methods = selectorsOf(c.terms);
      const extra = methods.filter((m) => !allowed.has(m));
      if (extra.length) refuse("link_widens_methods", `the link allows ${extra.join(", ")}, which the ceiling does not`);
      limits.methods = methods;
    } else if (same(c.enforcer, E.nativeTokenTransferAmount)) {
      if (bytes !== 32) refuse("link_bad_caveat", "the link's spending limit is malformed");
      limits.capWei = BigInt(c.terms).toString();
    } else if (same(c.enforcer, E.timestamp)) {
      if (bytes !== 32) refuse("link_bad_caveat", "the link's expiry is malformed");
      const { after, before } = timestampOf(c.terms);
      if (before > BigInt(Number.MAX_SAFE_INTEGER) || after > BigInt(Number.MAX_SAFE_INTEGER)) refuse("link_bad_caveat", "the link's expiry is out of range");
      limits.expiresAt = before === 0n ? null : Number(before);
      limits.notBefore = after === 0n ? null : Number(after);
    } else refuse("link_bad_caveat", `the link uses a restriction that working links may not carry: ${c.enforcer}`);
  }
  return limits;
}

/** The agent delegation account must be deployed, a HybridDeleGator, owned by the wallet, with no passkey. */
export async function checkAccountOnChain(client: PublicClient, account: Address, wallet: Address): Promise<{ code: string; reason: string } | null> {
  const kind = await accountKind(client, account);
  if (kind === "eoa") return { code: "account_not_deployed", reason: `the agent delegation account ${account} is not deployed yet — run await-link (the agent creates it), or finish the setup in your Quest profile` };
  if (kind !== "hybrid") return { code: "account_not_hybrid", reason: `${account} is "${kind}", not a Hybrid agent delegation account` };
  const [owner, passkeys] = await Promise.all([
    client.readContract({ address: account, abi: hybridAbi, functionName: "owner" }),
    client.readContract({ address: account, abi: hybridAbi, functionName: "getKeyIdHashesCount" }),
  ]);
  if (!same(owner, wallet)) return { code: "account_owner_mismatch", reason: `the agent delegation account is owned by ${owner}, expected ${wallet}` };
  if (passkeys !== 0n) return { code: "account_owner_mismatch", reason: `the agent delegation account has ${passkeys} passkey signer(s) besides the wallet — expected none` };
  return null;
}

const disabledOnChain = (client: PublicClient, hash: Hex) =>
  client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [hash] });

/**
 * Full check of one link of a link code against a stored ceiling and the chain. Returns the record to
 * store; throws QuestError with a specific code otherwise.
 */
export async function verifyLink(
  client: PublicClient,
  net: Network,
  link: Delegation,
  ceilingRec: CeilingRecord,
  ctx: { wallet: Address; account: Address; agent: Address },
): Promise<LinkRecord> {
  const ceiling = fromJson(ceilingRec.delegation);
  const limits = checkLinkAgainstCeiling(link, ceiling, ctx);
  const scope: QuestScope = ceilingRec.scope;
  const now = (await client.getBlock({ blockTag: "latest" })).timestamp;

  if (await disabledOnChain(client, ceilingRec.delegationHash)) refuse("link_ceiling_revoked", `the "${scope}" ceiling this link hangs from was revoked — set up again`);
  if (ceilingRec.summary.expiresAt !== null && BigInt(ceilingRec.summary.expiresAt) <= now) refuse("link_ceiling_expired", `the "${scope}" ceiling this link hangs from has expired — set up again`);
  if (limits.expiresAt !== null && BigInt(limits.expiresAt) <= now) refuse("link_expired", `the "${scope}" link expired at ${new Date(limits.expiresAt * 1000).toISOString()} — set new limits in your Quest profile`);

  const hash = delegationHash(link);
  const onChain = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "getDelegationHash", args: [link] });
  if (!same(onChain, hash)) refuse("link_bad_signature", "local struct hash differs from DelegationManager.getDelegationHash");
  const magic = await client
    .readContract({ address: ctx.account, abi: hybridAbi, functionName: "isValidSignature", args: [delegationDigest(link, net.chainId), link.signature] })
    .catch(() => "0x00000000" as Hex);
  if (magic.toLowerCase() !== "0x1626ba7e") refuse("link_bad_signature", `the agent delegation account rejected the "${scope}" link's signature (not signed by ${ctx.wallet}, or for another chain)`);
  if (await disabledOnChain(client, hash)) refuse("link_revoked", `the "${scope}" link was revoked`);

  return {
    version: 1,
    kind: "link",
    scope,
    chainId: net.chainId,
    account: ctx.wallet,
    delegator: ctx.account,
    delegate: ctx.agent,
    delegationManager: FRAMEWORK.delegationManager,
    delegationHash: hash,
    ceilingHash: ceilingRec.delegationHash,
    summary: limits,
    delegation: toJson(link),
    createdAt: new Date().toISOString(),
  };
}

// ───────────────────────────── limits in force ─────────────────────────────

/** The tighter of two optional bounds. */
export const tighter = <T extends bigint | number>(a: T | null, b: T | null): T | null => (a === null ? b : b === null ? a : a < b ? a : b);
