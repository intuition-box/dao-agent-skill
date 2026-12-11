/**
 * Quest browser handoff, offline: the `await-link` listener with a temporary INTUITION_HOME and a stand-in
 * for the chain reads. Path check, CORS / private-network preflight, POST and GET variants, refusals that
 * keep it listening, all-or-none storage, body cap, timeout.
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEther, type Hex } from "viem";
import { MAX_BODY_BYTES, SUCCESS_TEXT, handoffAnswers, handoffUrl, startHandoffListener, type HandoffListener } from "../src/core/handoff.js";
import { importLinkCode, importRefusal } from "../src/core/import-link.js";
import { NETWORKS } from "../src/core/networks.js";
import { caveat } from "../src/core/scopes.js";
import { handoffPath, loadHandoff, saveAgentConfig, saveCeiling } from "../src/core/store.js";
import { AGENT, NOW, OTHER, USER, ceilingRecord, fakeChain, linkCode, mkCeiling, mkLink } from "./fixtures.js";

const net = NETWORKS.testnet;
const STRANGER_KEY = ("0x" + "77".repeat(32)) as Hex;

/** A fresh home with an agent and both ceilings on record, and a listener on it. */
async function setup(o: { timeoutMs?: number; chain?: Parameters<typeof fakeChain>[0] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "intuition-handoff-"));
  process.env.INTUITION_HOME = home;
  saveAgentConfig({ owsWallet: "test-agent", address: AGENT });
  const ceilPos = await mkCeiling("positions");
  const ceilCreate = await mkCeiling("create");
  saveCeiling(ceilingRecord(ceilPos, "positions"));
  saveCeiling(ceilingRecord(ceilCreate, "create"));
  const deps = { client: fakeChain(o.chain), agentAddress: () => AGENT };
  const listener = await startHandoffListener({ net, wallet: USER, timeoutMs: o.timeoutMs ?? 60_000, importDeps: deps });
  const dir = join(home, "delegations", String(net.chainId), USER.toLowerCase());
  const good = linkCode([
    await mkLink(ceilPos, [caveat.totalValueCap(parseEther("2")), caveat.expiresAt(NOW + 30 * 86400)]),
    await mkLink(ceilCreate, [caveat.totalValueCap(parseEther("0.5"))]),
  ]);
  return { home, dir, listener, ceilPos, ceilCreate, good, deps, stored: () => ["positions", "create"].filter((s) => existsSync(join(dir, `link-${s}.json`))) };
}

const post = (l: HandoffListener, body: string, headers: Record<string, string> = {}) => fetch(l.returnUrl, { method: "POST", headers: { "content-type": "text/plain", ...headers }, body });
const stateOf = () => loadHandoff(net.chainId, USER)!;
const unreachable = async (url: string) => {
  await assert.rejects(fetch(url, { method: "OPTIONS", signal: AbortSignal.timeout(1000) }), "the listener is gone");
};

test("the listener answers only on its random path, on 127.0.0.1, and records its state", async () => {
  const { listener: l } = await setup();
  try {
    assert.match(l.id, /^[0-9a-f]{32}$/);
    assert.equal(l.returnUrl, `http://127.0.0.1:${l.port}/${l.id}`);
    assert.equal(l.stateFile, handoffPath(net.chainId, USER));
    const s = stateOf();
    assert.deepEqual(Object.keys(s).sort(), ["expiresAt", "id", "pid", "port", "startedAt", "state"]);
    assert.deepEqual({ pid: s.pid, port: s.port, id: s.id, state: s.state }, { pid: process.pid, port: l.port, id: l.id, state: "waiting" });
    assert.equal(Date.parse(s.expiresAt) - Date.parse(s.startedAt), 60_000);
    assert.equal(await handoffAnswers(s), true);

    for (const [method, path] of [["GET", "/"], ["POST", "/"], ["OPTIONS", "/"], ["GET", `/${l.id}/`], ["GET", `/${l.id}x`], ["POST", `/x/${l.id}`], ["GET", `/${"0".repeat(32)}?link=x`], ["OPTIONS", `//${l.id}`]] as const) {
      const r = await fetch(`http://127.0.0.1:${l.port}${path}`, { method, headers: { origin: "https://quest.dao.intuition.box" }, ...(method === "POST" ? { body: "x" } : {}) });
      assert.equal(r.status, 404, `${method} ${path}`);
      for (const h of ["access-control-allow-origin", "access-control-allow-private-network", "access-control-allow-methods"]) assert.equal(r.headers.get(h), null, `${method} ${path}: no ${h}`);
    }
    const other = await fetch(l.returnUrl, { method: "DELETE" });
    assert.equal(other.status, 405);
    assert.equal(stateOf().state, "waiting", "none of this changes the state");
  } finally {
    l.stop();
  }
});

