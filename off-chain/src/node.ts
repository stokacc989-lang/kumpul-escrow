import { existsSync, readFileSync, writeFileSync } from "node:fs";

import axios from "axios";
import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { GiftCardContract } from "./contract.js";
import { EscrowContract } from "./escrow.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Node-only helpers: reading configuration from the environment, persisting the
// Settings deployment, and wiring up a provider + wallet. Importing this in a
// browser bundle would pull in `node:fs` (via dotenv); frontends import the
// package root ("." → ./contract + ./settings), which already carries the
// bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • INDEXER_URL absent → Demeter's Blockfrost-compatible API, which needs
//     DEMETER_API_KEY.
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "koios"; network: "preprod" | "preview" | "mainnet"; token?: string };

export type GiftCardEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: GiftCardEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL set): requires MNEMONIC.
 * Connecting to Demeter (INDEXER_URL absent): requires DEMETER_API_KEY and
 * MNEMONIC. CARDANO_NETWORK is optional (preview | preprod | mainnet;
 * default preview).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins; then an explicit
  // Blockfrost project id (BLOCKFROST_API_KEY) or Demeter key; otherwise the
  // public Koios API for the network (free, no key; KOIOS_TOKEN optional).
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if ((process.env.BLOCKFROST_API_KEY ?? "").trim()) {
    // A project id (not a URL) selects Blockfrost's hosted API.
    provider = {
      kind: "blockfrost",
      url: (process.env.BLOCKFROST_API_KEY ?? "").trim(),
    };
  } else if ((process.env.DEMETER_API_KEY ?? "").trim()) {
    provider = {
      kind: "blockfrost",
      url: demeterUrl(
        network in NETWORK_IDS ? network : "preview",
        (process.env.DEMETER_API_KEY ?? "").trim(),
      ),
    };
  } else {
    provider = {
      kind: "koios",
      network: network in NETWORK_IDS ? network : "preview",
      token: (process.env.KOIOS_TOKEN ?? "").trim() || undefined,
    };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/**
 * Mesh's providers talk through axios's HTTP adapter, whose proxy-tunnel
 * handling can stall behind slow egress proxies. The fetch adapter (global
 * fetch, which honours the standard proxy environment) is reliable there, so
 * point the provider's axios instance at it. No-op where the instance is not
 * reachable.
 */
function useFetchAdapter(provider: ChainProvider): ChainProvider {
  const instance = (provider as unknown as { _axiosInstance?: typeof axios })._axiosInstance;
  if (instance) {
    instance.defaults.adapter = "fetch";
    instance.defaults.timeout = 120_000;
    // KoiosProvider's base-URL constructor always sets an Authorization
    // header, even with no token ("Bearer undefined"), which Koios rejects
    // with 403. Drop it when it carries no real token.
    const headers = instance.defaults.headers as Record<string, unknown>;
    const auth = headers?.Authorization;
    if (typeof auth === "string" && (auth.includes("undefined") || auth.trim() === "Bearer")) {
      delete headers.Authorization;
    }
  }
  return provider;
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  axios.defaults.timeout = 120_000;
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "koios") {
    // Base-URL form needs no token; Koios' public endpoints are free.
    const host =
      config.network === "mainnet" ? "api.koios.rest" : `${config.network}.koios.rest`;
    const baseUrl = `https://${host}/api/v1`;
    const provider = useFetchAdapter(new KoiosProvider(baseUrl));
    // Submit through fetch with retries: a dropped connection mid-submit is
    // ambiguous, and resubmitting the same bytes is safe (the node answers
    // "already included" once the transaction lands).
    provider.submitTx = async (tx: string): Promise<string> => {
      const bytes = Buffer.from(tx, "hex");
      let lastError: Error | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const res = await fetch(`${baseUrl}/submittx`, {
            method: "POST",
            headers: { "Content-Type": "application/cbor" },
            body: bytes,
          });
          const text = await res.text();
          if (res.status === 202) return text.replaceAll('"', "");
          if (text.includes("already been included")) return "";
          lastError = new Error(`Koios submittx ${res.status}: ${text.slice(0, 300)}`);
        } catch (err) {
          lastError = err as Error;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      throw lastError ?? new Error("Koios submittx failed");
    };
    return provider;
  }
  // A URL (not a project id) selects Mesh's custom-endpoint mode.
  return useFetchAdapter(new BlockfrostProvider(config.url));
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: GiftCardEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where the Settings deployment is persisted. It names public chain data (a
 * seed UTxO and a key hash), so committing it is safe; it is per network, and
 * a reset devnet needs a fresh `just settings-init`.
 */
export const DEPLOYMENT_FILE = "settings.json";

export function loadDeployment(path = DEPLOYMENT_FILE): SettingsDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as SettingsDeployment;
}

export function saveDeployment(
  deployment: SettingsDeployment,
  path = DEPLOYMENT_FILE,
): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/**
 * Wire up a provider (Yaci devnet or Demeter, per the environment) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: GiftCardEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a GiftCardContract gated by it. Backend convenience; a frontend constructs
 * ProtocolSettings / GiftCardContract directly with its own wallet.
 */
export async function createGiftCardContractFromEnv(options: {
  env: GiftCardEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: GiftCardContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const contract = new GiftCardContract({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });

  return { contract, settings, wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a KumpulEscrow contract gated by it.
 */
export async function createEscrowContractFromEnv(options: {
  env: GiftCardEnv;
  deployment: SettingsDeployment;
}): Promise<{
  escrow: EscrowContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const escrow = new EscrowContract({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });

  return { escrow, settings, wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Demeter (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
