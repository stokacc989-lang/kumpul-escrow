import { existsSync, writeFileSync } from "node:fs";

import { MeshWallet, output, TxBuilder } from "@meshsdk/core";

import { getBundledValidators, hasBundledBlueprint } from "./contract.js";
import {
  createEscrowContractFromEnv,
  createGiftCardContractFromEnv,
  createProvider,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and gift
// card commands. It submits real transactions when the blueprint is bundled and
// the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                 # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts create <name> <lovelace>
//   npx tsx src/cli.ts redeem <createTxHash>

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { giftCard, redeem, escrow } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  gift_card (mint):  ${giftCard.length} hex chars`);
  console.log(`  redeem    (spend): ${redeem.length} hex chars`);
  console.log(`  kumpul_escrow:     ${escrow.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createGiftCardContractFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createGiftCardContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; gift cards are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function create(tokenName: string, lovelace: string): Promise<void> {
  const { contract, wallet, provider } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const built = await contract.createGiftCard(tokenName, { lovelace: BigInt(lovelace) });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Gift card "${tokenName}" created.`);
  console.log(`  tx: ${txHash}`);
  console.log("Redeem it with:");
  console.log(`  npx tsx src/cli.ts redeem ${txHash}`);
}

async function redeem(createTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const giftCardUtxo = await contract.getGiftCardUtxo(createTxHash);
  if (giftCardUtxo === undefined) {
    throw new Error(
      `No gift-card UTxO (output with an inline datum) found in tx ${createTxHash}.`,
    );
  }

  const built = await contract.redeemGiftCard(giftCardUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());

  console.log("Gift card redeemed; assets released to your wallet.");
  console.log(`  tx: ${txHash}`);
}

const ada = (lovelace: bigint) => `${Number(lovelace) / 1_000_000} ADA`;

async function connectEscrow() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createEscrowContractFromEnv({ env, deployment });
}

async function walletNew(): Promise<void> {
  if (existsSync(".env.local")) {
    throw new Error(".env.local already exists; refusing to overwrite a wallet");
  }
  const env = loadEnv();
  const network = (process.env.CARDANO_NETWORK ?? "preprod") as
    | "preview"
    | "preprod"
    | "mainnet";
  const provider = createProvider({
    kind: "koios",
    network: network === "mainnet" ? "mainnet" : network,
  });
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : brewed.split(/\s+/);
  const wallet = new MeshWallet({
    networkId: network === "mainnet" ? 1 : 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  writeFileSync(
    ".env.local",
    `CARDANO_NETWORK=${network}\nMNEMONIC="${words.join(" ")}"\n`,
    { mode: 0o600 },
  );
  console.log("Fresh testnet wallet created; mnemonic saved to .env.local (gitignored).");
  console.log(`  address: ${address}`);
  console.log("Fund it from the preprod faucet: https://faucet.cardano.org");
  void env;
}

async function escrowAddress(): Promise<void> {
  const { escrow } = await connectEscrow();
  const scripts = escrow.getScripts();
  console.log(`KumpulEscrow script hash:    ${scripts.scriptHash}`);
  console.log(`KumpulEscrow script address: ${scripts.scriptAddress}`);
}

async function deployRefScript(): Promise<void> {
  const { escrow, wallet, provider } = await connectEscrow();
  const scripts = escrow.getScripts();
  const address = await wallet.getChangeAddress();
  const builder = new TxBuilder({
    network: await resolveNetwork(requireEnv(), provider),
    provider,
  });
  const built = await builder.build(
    [
      output({
        address,
        // A reference-script UTxO must carry the minimum ADA for its size
        // (the escrow script needs roughly 13 ADA on preprod).
        value: { lovelace: 14_000_000n },
        scriptRef: { code: scripts.escrowScript, version: "V3" },
        label: "refScript",
      }),
    ],
    { payer: wallet },
  );
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log("KumpulEscrow reference script deployed.");
  console.log(`  tx: ${built.txHash}`);
  console.log(`  script address: ${scripts.scriptAddress}`);
}

async function potCreate(goalAda: string, deadlineMinutes: string, pledgeAda: string) {
  const { escrow, wallet, provider } = await connectEscrow();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10000");
  const deadline = BigInt(Date.now() + Number(deadlineMinutes) * 60_000);
  const built = await escrow.createPot({
    goal: BigInt(Math.round(Number(goalAda) * 1_000_000)),
    deadline,
    firstPledge: BigInt(Math.round(Number(pledgeAda) * 1_000_000)),
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log("Pot created.");
  console.log(`  tx: ${built.txHash}`);
  console.log(`  goal: ${goalAda} ADA, deadline: ${new Date(Number(deadline)).toISOString()}`);
  console.log(`Pledge with:  npx tsx src/cli.ts pot-pledge ${built.txHash} <ada>`);
}

async function potList(): Promise<void> {
  const { escrow } = await connectEscrow();
  const pots = await escrow.listPots();
  if (pots.length === 0) {
    console.log("No pots at the script address yet.");
    return;
  }
  for (const pot of pots) {
    const status =
      Date.now() <= Number(pot.deadline)
        ? "open for pledges"
        : pot.total >= pot.goal
          ? "goal reached — claimable"
          : "goal missed — refundable";
    console.log(
      `pot ${pot.utxo.input.txHash}#${pot.utxo.input.outputIndex}: ` +
        `${ada(pot.total)} / ${ada(pot.goal)} (${pot.pledges.length} pledges), ` +
        `deadline ${new Date(Number(pot.deadline)).toISOString()} — ${status}`,
    );
  }
}