test("OPTIONS answers the CORS and private-network preflight", async () => {
  const { listener: l } = await setup();
  try {
    const origin = "https://quest.dao.intuition.box";
    const r = await fetch(l.returnUrl, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-private-network": "true" } });
    assert.equal(r.status, 204);
    assert.equal(await r.text(), "");
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
    assert.equal(r.headers.get("access-control-allow-methods"), "POST, GET, OPTIONS");
    assert.equal(r.headers.get("access-control-allow-headers"), "content-type");
    assert.equal(r.headers.get("access-control-allow-private-network"), "true");
    assert.equal(r.headers.get("access-control-max-age"), "600");
    assert.equal(r.headers.get("vary"), "Origin");
    const anon = await fetch(l.returnUrl, { method: "OPTIONS" });
    assert.equal(anon.status, 204);
    assert.equal(anon.headers.get("access-control-allow-origin"), "*");
  } finally {
    l.stop();
  }
});

test("POST: refused codes keep it listening with import-link's error codes; a good code stores every link and stops it", async () => {
  const { listener: l, ceilPos, ceilCreate, good, stored } = await setup();
  const origin = "http://localhost:8080";
  const refused = async (body: string, code: string) => {
    const r = await post(l, body, { origin });
    assert.equal(r.status, 422, code);
    assert.equal(r.headers.get("access-control-allow-origin"), origin, "the page can read the refusal");
    assert.equal(r.headers.get("access-control-allow-private-network"), "true");
    assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
    const j = (await r.json()) as any;
    assert.deepEqual(Object.keys(j), ["status", "code", "reason"]);
    assert.equal(j.status, "error");
    assert.equal(j.code, code, j.reason);
    assert.ok(typeof j.reason === "string" && j.reason.length > 0);
    const s = stateOf();
    assert.equal(s.state, "waiting", "still waiting");
    assert.equal(s.lastError?.code, code);
    assert.deepEqual(stored(), [], "nothing stored from a refused code");
  };
  await refused("hello", "bad_link_code");
  await refused("", "bad_link_code");
  await refused(good.slice(0, -30), "bad_link_code");
  await refused(linkCode([await mkLink(ceilPos, [])], { chainId: 1155 }), "wrong_chain");
  await refused(linkCode([await mkLink(ceilPos, [])], { agent: OTHER }), "agent_mismatch");
  await refused(linkCode([await mkLink(ceilPos, [])], { wallet: OTHER }), "wallet_mismatch");
  await refused(linkCode([await mkLink(ceilPos, [])], { account: OTHER }), "account_mismatch");
  await refused(linkCode([await mkLink(ceilPos, [], {}, STRANGER_KEY)]), "link_bad_signature");
  await refused(linkCode([await mkLink(ceilPos, [caveat.allowedTargets([OTHER])])]), "link_bad_caveat");
  await refused(linkCode([await mkLink(ceilPos, [caveat.expiresAt(NOW - 10)])]), "link_expired");
  await refused(linkCode([await mkLink(ceilPos, []), await mkLink(ceilPos, [], { salt: 5n })]), "link_duplicate_scope");
  // All links of a code, or none: a good link next to a bad one is not stored.
  await refused(linkCode([await mkLink(ceilCreate, []), await mkLink(ceilPos, [], {}, STRANGER_KEY)]), "link_bad_signature");
  assert.equal(await handoffAnswers(stateOf()), true);

  const ok = await post(l, `${good}\n`, { origin });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), origin);
  assert.deepEqual(await ok.json(), { status: "ok", scopes: ["positions", "create"] });
  const final = await l.done;
  assert.equal(final.state, "imported");
  assert.deepEqual(stored(), ["positions", "create"]);
  const s = stateOf();
  assert.equal(s.state, "imported");
  assert.deepEqual(s.scopes, ["positions", "create"]);
  assert.ok(s.importedAt && !Number.isNaN(Date.parse(s.importedAt)));
  assert.equal(s.lastError, undefined, "the earlier refusals are cleared");
  const link = JSON.parse(readFileSync(join(process.env.INTUITION_HOME!, "delegations", "13579", USER.toLowerCase(), "link-positions.json"), "utf8"));
  assert.deepEqual({ kind: link.kind, scope: link.scope, account: link.account, delegate: link.delegate, cap: link.summary.capWei }, { kind: "link", scope: "positions", account: USER, delegate: AGENT, cap: parseEther("2").toString() });
  await unreachable(l.returnUrl);
  assert.equal(await handoffAnswers(s), false);
});

