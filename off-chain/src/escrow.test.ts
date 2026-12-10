import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import {
  decodePotDatum,
  EscrowContract,
  potDatumData,
  sumPledges,
  type PotDatum,
} from "./escrow.js";
import { settingsRefFor } from "./settings.js";
import { serializeData } from "@meshsdk/core";

// Offline tests: datum encoding and script derivation are pure; no wallet or
// network is touched.
const bundled = hasBundledBlueprint();

const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineEscrow(settings: SettingsRef): EscrowContract {
  return new EscrowContract({
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    settings,
  });
}

const POT: PotDatum = {
  beneficiary: "aa".repeat(28),
  goal: 10_000_000n,
  deadline: 1_800_000_000_000n,
  pledges: [
    { pledger: "bb".repeat(28), amount: 4_000_000n },
    { pledger: "cc".repeat(28), amount: 3_000_000n },
  ],
};

describe("KumpulEscrow off-chain", () => {
  it.runIf(bundled)("derives a preprod script address from the blueprint", () => {
    const scripts = offlineEscrow(settingsRef(0)).getScripts();
    expect(scripts.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    expect(scripts.scriptAddress.startsWith("addr_test")).toBe(true);
  });

  it.runIf(bundled)("binds the script address to the Settings instance", () => {
    const a = offlineEscrow(settingsRef(0)).getScripts();
    const b = offlineEscrow(settingsRef(1)).getScripts();
    expect(b.scriptAddress).not.toBe(a.scriptAddress);
  });

  it("round-trips the pot datum through Plutus data", () => {
    const cbor = serializeData(potDatumData(POT));
    expect(decodePotDatum(cbor)).toEqual(POT);
  });

  it("sums pledges", () => {
    expect(sumPledges(POT.pledges)).toBe(7_000_000n);
    expect(sumPledges([])).toBe(0n);
  });
});
