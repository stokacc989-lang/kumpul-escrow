import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { EscrowContract } from "./escrow.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test for KumpulEscrow against a real local devnet
// (Yaci DevKit): launch a Settings instance, run a pot to a successful claim
// (goal reached), run a second pot to a refund (goal missed), and check that
// pledging is rejected while the protocol is paused. Gated like the gift-card
// integration test: runs only with INDEXER_URL set and a bundled blueprint,
// otherwise it skips so `just test` stays green with no devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 300,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

(canRun ? describe : describe.skip)("KumpulEscrow on a Yaci devnet", () => {
  it("claims a funded pot, refunds a missed pot, and respects the pause", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    // A topup can fail transiently while the faucet's previous topup is
    // still settling, so retry each one a few times.
    const topup = async (ada: string) => {
      for (let attempt = 0; ; attempt++) {
        try {
          await provider.addressTopup(address, ada);
          return;
        } catch (err) {
          if (attempt >= 5) throw err;
          await wait(5000);
        }
      }
    };
    await topup("10"); // collateral
    await topup("10000");
    await topup("10000");
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 3,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const settingsInput = { provider, wallet, network };

    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({ ...settingsInput, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    const escrow = new EscrowContract({
      provider,
      network,
      wallet,
      settings: settings.ref,
    });

    const setPaused = async (paused: boolean) => {
      const proposal = await settings.proposePaused(paused);
      await waitForTx(provider, await signAndSubmit(proposal.built));
      await waitUntil(provider, proposal.applyAfter);
      await waitForTx(provider, await signAndSubmit(await settings.apply()));
      expect(await settings.read()).toEqual({ paused, pending: null });
    };

    // --- Claim path: goal reached before the deadline. The deadline leaves
    // room for the two pause toggles below: each propose/apply round takes
    // about three minutes (the proposal's validity window must close first).
    const claimDeadline = BigInt((await chainTime(provider)) + 900_000);
    const pot1 = await escrow.createPot({
      goal: 5_000_000n,
      deadline: claimDeadline,
      firstPledge: 2_000_000n,
    });
    await waitForTx(provider, await signAndSubmit(pot1));
    const pot1Utxo = await escrow.getPotUtxo(pot1.txHash);
    expect(pot1Utxo, "create should produce a pot UTxO").toBeDefined();

    // Paused: the validator rejects a pledge.
    await setPaused(true);
    await expect(escrow.pledge(pot1Utxo!, 3_000_000n)).rejects.toThrow();
    await setPaused(false);

    const pledge1 = await escrow.pledge(pot1Utxo!, 3_000_000n);
    await waitForTx(provider, await signAndSubmit(pledge1));
    const fundedUtxo = await escrow.getPotUtxo(pledge1.txHash);
    expect(fundedUtxo).toBeDefined();

    await waitUntil(provider, Number(claimDeadline) + 1);
    const claim = await escrow.claim(fundedUtxo!);
    await waitForTx(provider, await signAndSubmit(claim));
    expect(claim.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await escrow.getPotUtxo(claim.txHash)).toBeUndefined();

    // --- Refund path: goal missed, the pledger takes their ADA back. ---
    const refundDeadline = BigInt((await chainTime(provider)) + 300_000);
    const pot2 = await escrow.createPot({
      goal: 10_000_000n,
      deadline: refundDeadline,
      firstPledge: 2_000_000n,
    });
    await waitForTx(provider, await signAndSubmit(pot2));
    const pot2Utxo = await escrow.getPotUtxo(pot2.txHash);
    expect(pot2Utxo).toBeDefined();

    const pledge2 = await escrow.pledge(pot2Utxo!, 2_000_000n);
    await waitForTx(provider, await signAndSubmit(pledge2));
    const missedUtxo = await escrow.getPotUtxo(pledge2.txHash);
    expect(missedUtxo).toBeDefined();

    // Claiming a missed pot is rejected by the validator.
    await waitUntil(provider, Number(refundDeadline) + 1);
    await expect(escrow.claim(missedUtxo!)).rejects.toThrow();

    const refund = await escrow.refund(missedUtxo!);
    await waitForTx(provider, await signAndSubmit(refund));
    expect(refund.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await escrow.listPots()).toEqual([]);
  }, 1_800_000);
});