test("a link is refused while the agent delegation account is not deployed, is owned by someone else, or its ceiling is revoked", async () => {
  for (const [chain, code] of [
    [{ deployed: false }, "account_not_deployed"],
    [{ owner: OTHER }, "account_owner_mismatch"],
  ] as const) {
    const { listener: l, good, stored } = await setup({ chain });
    try {
      const r = await post(l, good);
      assert.equal(r.status, 422);
      assert.equal(((await r.json()) as any).code, code);
      assert.deepEqual(stored(), []);
      assert.equal(stateOf().state, "waiting");
    } finally {
      l.stop();
    }
  }
  const a = await setup();
  a.listener.stop();
  const b = await setup({ chain: { disabled: [ceilingRecord(a.ceilPos, "positions").delegationHash] } });
  try {
    const r = await post(b.listener, b.good);
    assert.equal(((await r.json()) as any).code, "link_ceiling_revoked");
    assert.deepEqual(b.stored(), []);
  } finally {
    b.listener.stop();
  }
});

test("GET ?link= does the same and answers with a self-contained page that never echoes its input", async () => {
  const { listener: l, good, stored } = await setup();
  const evil = `<script>alert("x")</script><img src=x onerror=alert(1)>`;
  const bad = await fetch(`${l.returnUrl}?link=${encodeURIComponent(evil)}`);
  assert.equal(bad.status, 422);
  assert.match(bad.headers.get("content-type") ?? "", /^text\/html; charset=utf-8/);
  assert.match(bad.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(bad.headers.get("x-content-type-options"), "nosniff");
  const badHtml = await bad.text();
  assert.ok(!badHtml.includes("<script") && !badHtml.includes("<img") && !badHtml.includes("onerror=alert(1)>"), "nothing from the request is echoed as markup");
  assert.match(badHtml, /could not take these limits/);
  assert.match(badHtml, /bad_link_code/);
  assert.ok(!/(src|href)\s*=/.test(badHtml) && !/@import|url\(/.test(badHtml), "no external resource");
  assert.equal(stateOf().lastError?.code, "bad_link_code");

  // A refusal whose reason carries text from the code itself is escaped too.
  const marked = await fetch(`${l.returnUrl}?link=${encodeURIComponent(`quest-agent-link.v<b>9</b>.AAAA`)}`);
  const markedHtml = await marked.text();
  assert.match(markedHtml, /unsupported_version/);
  assert.ok(!markedHtml.includes("<b>") && markedHtml.includes("&#60;b&#62;"));

  const none = await fetch(l.returnUrl);
  assert.equal(none.status, 400);
  assert.match(await none.text(), /carries no limits/);
  assert.deepEqual(stored(), []);
  assert.equal(stateOf().state, "waiting");

  const ok = await fetch(`${l.returnUrl}?link=${good}`);
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.ok(html.includes(SUCCESS_TEXT));
  assert.equal(SUCCESS_TEXT, "Your agent has its limits. You can close this tab and go back to your agent.");
  assert.ok(!/(src|href)\s*=/.test(html));
  assert.equal((await l.done).state, "imported");
  assert.deepEqual(stored(), ["positions", "create"]);
  await unreachable(l.returnUrl);
});

test("a body over 64 KiB is refused with 413 and never read as a code", async () => {
  const { listener: l, good, stored } = await setup();
  try {
    assert.equal(MAX_BODY_BYTES, 65536);
    const big = await post(l, "A".repeat(MAX_BODY_BYTES + 1), { origin: "http://localhost:8080" });
    assert.equal(big.status, 413);
    assert.equal(big.headers.get("access-control-allow-origin"), "http://localhost:8080");
    assert.equal(((await big.json()) as any).code, "body_too_large");
    // Without a declared length (streamed body) the cap still holds.
    const chunks = [new Uint8Array(40_000).fill(65), new Uint8Array(40_000).fill(65)];
    const streamed = await fetch(l.returnUrl, { method: "POST", body: new ReadableStream({ pull: (c) => (chunks.length ? c.enqueue(chunks.pop()!) : c.close()) }), duplex: "half" } as RequestInit);
    assert.equal(streamed.status, 413);
    assert.equal(stateOf().state, "waiting");
    assert.equal(stateOf().lastError, undefined, "an oversized body is not a refused code");
    const atCap = await post(l, good.padEnd(MAX_BODY_BYTES, " "));
    assert.equal(atCap.status, 200, "exactly 64 KiB is read (here: a good code padded with spaces)");
    assert.deepEqual(stored(), ["positions", "create"]);
  } finally {
    l.stop();
  }
});

test("without a link in time the listener stops and its state is expired", async () => {
  const { listener: l, stored } = await setup({ timeoutMs: 200 });
  const started = Date.now();
  const final = await l.done;
  assert.ok(Date.now() - started >= 150);
  assert.equal(final.state, "expired");
  assert.equal(stateOf().state, "expired");
  assert.equal(stateOf().importedAt, undefined);
  assert.deepEqual(stored(), []);
  await unreachable(l.returnUrl);
  assert.equal(await handoffAnswers(stateOf()), false);
});

test("the browser address carries the setup code and the encoded return address in the fragment", () => {
  const url = handoffUrl("https://quest.dao.intuition.box/app/profile", "quest-agent-setup.v1.AbC_-9", `http://127.0.0.1:51234/${"ab".repeat(16)}`);
  assert.equal(url, `https://quest.dao.intuition.box/app/profile#agent-setup=quest-agent-setup.v1.AbC_-9&return=http%3A%2F%2F127.0.0.1%3A51234%2F${"ab".repeat(16)}`);
  const u = new URL(url);
  assert.equal(u.search, "", "nothing is sent to the Quest server");
  const f = new URLSearchParams(u.hash.slice(1));
  assert.equal(f.get("agent-setup"), "quest-agent-setup.v1.AbC_-9");
  assert.equal(f.get("return"), `http://127.0.0.1:51234/${"ab".repeat(16)}`);
});

test("import-link and the listener share one implementation: same result, same refusals", async () => {
  const { listener: l, good, deps, ceilPos, stored } = await setup();
  l.stop();
  const e = await importLinkCode(net, linkCode([await mkLink(ceilPos, [], {}, STRANGER_KEY)]), deps).then(
    () => null,
    (x) => x,
  );
  assert.equal(importRefusal(e)?.code, "link_bad_signature");
  assert.equal(importRefusal(new Error("rpc down")), null, "an RPC failure is not a refusal of the code");
  assert.deepEqual(stored(), []);
  const r = await importLinkCode(net, good, deps);
  assert.deepEqual(r.scopes, ["positions", "create"]);
  assert.deepEqual({ wallet: r.wallet, agent: r.agent, account: r.agentDelegationAccount }, { wallet: USER, agent: AGENT, account: ceilPos.delegate });
  assert.equal(r.links.positions?.cap, "2");
  assert.equal(r.links.create?.cap, "0.5");
  assert.equal(r.links.positions?.expiresAt, new Date((NOW + 30 * 86400) * 1000).toISOString());
  assert.deepEqual(stored(), ["positions", "create"]);
  // Without the listener's wallet pin, a code for a wallet with no ceiling here is import-link's own refusal.
  const other = await importLinkCode(net, linkCode([await mkLink(ceilPos, [])], { wallet: OTHER }), deps).then(
    () => null,
    (x) => x,
  );
  assert.equal(importRefusal(other)?.code, "no_ceiling");
  delete process.env.INTUITION_HOME;
});
