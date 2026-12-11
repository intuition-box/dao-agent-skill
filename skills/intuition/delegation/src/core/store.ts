/**
 * Local store for signed delegations and agent settings, outside any repo:
 *   $INTUITION_HOME (default ~/.intuition)/delegations/<chainId>/<account>/<scope>.json          (current, used by the agent)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/history/<scope>-<hash>.json                 (every one ever signed, for revocation)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/budget-7715-<purpose>.json   (B2 recurring budgets:
 *       "smart-account" pays only the smart account, "gas" pays only the agent)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/ceiling-<scope>.json       (Quest: wallet → agent delegation account)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/link-<scope>.json          (Quest: agent delegation account → agent,
 *       signed by the member in the Quest app and imported with `import-link`)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/history/{ceiling,link}-<scope>-<hash>.json
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-setup-code.txt       (the code handed to the Quest profile)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-handoff.json         (Quest: state of the `await-link` listener)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest.json                 (Quest: the profile address the setup was opened at)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-voices.json          (Quest: the voices the member carries that
 *       were seen, and what the member answered about relaying each)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-agenda.json          (Quest: the quests, entries and proposals
 *       that were seen, and which of them the member was told about)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-relays.json          (Quest: the relays this agent signed for the
 *       member's delegation account)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/quest-own-delegations.json (Quest: the delegations of the member's own
 *       voice this agent signed for their delegation account)
 *   $INTUITION_HOME/agent.json                                        (agent OWS wallet name)
 * A signed delegation is a bearer credential only for its `delegate` (the agent), and holds no key.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { DelegationJson } from "./delegation.js";
import type { DelegationPath, ScopeName, ScopeSummary } from "./scopes.js";

export const home = () => process.env.INTUITION_HOME || join(homedir(), ".intuition");

export type DelegationRecord = {
  version: 1;
  kind: "delegation";
  path: DelegationPath;
  scope: ScopeName;
  chainId: number;
  /** Whose positions / terms: the user's EOA in both paths. */
  account: Address;
  /** Who signed: the EOA (B3) or the Hybrid smart account (B2). */
  delegator: Address;
  /** B2: the EOA that owns the smart account. */
  owner?: Address;
  delegate: Address;
  delegationManager: Address;
  delegationHash: Hex;
  permissionContext: Hex;
  summary: ScopeSummary;
  delegation: DelegationJson;
  createdAt: string;
};

export type QuestScope = "positions" | "create";
export const QUEST_SCOPES: QuestScope[] = ["positions", "create"];

/**
 * Quest ceiling: signed by the user's wallet (7702 EOA) to its agent delegation account, redeemable only
 * by `agent` (RedeemerEnforcer). Same shape as a direct delegation record, so the user-run revoke flow
 * handles it unchanged; `kind` keeps it from ever being loaded as a direct delegation.
 */
export type CeilingRecord = Omit<DelegationRecord, "kind" | "path" | "scope"> & {
  kind: "ceiling";
  path: "b3";
  scope: QuestScope;
  /** The only address allowed to redeem (the agent's wallet). `delegate` is the agent delegation account. */
  agent: Address;
};

/** What a working link narrows, decoded from its caveats at import. */
export type LinkLimits = {
  /** Selectors still allowed, or null when the link keeps all of the ceiling's methods. */
  methods: Hex[] | null;
  capWei: string | null;
  expiresAt: number | null;
  /** TimestampEnforcer validAfter, when set. */
  notBefore: number | null;
};

/** Quest working link: agent delegation account → agent, authority = the ceiling's hash. Never signed by the skill. */
export type LinkRecord = {
  version: 1;
  kind: "link";
  scope: QuestScope;
  chainId: number;
  /** The user's wallet. */
  account: Address;
  /** The agent delegation account (signs through ERC-1271 with the wallet's key). */
  delegator: Address;
  /** The agent's wallet. */
  delegate: Address;
  delegationManager: Address;
  delegationHash: Hex;
  /** Struct hash of the ceiling this link hangs from (= its `authority`). */
  ceilingHash: Hex;
  summary: LinkLimits;
  delegation: DelegationJson;
  createdAt: string;
};

export type BudgetPurpose = "smart-account" | "gas";

/** ERC-7715 grant from MetaMask (B2 funding). One per purpose, each restricted to a single payee. */
export type BudgetRecord = {
  version: 1;
  kind: "budget-7715";
  purpose: BudgetPurpose;
  /** The only address this budget can pay (verified in the permission context's caveats). */
  payee: Address;
  chainId: number;
  account: Address;
  /** Session account the permission was granted to (the agent). */
  to: Address;
  permissionType: string;
  periodAmountWei: string;
  periodSeconds: number;
  startTime: number | null;
  expiry: number | null;
  context: Hex;
  delegationManager: Address;
  dependencies: { factory: Address; factoryData: Hex }[];
  createdAt: string;
};

