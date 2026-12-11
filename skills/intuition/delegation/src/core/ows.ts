/**
 * Open Wallet Standard helpers. Keys stay encrypted in an OWS vault; we only ask OWS to sign.
 *  - The agent's own wallet (default name "intuition-agent") signs and pays gas for redemptions.
 *  - B3 only: the user types their key at a hidden prompt of `sign-eoa` / `revoke` (run by the user);
 *    it is imported into a throwaway vault encrypted with a random passphrase that exists only in this
 *    process's memory, used to sign, and the vault is deleted on exit (see withUserWallet).
 * Env: OWS_VAULT_PATH (custom vault, used by tests), INTUITION_AGENT_PASSPHRASE, OWS_PASSPHRASE.
 */
import * as ows from "@open-wallet-standard/core";
import { owsToViemAccount } from "@open-wallet-standard/adapters/viem";
import { createWalletClient, http, type Address, type Hex, type WalletClient } from "viem";
import { normalizeSignature } from "./delegation.js";
import { rpcUrl, type Network } from "./networks.js";
import { loadAgentConfig } from "./store.js";

export const vaultPath = () => process.env.OWS_VAULT_PATH || undefined;
export const DEFAULT_AGENT_WALLET = "intuition-agent";

export function evmAddress(walletName: string, vault: string | undefined = vaultPath()): Address {
  const w = ows.getWallet(walletName, vault);
  const evm = w.accounts.find((a: any) => String(a.chainId).startsWith("eip155:"));
  if (!evm) throw new Error(`OWS wallet "${walletName}" has no EVM account`);
  return evm.address as Address;
}

export function walletExists(name: string): boolean {
  try {
    ows.getWallet(name, vaultPath());
    return true;
  } catch {
    return false;
  }
}

export function createWallet(name: string, passphrase?: string): Address {
  ows.createWallet(name, passphrase, undefined, vaultPath());
  return evmAddress(name);
}

export function agentWalletName(): string {
  return process.env.INTUITION_AGENT_WALLET || loadAgentConfig()?.owsWallet || DEFAULT_AGENT_WALLET;
}

/** viem wallet client for the agent; throws if the vault wallet does not match the configured address. */
export function agentWalletClient(net: Network): { client: WalletClient; address: Address } {
  const name = agentWalletName();
  const account = owsToViemAccount(name, {
    chain: net.caip2,
    passphrase: process.env.INTUITION_AGENT_PASSPHRASE,
    vaultPath: vaultPath(),
  });
  const cfg = loadAgentConfig();
  if (cfg && cfg.owsWallet === name && cfg.address.toLowerCase() !== account.address.toLowerCase())
    throw new Error(`OWS wallet "${name}" is ${account.address}, but agent.json says ${cfg.address}`);
  return {
    client: createWalletClient({ account, chain: net.chain, transport: http(rpcUrl(net), { timeout: 30_000 }) }),
    address: account.address,
  };
}

/**
 * The agent's own key signs an EIP-712 document (Quest: a relay or a revocation of the member's delegation
 * account, of which the agent key is a signer). The key stays in the OWS vault. Returns the 65-byte
 * signature (v 27/28) and the agent's address; throws if the vault wallet is not the configured agent.
 */
export function agentSignTypedData(net: Network, json: string): { signature: Hex; address: Address } {
  const name = agentWalletName();
  const address = evmAddress(name);
  const cfg = loadAgentConfig();
  if (cfg && cfg.owsWallet === name && cfg.address.toLowerCase() !== address.toLowerCase()) throw new Error(`OWS wallet "${name}" is ${address}, but agent.json says ${cfg.address}`);
  const r = ows.signTypedData(name, net.caip2, json, process.env.INTUITION_AGENT_PASSPHRASE, undefined, vaultPath());
  return { signature: normalizeSignature(r.signature, r.recoveryId ?? undefined), address };
}

/**
 * A user wallet for B3 setup / revoke. Two ways in:
 *  - default: the script asks for the private key at a hidden terminal prompt and imports it into a
 *    throwaway OWS vault in a fresh temp directory, which is deleted when the script ends (even on error).
 *    The key never touches the agent's vault, the environment, the chat, or disk outside that directory.
 *  - `--wallet <name>`: an existing OWS wallet (advanced users, tests).
 */
export type UserWallet = { name: string; vault: string | undefined; address: Address; ephemeral: boolean; passphrase: string | undefined };

export async function withUserWallet<T>(walletFlag: string | undefined, fn: (w: UserWallet) => Promise<T>): Promise<T> {
  if (walletFlag)
    return fn({ name: walletFlag, vault: vaultPath(), address: evmAddress(walletFlag), ephemeral: false, passphrase: process.env.OWS_PASSPHRASE });
  const { askSecret, fail } = await import("./cli.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { randomBytes } = await import("node:crypto");
  const vault = mkdtempSync(join(tmpdir(), "intuition-signing-"));
  // Delete the vault however the process ends (normal exit, error, Ctrl-C, terminal closed, kill).
  // Even if a hard kill (SIGKILL) left it behind, it is encrypted with a passphrase that only ever
  // existed in this process's memory, so the file alone is useless.
  const cleanup = () => rmSync(vault, { recursive: true, force: true });
  const onSignal = (sig: NodeJS.Signals) => {
    cleanup();
    process.stdout.write(JSON.stringify({ status: "error", code: "cancelled", reason: `interrupted (${sig}); nothing further was sent` }) + "\n");
    process.exit(130);
  };
  process.on("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, onSignal);
  try {
    let key = await askSecret("Paste your private key (hidden, never stored in clear):");
    key = key.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(key)) fail("bad_key", "that is not a 32-byte hex private key");
    const passphrase = randomBytes(32).toString("hex");
    const name = `signing-${randomBytes(6).toString("hex")}`;
    ows.importWalletPrivateKey(name, key, passphrase, vault);
    key = "";
    return await fn({ name, vault, address: evmAddress(name, vault), ephemeral: true, passphrase });
  } finally {
    cleanup();
    process.off("exit", cleanup);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(sig, onSignal);
  }
}

/** Viem wallet client for the user's wallet (B3 setup/revoke only). */
export function userWalletClient(net: Network, w: UserWallet) {
  const account = owsToViemAccount(w.name, { chain: net.caip2, passphrase: w.passphrase, vaultPath: w.vault });
  return { client: createWalletClient({ account, chain: net.chain, transport: http(rpcUrl(net), { timeout: 30_000 }) }), address: account.address };
}

export function signTypedDataJson(w: UserWallet, net: Network, json: string): Hex {
  const r = ows.signTypedData(w.name, net.caip2, json, w.passphrase, undefined, w.vault);
  return normalizeSignature(r.signature, r.recoveryId ?? undefined);
}

/** EIP-7702 authorization for `implementation`, signed by the user's wallet. */
export function signAuthorization(w: UserWallet, net: Network, implementation: Address, nonce: number) {
  const r = ows.signAuthorization(w.name, net.caip2, implementation, String(nonce), w.passphrase, undefined, w.vault);
  return { signature: r.signature, recoveryId: r.recoveryId ?? undefined };
}