async function potFromTx(txHash: string) {
  const { escrow, wallet, provider } = await connectEscrow();
  const utxo = await escrow.getPotUtxo(txHash);
  if (utxo === undefined) throw new Error(`No pot UTxO found in tx ${txHash}`);
  return { escrow, wallet, provider, utxo };
}

async function potPledge(txHash: string, pledgeAda: string) {
  const { escrow, wallet, provider, utxo } = await potFromTx(txHash);
  const built = await escrow.pledge(
    utxo,
    BigInt(Math.round(Number(pledgeAda) * 1_000_000)),
  );
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`Pledged ${pledgeAda} ADA.`);
  console.log(`  tx: ${built.txHash}`);
}

async function potClaim(txHash: string) {
  const { escrow, wallet, provider, utxo } = await potFromTx(txHash);
  const built = await escrow.claim(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log("Pot claimed by the beneficiary.");
  console.log(`  tx: ${built.txHash}`);
}

async function potRefund(txHash: string) {
  const { escrow, wallet, provider, utxo } = await potFromTx(txHash);
  const built = await escrow.refund(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log("Pledges refunded.");
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create":
      if (args.length < 2) {
        throw new Error("usage: create <tokenName> <lovelace>");
      }
      await create(args[0]!, args[1]!);
      break;
    case "redeem":
      if (args.length < 1) {
        throw new Error("usage: redeem <createTxHash>");
      }
      await redeem(args[0]!);
      break;
    case "wallet-new":
      await walletNew();
      break;
    case "escrow-address":
      await escrowAddress();
      break;
    case "deploy-refscript":
      await deployRefScript();
      break;
    case "pot-create":
      if (args.length < 3) {
        throw new Error("usage: pot-create <goalAda> <deadlineMinutes> <firstPledgeAda>");
      }
      await potCreate(args[0]!, args[1]!, args[2]!);
      break;
    case "pot-list":
      await potList();
      break;
    case "pot-pledge":
      if (args.length < 2) throw new Error("usage: pot-pledge <potTxHash> <ada>");
      await potPledge(args[0]!, args[1]!);
      break;
    case "pot-claim":
      if (args.length < 1) throw new Error("usage: pot-claim <potTxHash>");
      await potClaim(args[0]!);
      break;
    case "pot-refund":
      if (args.length < 1) throw new Error("usage: pot-refund <potTxHash>");
      await potRefund(args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | create | redeem | " +
          "wallet-new | escrow-address | deploy-refscript | pot-create | " +
          "pot-list | pot-pledge | pot-claim | pot-refund",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