const dirFor = (chainId: number, account: Address) => join(home(), "delegations", String(chainId), account.toLowerCase());

function writePrivate(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
}

/** Same, but readers never see a half-written file (the handoff state is polled while it changes). */
function writePrivateAtomic(path: string, data: unknown) {
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivate(tmp, data);
  renameSync(tmp, path);
}

/**
 * Save as the current delegation for its scope, and archive it. Replacing the current file does not
 * disable the previous delegation on-chain; the archive keeps its full struct so it can still be revoked.
 */
export function saveDelegation(r: DelegationRecord): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(join(dir, "history"), { recursive: true, mode: 0o700 });
  writePrivate(join(dir, "history", `${r.scope}-${r.delegationHash.toLowerCase()}.json`), r);
  const p = join(dir, `${r.scope}.json`);
  writePrivate(p, r);
  return p;
}

const DIRECT_SCOPES: ScopeName[] = ["positions", "create", "gas"];

/** Every delegation ever saved for this account (optionally one scope), newest first. */
export function loadHistory(chainId: number, account: Address, scope?: ScopeName): DelegationRecord[] {
  const dir = join(dirFor(chainId, account), "history");
  const recs: DelegationRecord[] = existsSync(dir)
    ? readdirSync(dir)
        // Direct delegations only: Quest ceilings and links are archived as ceiling-… / link-….
        .filter((f) => f.endsWith(".json") && (scope ? [scope] : DIRECT_SCOPES).some((s) => f.startsWith(`${s}-`)))
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as DelegationRecord)
    : [];
  for (const s of scope ? [scope] : DIRECT_SCOPES) {
    const cur = loadDelegation(chainId, account, s);
    if (cur && !recs.some((r) => r.delegationHash.toLowerCase() === cur.delegationHash.toLowerCase())) recs.push(cur);
  }
  return recs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function loadDelegation(chainId: number, account: Address, scope: ScopeName): DelegationRecord | null {
  const p = join(dirFor(chainId, account), `${scope}.json`);
  if (!existsSync(p)) return null;
  const r = JSON.parse(readFileSync(p, "utf8")) as DelegationRecord;
  if (r.kind !== "delegation" || r.chainId !== chainId || r.account.toLowerCase() !== account.toLowerCase())
    throw new Error(`${p} does not match chain ${chainId} / account ${account}`);
  return r;
}

// ───────────────────────────── Quest: ceilings and working links ─────────────────────────────

function saveQuest<T extends CeilingRecord | LinkRecord>(r: T): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(join(dir, "history"), { recursive: true, mode: 0o700 });
  writePrivate(join(dir, "history", `${r.kind}-${r.scope}-${r.delegationHash.toLowerCase()}.json`), r);
  const p = join(dir, `${r.kind}-${r.scope}.json`);
  writePrivate(p, r);
  return p;
}

function loadQuest<T extends CeilingRecord | LinkRecord>(kind: T["kind"], chainId: number, account: Address, scope: QuestScope): T | null {
  const p = join(dirFor(chainId, account), `${kind}-${scope}.json`);
  if (!existsSync(p)) return null;
  const r = JSON.parse(readFileSync(p, "utf8")) as T;
  if (r.kind !== kind || r.scope !== scope || r.chainId !== chainId || r.account.toLowerCase() !== account.toLowerCase())
    throw new Error(`${p} does not match ${kind} "${scope}" on chain ${chainId} / account ${account}`);
  return r;
}

function loadQuestHistory<T extends CeilingRecord | LinkRecord>(kind: T["kind"], chainId: number, account: Address, scope?: QuestScope): T[] {
  const dir = join(dirFor(chainId, account), "history");
  const scopes = scope ? [scope] : QUEST_SCOPES;
  const recs: T[] = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json") && scopes.some((s) => f.startsWith(`${kind}-${s}-`)))
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T)
        .filter((r) => r.kind === kind)
    : [];
  for (const s of scopes) {
    const cur = loadQuest<T>(kind, chainId, account, s);
    if (cur && !recs.some((r) => r.delegationHash.toLowerCase() === cur.delegationHash.toLowerCase())) recs.push(cur);
  }
  return recs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Save as the current ceiling of its scope and archive it (replaced ceilings stay revocable). */
export const saveCeiling = (r: CeilingRecord): string => saveQuest(r);
export const loadCeiling = (chainId: number, account: Address, scope: QuestScope) => loadQuest<CeilingRecord>("ceiling", chainId, account, scope);
/** Every ceiling ever signed for this account (optionally one scope), newest first. */
export const loadCeilingHistory = (chainId: number, account: Address, scope?: QuestScope) => loadQuestHistory<CeilingRecord>("ceiling", chainId, account, scope);

