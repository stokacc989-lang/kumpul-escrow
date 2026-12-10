import {
  applyParamsToScript,
  BuiltTx,
  type ConStr,
  deserializeAddress,
  deserializeDatum,
  guard,
  type Integer,
  mConStr0,
  mConStr1,
  mConStr2,
  type NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  findSettingsUtxo,
  getBundledValidators,
  LANGUAGE_VERSION,
  type GiftCardProvider,
  type SettingsRef,
} from "./contract.js";

// KumpulEscrow off-chain bindings (MeshJS). A pot is a UTxO at the
// `kumpul_escrow` script address carrying a `PotDatum`. The builders below
// mirror the on-chain rules in on-chain/validators/kumpul_escrow.ak:
//
//   create  — pay the first pledge to the script with the pot datum
//   pledge  — spend the pot, pay it back with the pledge appended
//   claim   — after the deadline, goal reached: beneficiary takes the pot
//   refund  — after the deadline, goal missed: pledger takes their pledges
//
// Every spend attaches the contracts-library Settings UTxO as a reference
// input and fails evaluation while the protocol is paused. This module has
// no Node-only dependencies, so a browser frontend can import it too.

/** Smallest pledge the validator accepts, in lovelace (2 ADA). */
export const MIN_PLEDGE = 2_000_000n;

export type PledgeEntry = {
  /** Pledger's payment key hash (hex). */
  pledger: string;
  amount: bigint;
};

export type PotDatum = {
  /** Beneficiary's payment key hash (hex). */
  beneficiary: string;
  /** Funding goal in lovelace. */
  goal: bigint;
  /** Deadline, POSIX milliseconds. */
  deadline: bigint;
  pledges: PledgeEntry[];
};

export type PotState = PotDatum & {
  /** Sum of all pledges (== the pot UTxO's lovelace). */
  total: bigint;
  /** The pot UTxO on chain. */
  utxo: UTxO;
};

export type EscrowScripts = {
  escrowScript: string;
  scriptHash: string;
  scriptAddress: string;
};

export type EscrowContractInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
};

/** `PotDatum` as Plutus data: Constr 0 [beneficiary, goal, deadline, pledges]. */
export function potDatumData(pot: PotDatum) {
  return mConStr0([
    pot.beneficiary,
    pot.goal,
    pot.deadline,
    pot.pledges.map((p) => mConStr0([p.pledger, p.amount])),
  ]);
}

/** Decode a `PotDatum` from a UTxO's inline datum (hex CBOR). */
export function decodePotDatum(plutusData: string): PotDatum {
  const datum = deserializeDatum<ConStr>(plutusData);
  const [beneficiary, goal, deadline, pledges] = datum.fields;
  return {
    beneficiary: (beneficiary as { bytes: string }).bytes,
    goal: BigInt((goal as Integer).int),
    deadline: BigInt((deadline as Integer).int),
    pledges: (pledges as { list: ConStr[] }).list.map((entry) => ({
      pledger: (entry.fields[0] as { bytes: string }).bytes,
      amount: BigInt((entry.fields[1] as Integer).int),
    })),
  };
}

export function sumPledges(pledges: PledgeEntry[]): bigint {
  return pledges.reduce((acc, p) => acc + p.amount, 0n);
}

