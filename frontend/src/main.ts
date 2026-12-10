import {
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
} from "@meshsdk/core";
import {
  EscrowContract,
  settingsRefFor,
  type PotState,
} from "kumpul-escrow-off-chain";

import { SETTINGS_DEPLOYMENT } from "./deployment.js";

// KumpulEscrow dApp: CIP-30 wallet on Cardano preprod. The chain provider is
// Blockfrost when the runner built with BLOCKFROST_API_KEY, else the public
// Koios preprod API (free, no key).

const BLOCKFROST_API_KEY = process.env.BLOCKFROST_API_KEY ?? "";

const provider = BLOCKFROST_API_KEY
  ? new BlockfrostProvider(BLOCKFROST_API_KEY)
  : new KoiosProvider("https://preprod.koios.rest/api/v1");

const settings = settingsRefFor(SETTINGS_DEPLOYMENT, 0);

let escrow: EscrowContract | null = null;
let walletKeyHash = "";

const $ = (id: string) => document.getElementById(id)!;
const status = (msg: string, err = false) => {
  const el = $("status");
  el.textContent = msg;
  el.className = err ? "status err" : "status";
};
const ada = (lovelace: bigint) => `${Number(lovelace) / 1_000_000} ADA`;
const toLovelace = (adaValue: string) =>
  BigInt(Math.round(Number(adaValue) * 1_000_000));

async function connect(): Promise<void> {
  const wallets = BrowserWallet.getInstalledWallets();
  if (wallets.length === 0) {
    status("No CIP-30 wallet found. Install a Cardano wallet (e.g. Lace, Eternl) set to preprod.", true);
    return;
  }
  const wallet = await BrowserWallet.enable(wallets[0]!.id);
  const networkId = await wallet.getNetworkId();
  if (networkId !== 0) {
    status("Wallet is on mainnet — switch it to the preprod testnet and reconnect.", true);
    return;
  }
  escrow = new EscrowContract({ provider, network: "preprod", wallet, settings });
  walletKeyHash = await escrow.walletKeyHash();
  $("wallet").textContent = await escrow.walletAddress();
  $("script").textContent = `Escrow script: ${escrow.getScripts().scriptAddress}`;
  status("Wallet connected.");
  await refresh();
}

async function submit(built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }, label: string) {
  status(`${label}: signing…`);
  await built.sign();
  status(`${label}: submitting…`);
  await built.submit();
  status(`${label} submitted: ${built.txHash}`);
  setTimeout(() => void refresh(), 4000);
}

async function refresh(): Promise<void> {
  if (!escrow) return;
  const pots = await escrow.listPots();
  const container = $("pots");
  container.innerHTML = pots.length === 0 ? "<p>No pots yet. Create the first one above.</p>" : "";
  for (const pot of pots) container.appendChild(potCard(pot));
}

function potCard(pot: PotState): HTMLElement {
  const el = document.createElement("div");
  el.className = "card";
  const pct = Math.min(100, Number((pot.total * 100n) / pot.goal));
  const deadlinePassed = Date.now() > Number(pot.deadline);
  const goalReached = pot.total >= pot.goal;
  const mine = pot.pledges
    .filter((p) => p.pledger === walletKeyHash)
    .reduce((acc, p) => acc + p.amount, 0n);
  const state = !deadlinePassed
    ? "Open for pledges"
    : goalReached
      ? "Goal reached — beneficiary can claim"
      : "Goal missed — pledgers can refund";

  el.innerHTML = `
    <div class="row"><strong>${ada(pot.total)} / ${ada(pot.goal)}</strong><span>${state}</span></div>
    <div class="bar"><div style="width:${pct}%"></div></div>
    <p>Deadline: ${new Date(Number(pot.deadline)).toLocaleString()} · ${pot.pledges.length} pledge(s)${mine > 0n ? ` · yours: ${ada(mine)}` : ""}</p>
    <p class="mono">Beneficiary: ${pot.beneficiary}<br/>Pot UTxO: ${pot.utxo.input.txHash}#${pot.utxo.input.outputIndex}</p>
    <div class="row">
      <input type="number" value="2" min="2" step="1" aria-label="Pledge amount in ADA" />
      <button data-act="pledge">Pledge</button>
      <button data-act="claim">Claim (beneficiary)</button>
      <button data-act="refund">Refund my pledges</button>
    </div>`;

  const amount = el.querySelector("input") as HTMLInputElement;
  el.querySelector('[data-act="pledge"]')!.addEventListener("click", () =>
    void guard(async () => submit(await escrow!.pledge(pot.utxo, toLovelace(amount.value)), "Pledge")),
  );
  el.querySelector('[data-act="claim"]')!.addEventListener("click", () =>
    void guard(async () => submit(await escrow!.claim(pot.utxo), "Claim")),
  );
  el.querySelector('[data-act="refund"]')!.addEventListener("click", () =>
    void guard(async () => submit(await escrow!.refund(pot.utxo), "Refund")),
  );
  return el;
}

async function guard(fn: () => Promise<void>): Promise<void> {
  if (!escrow) {
    status("Connect a wallet first.", true);
    return;
  }
  try {
    await fn();
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
}

$("connect").addEventListener("click", () => void guard(connect));
$("refresh").addEventListener("click", () => void guard(refresh));
$("create").addEventListener("click", () =>
  void guard(async () => {
    const deadline = BigInt(
      Date.now() + Number(($("minutes") as HTMLInputElement).value) * 60_000,
    );
    const built = await escrow!.createPot({
      goal: toLovelace(($("goal") as HTMLInputElement).value),
      deadline,
      firstPledge: toLovelace(($("pledge") as HTMLInputElement).value),
    });
    await submit(built, "Create pot");
  }),
);