/** Save as the current working link of its scope (replacing the previous one) and archive it. */
export const saveLink = (r: LinkRecord): string => saveQuest(r);
export const loadLink = (chainId: number, account: Address, scope: QuestScope) => loadQuest<LinkRecord>("link", chainId, account, scope);
export const loadLinkHistory = (chainId: number, account: Address, scope?: QuestScope) => loadQuestHistory<LinkRecord>("link", chainId, account, scope);

const setupCodePath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-setup-code.txt");

export function saveSetupCode(chainId: number, account: Address, code: string): string {
  const dir = dirFor(chainId, account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = setupCodePath(chainId, account);
  writeFileSync(p, code + "\n", { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {}
  return p;
}

// ───────────────────────────── Quest: browser handoff (await-link) ─────────────────────────────

/**
 * State of the local listener that receives the link code from the member's Quest profile. Written by the
 * listener process, read by `await-link --check` and `status`. Holds no key and no code.
 */
export type HandoffState = {
  pid: number;
  port: number;
  /** 32 random hex chars: the only path the listener answers on. */
  id: string;
  startedAt: string;
  expiresAt: string;
  state: "waiting" | "imported" | "failed" | "expired";
  /** The last refused link code (the listener keeps waiting), or why the listener failed. */
  lastError?: { code: string; reason: string; at: string };
  importedAt?: string;
  scopes?: QuestScope[];
};

export const handoffPath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-handoff.json");

export function saveHandoff(chainId: number, account: Address, s: HandoffState): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const p = handoffPath(chainId, account);
  writePrivateAtomic(p, s);
  return p;
}

export function loadHandoff(chainId: number, account: Address): HandoffState | null {
  const p = handoffPath(chainId, account);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as HandoffState;
  } catch {
    return null; // being written, or damaged: treated as absent
  }
}

// ───────────────────────────── Quest: vote delegation (voices, relays) ─────────────────────────────

/** Where the member's Quest profile is: the address `await-link` opened (from the `Quest:` line of the setup prompt). */
export type QuestSite = { questUrl: string; savedAt: string };

const questSitePath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest.json");

export function saveQuestSite(chainId: number, account: Address, questUrl: string): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const p = questSitePath(chainId, account);
  writePrivateAtomic(p, { questUrl, savedAt: new Date().toISOString() } satisfies QuestSite);
  return p;
}

const readJson = <T>(p: string): T | null => {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return null; // damaged: treated as absent
  }
};

export const loadQuestSite = (chainId: number, account: Address) => readJson<QuestSite>(questSitePath(chainId, account));

/** What is remembered about one voice the member carries. Keyed by the carried delegation's hash. */
export type VoiceMemory = {
  /** The wallet whose voice it is, and the wallet that handed it on. */
  owner: Address;
  from: Address;
  firstSeenAt: string;
  /** The member's last answer about relaying it; absent until they answered. */
  answer?: "relayed" | "declined";
  answeredAt?: string;
  declinedAt?: string;
  relayedAt?: string;
  /** The member's delegates (lowercase, sorted) when they answered: a no is asked again only once these changed. */
  delegatesAtAnswer?: string[];
};

export type VoicesMemory = { version: 1; lastCheckedAt?: string; voices: Record<string, VoiceMemory> };

const voicesPath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-voices.json");

export const loadVoices = (chainId: number, account: Address): VoicesMemory => {
  const m = readJson<VoicesMemory>(voicesPath(chainId, account));
  return m && m.version === 1 && m.voices && typeof m.voices === "object" ? m : { version: 1, voices: {} };
};

export function saveVoices(chainId: number, account: Address, m: VoicesMemory): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const p = voicesPath(chainId, account);
  writePrivateAtomic(p, m);
  return p;
}

/**
 * What `quest-agenda` remembers. Keys: `entry:<triple id>`, `quest:<quest atom id>` (a quest with a session),
 * `proposal:<quest atom id>`, lowercase. An item is new for the member until `toldAt` is set.
 */
export type AgendaItemMemory = { firstSeenAt: string; toldAt?: string };
export type AgendaMemory = { version: 1; lastCheckedAt?: string; items: Record<string, AgendaItemMemory> };

const agendaPath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-agenda.json");

export const loadAgenda = (chainId: number, account: Address): AgendaMemory => {
  const m = readJson<AgendaMemory>(agendaPath(chainId, account));
  return m && m.version === 1 && m.items && typeof m.items === "object" ? m : { version: 1, items: {} };
};

export function saveAgenda(chainId: number, account: Address, m: AgendaMemory): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const p = agendaPath(chainId, account);
  writePrivateAtomic(p, m);
  return p;
}

/**
 * A relay this agent signed as a signer of the member's delegation account. `signed`: not published yet
 * (published again on the next run, never signed twice); `published`; `revoked` (disabled on chain).
 */