export class EscrowContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly escrowCompiledCode: string;

  constructor(input: EscrowContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.escrowCompiledCode = getBundledValidators().escrow;
  }

  /** Parameterise the validator by the Settings instance and derive its address. */
  getScripts(): EscrowScripts {
    const escrowScript = applyParamsToScript(this.escrowCompiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    return {
      escrowScript,
      scriptHash: resolveScriptHash(escrowScript, LANGUAGE_VERSION),
      scriptAddress: this.builder.scriptAddress({
        code: escrowScript,
        version: LANGUAGE_VERSION,
      }),
    };
  }

  /** The connected wallet's payment key hash. */
  async walletKeyHash(): Promise<string> {
    const address = await this.wallet.getChangeAddress();
    return deserializeAddress(address).pubKeyHash;
  }

  /** The connected wallet's change address (where claim/refund payouts go). */
  async walletAddress(): Promise<string> {
    return this.wallet.getChangeAddress();
  }

  /**
   * Create a pot: lock the first pledge at the script address with the pot
   * datum. The beneficiary defaults to the connected wallet. Returns the
   * built, UNSIGNED transaction.
   */
  createPot = async (params: {
    goal: bigint;
    deadline: bigint;
    firstPledge: bigint;
    beneficiary?: string;
  }): Promise<BuiltTx> => {
    if (params.firstPledge < MIN_PLEDGE)
      throw new Error(`First pledge must be at least ${MIN_PLEDGE} lovelace`);
    const pledger = await this.walletKeyHash();
    const pot: PotDatum = {
      beneficiary: params.beneficiary ?? pledger,
      goal: params.goal,
      deadline: params.deadline,
      pledges: [{ pledger, amount: params.firstPledge }],
    };
    const { scriptAddress } = this.getScripts();
    return this.builder.build(
      [
        output({
          address: scriptAddress,
          value: { lovelace: params.firstPledge },
          datum: { type: "inline", data: potDatumData(pot) },
          label: "pot",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** All pot UTxOs currently at the script address, decoded. */
  listPots = async (): Promise<PotState[]> => {
    const { scriptAddress } = this.getScripts();
    const utxos = await this.provider.fetchAddressUTxOs(scriptAddress);
    return utxos
      .filter((u) => u.output.plutusData !== undefined)
      .map((utxo) => {
        const pot = decodePotDatum(utxo.output.plutusData!);
        return { ...pot, total: sumPledges(pot.pledges), utxo };
      });
  };

  /** The pot UTxO produced by a create/pledge transaction. */
  getPotUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const { scriptAddress } = this.getScripts();
    return utxos.find(
      (u) => u.output.address === scriptAddress && u.output.plutusData !== undefined,
    );
  };

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    return utxo;
  }

  /**
   * Pledge `amount` lovelace into the pot. The wallet signs as the pledger;
   * the transaction's validity ends at the pot deadline.
   */
  pledge = async (potUtxo: UTxO, amount: bigint): Promise<BuiltTx> => {
    if (amount < MIN_PLEDGE)
      throw new Error(`Pledge must be at least ${MIN_PLEDGE} lovelace`);
    const pot = decodePotDatum(potUtxo.output.plutusData!);
    const pledger = await this.walletKeyHash();
    const newPot: PotDatum = {
      ...pot,
      pledges: [...pot.pledges, { pledger, amount }],
    };
    const { escrowScript, scriptAddress } = this.getScripts();
    return this.builder.build(
      [
        spend.plutus({
          utxo: potUtxo,
          script: { code: escrowScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([pledger]) },
          label: "pot",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: pledger }),
        validity({ until: Number(pot.deadline) }),
        output({
          address: scriptAddress,
          value: { lovelace: sumPledges(newPot.pledges) },
          datum: { type: "inline", data: potDatumData(newPot) },
          label: "pot",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Claim the pot as the beneficiary. Valid only after the deadline with the
   * goal reached; the pot value is paid to the connected wallet.
   */
  claim = async (potUtxo: UTxO): Promise<BuiltTx> => {
    const pot = decodePotDatum(potUtxo.output.plutusData!);
    const total = sumPledges(pot.pledges);
    const { escrowScript } = this.getScripts();
    return this.builder.build(
      [
        spend.plutus({
          utxo: potUtxo,
          script: { code: escrowScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          label: "pot",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: pot.beneficiary }),
        validity({ from: Number(pot.deadline) + 1 }),
        output({
          address: await this.walletAddress(),
          value: { lovelace: total },
          label: "claim",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Refund the connected wallet's pledges. Valid only after the deadline
   * with the goal missed; the remaining pledges stay locked in the pot.
   */
  refund = async (potUtxo: UTxO): Promise<BuiltTx> => {
    const pot = decodePotDatum(potUtxo.output.plutusData!);
    const pledger = await this.walletKeyHash();
    const ownTotal = sumPledges(pot.pledges.filter((p) => p.pledger === pledger));
    if (ownTotal === 0n) throw new Error("This wallet has no pledges in the pot");
    const remaining = pot.pledges.filter((p) => p.pledger !== pledger);
    const { escrowScript, scriptAddress } = this.getScripts();
    const parts = [
      spend.plutus({
        utxo: potUtxo,
        script: { code: escrowScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr2([pledger]) },
        label: "pot",
      }),
      referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      guard.pubKey({ keyHash: pledger }),
      validity({ from: Number(pot.deadline) + 1 }),
      output({
        address: await this.walletAddress(),
        value: { lovelace: ownTotal },
        label: "refund",
      }),
    ];
    if (remaining.length > 0) {
      parts.push(
        output({
          address: scriptAddress,
          value: { lovelace: sumPledges(remaining) },
          datum: { type: "inline", data: potDatumData({ ...pot, pledges: remaining }) },
          label: "pot",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  };
}