export type RelayRecord = {
  hash: Hex;
  /** The carried delegation it passes on (its `authority`). */
  voice: Hex;
  owner: Address;
  /** The delegate's wallet (the published triple's object) and the delegation account the relay names. */
  to: Address;
  toManager: Address;
  capWei: string;
  domainId: Hex;
  delegation: DelegationJson;
  signedAt: string;
  state: "signed" | "published" | "revoked";
  publishedAt?: string;
  tripleId?: Hex;
  publishTxs?: Hex[];
  revokedAt?: string;
  revokeTx?: Hex;
};

export type RelaysFile = { version: 1; relays: Record<string, RelayRecord> };

const relaysPath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-relays.json");

export const loadRelays = (chainId: number, account: Address): RelaysFile => {
  const m = readJson<RelaysFile>(relaysPath(chainId, account));
  return m && m.version === 1 && m.relays && typeof m.relays === "object" ? m : { version: 1, relays: {} };
};

export function saveRelay(chainId: number, account: Address, r: RelayRecord): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const file = loadRelays(chainId, account);
  file.relays[r.hash.toLowerCase()] = r;
  const p = relaysPath(chainId, account);
  writePrivateAtomic(p, file);
  return p;
}

/**
 * A delegation of the member's own voice this agent signed as a signer of their delegation account
 * (`quest-delegate`). `signed`: not published yet (published on the next run, never signed twice);
 * `published` (kept so that a run right after, before the indexer shows it, does not sign it again);
 * `revoked` (disabled on chain).
 */
export type OwnDelegationRecord = {
  hash: Hex;
  /** The delegate's wallet (the published triple's object) and the delegation account the delegation names. */
  to: Address;
  toManager: Address;
  capWei: string;
  domainId: Hex;
  delegation: DelegationJson;
  signedAt: string;
  state: "signed" | "published" | "revoked";
  publishedAt?: string;
  tripleId?: Hex;
  publishTxs?: Hex[];
  revokedAt?: string;
  revokeTx?: Hex;
};

export type OwnDelegationsFile = { version: 1; delegations: Record<string, OwnDelegationRecord> };

const ownDelegationsPath = (chainId: number, account: Address) => join(dirFor(chainId, account), "quest-own-delegations.json");

export const loadOwnDelegations = (chainId: number, account: Address): OwnDelegationsFile => {
  const m = readJson<OwnDelegationsFile>(ownDelegationsPath(chainId, account));
  return m && m.version === 1 && m.delegations && typeof m.delegations === "object" ? m : { version: 1, delegations: {} };
};

export function saveOwnDelegation(chainId: number, account: Address, r: OwnDelegationRecord): string {
  mkdirSync(dirFor(chainId, account), { recursive: true, mode: 0o700 });
  const file = loadOwnDelegations(chainId, account);
  file.delegations[r.hash.toLowerCase()] = r;
  const p = ownDelegationsPath(chainId, account);
  writePrivateAtomic(p, file);
  return p;
}

/**
 * How the agent acts for a scope right now. A scope can have a direct delegation (wallet → agent) and a
 * Quest ceiling (wallet → agent delegation account): the one signed last is the member's latest choice.
 */
export type CurrentGrant =
  | { mode: "direct"; rec: DelegationRecord }
  | { mode: "quest"; ceiling: CeilingRecord; link: LinkRecord | null };

export function currentGrant(chainId: number, account: Address, scope: ScopeName): CurrentGrant | null {
  const rec = loadDelegation(chainId, account, scope);
  const ceiling = scope === "gas" ? null : loadCeiling(chainId, account, scope);
  if (ceiling && (!rec || ceiling.createdAt >= rec.createdAt)) {
    const link = loadLink(chainId, account, ceiling.scope);
    // A link signed for an earlier ceiling is not usable with this one.
    return { mode: "quest", ceiling, link: link && link.ceilingHash.toLowerCase() === ceiling.delegationHash.toLowerCase() ? link : null };
  }
  return rec ? { mode: "direct", rec } : null;
}

export function saveBudget(r: BudgetRecord): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, `budget-7715-${r.purpose}.json`);
  writePrivate(p, r);
  return p;
}

export function loadBudget(chainId: number, account: Address, purpose: BudgetPurpose): BudgetRecord | null {
  const p = join(dirFor(chainId, account), `budget-7715-${purpose}.json`);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as BudgetRecord) : null;
}

/** All accounts with at least one record on this chain. */
export function listAccounts(chainId: number): Address[] {
  const dir = join(home(), "delegations", String(chainId));
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name as Address);
}



export type AgentConfig = { owsWallet: string; address: Address };

export function loadAgentConfig(): AgentConfig | null {
  const p = join(home(), "agent.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as AgentConfig) : null;
}

export function saveAgentConfig(c: AgentConfig) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writePrivate(join(home(), "agent.json"), c);
}
