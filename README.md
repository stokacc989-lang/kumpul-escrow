# KumpulEscrow

Group money pots on Cardano. KumpulEscrow lets a group collect ADA toward a
shared goal — a community fund, a team gift, a crowdfunded event — with the
rules enforced by a smart contract instead of trust in whoever holds the
money:

- An organizer creates a **pot** with a beneficiary, a goal amount, and a
  deadline, and makes the first pledge.
- Anyone can **pledge** ADA to the pot while it is open (minimum 2 ADA per
  pledge).
- After the deadline, if the pledges reach the goal, the **beneficiary
  claims** the whole pot. If the goal is missed, every pledger **refunds**
  their own pledges — nobody else can touch them.
- The protocol can be **paused** in an emergency through the
  contracts-library Settings instance that every pot checks before it moves.

The name comes from the Indonesian word *kumpul* — to gather, to collect
together.

**Try it live:** the dApp is hosted at
[stokacc989-lang.github.io/kumpul-escrow](https://stokacc989-lang.github.io/kumpul-escrow/)
(preprod; connect a CIP-30 wallet set to the preprod network). A short
pitch deck is in [`pitch/kumpul-escrow-pitch.pdf`](pitch/kumpul-escrow-pitch.pdf).

![The KumpulEscrow dApp: connect a wallet, create a pot, and watch pledges accumulate](docs/img/dapp-home.png)

## Team

- Treza Junianto (solo) — junikovlak@gmail.com, GitHub
  [stokacc989-lang](https://github.com/stokacc989-lang)

## How it works

The on-chain logic is a single Aiken spend validator
(`on-chain/validators/kumpul_escrow.ak`). Each pot is one UTxO at the script
address whose inline datum records the beneficiary's key hash, the goal, the
deadline, and the full list of pledges made so far. Every spend of a pot —
pledge, claim, or refund — re-checks the whole accounting: the lovelace in
the pot must equal the sum of the recorded pledges, the pot holds ADA only,
there is exactly one pot input, and the Settings reference input must show
`pause_protocol = False`.

- **Pledge** — the pledger signs, the transaction must be valid before the
  deadline, and the continuing pot output appends exactly one new pledge of
  at least 2 ADA.
- **Claim** — only after the deadline, only when the total reaches the goal,
  and only with the beneficiary's signature. The pot closes.
- **Refund** — only after the deadline, only when the goal was missed, and
  only the pledger themselves can take their pledges back; the continuing
  output keeps everyone else's pledges untouched, and the last refund closes
  the pot.

The full specification, including invariants and edge cases, is in
[`spec/kumpul-escrow.md`](spec/kumpul-escrow.md).

The project is built with [cardano-init](https://github.com/input-output-hk/cardano-init)
(Aiken + MeshJS + Yaci DevKit) and uses the
[contracts-library](https://github.com/input-output-hk/contracts-library)
Settings protocol for the emergency pause, on-chain through
`contracts-library-aiken` and off-chain through `@contracts-library/meshjs`.

## Preprod deployment

The validator and a Settings instance are live on the Cardano **preprod**
testnet:

| Item | Value |
| --- | --- |
| KumpulEscrow script hash | `5efcff1af02ed2e6cd6611e2dbf8b11ccd6cb4ec874e6467b6a58726` |
| KumpulEscrow script address | `addr_test1wp00elc67qhd9ekdvcg79klckywv6m95ajr5uer8k6jcwfsa56mqt` |
| Settings policy id | `bc3e70411c2cefb6b6109fad41249260eee547234f76c7534ef84af5` |
| Settings token name | `73657474696e6773` ("settings") |
| Settings script address | `addr_test1wz7ruuzprskwld4kzz066sfyjfswae28yd8hd36nfmuy4ag4ayz78` |
| Settings launch tx | [`4c8e44af…79e1`](https://preprod.cardanoscan.io/transaction/4c8e44af5f95880610354e0a7f28db0f9da328034aff506789a23a8bd29379e1) |
| Reference script deployment tx | [`df8b50cb…6b96b`](https://preprod.cardanoscan.io/transaction/df8b50cb4fd442ca77b31f07dba885e6f50e7386d98cf8f49602aaa4aaecb96b) |

Two complete pot lifecycles were run on preprod as a public demo:

**Claim path** (goal 5 ADA, reached):

1. Pot created — [`674aca64…3952`](https://preprod.cardanoscan.io/transaction/674aca64c1dce72322760bce4f4a21dd442e85f32ac06dbb79d068a23fa03952)
2. Pledge of 3 ADA (pot reaches 5 ADA) — [`4765dc49…4ae3`](https://preprod.cardanoscan.io/transaction/4765dc49eb9055207499f76d84cbcfcd95b2b19e61865612cf63516451f94ae3)
3. Beneficiary claim after the deadline — [`f64e9bd5…4dc1`](https://preprod.cardanoscan.io/transaction/f64e9bd5286256826d6ada749a4b91279e22f1ddab865a7acd4da84110da4dc1)

**Refund path** (goal 10 ADA, missed at 4 ADA):

1. Pot created — [`30d51577…0cc7`](https://preprod.cardanoscan.io/transaction/30d515775516f9ab867eb342e151bf0643b29b577c9c39c2cbb7f8eb0cc50cc7)
2. Pledge of 2 ADA — [`cc108b82…1456`](https://preprod.cardanoscan.io/transaction/cc108b8287fd9ca0e487b90f65256927dd715da75438c475eab167c98e671456)
3. Pledger refund after the deadline — [`143a54ac…981b`](https://preprod.cardanoscan.io/transaction/143a54acb07cb4ef33e9e482f09b6aa89687c2149e1a5e3dfd6e7103a89e981b)

The Settings deployment record the frontend and CLI bind to is committed at
[`off-chain/settings.json`](off-chain/settings.json).

## Run it

You need [`just`](https://just.systems), Aiken, and Node.js 20+ (the
cardano-init toolchain provides them). From the repository root:

```bash
just build     # build every component (on-chain first, producing the blueprint)
just test      # run every component's tests, including the devnet end-to-end tests
just frontend  # build the dApp and serve it at http://localhost:5173
```

The frontend talks to Cardano preprod. Open it with a CIP-30 wallet (Lace,
Eternl, …) set to the preprod network, connect, and you can create pots,
pledge, claim, and refund. The same build is hosted on GitHub Pages at
[stokacc989-lang.github.io/kumpul-escrow](https://stokacc989-lang.github.io/kumpul-escrow/)
— no local setup needed to try it.

![The dApp at phone width](docs/img/dapp-mobile.png) By default it reads the chain through the public
Koios preprod API, which needs no key. To use your own Blockfrost project
instead, set `BLOCKFROST_API_KEY` in the environment before building (see
[`.env.example`](.env.example)).

### Command line

The off-chain CLI drives the same flows from a terminal, signing with a
local preprod wallet:

```bash
just -f off-chain/Justfile wallet-new     # create a fresh testnet wallet (off-chain/.env.local)
just -f off-chain/Justfile escrow-address # print the escrow script hash and address
just -f off-chain/Justfile pot-create 5 60 2   # pot: 5 ADA goal, 60 minutes, 2 ADA first pledge
just -f off-chain/Justfile pot-list
just -f off-chain/Justfile pot-pledge <txHash> 3
just -f off-chain/Justfile pot-claim <txHash>
just -f off-chain/Justfile pot-refund <txHash>
```

Fund the wallet from a preprod faucet first (for example the
[official faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/)).
Everything here is testnet-only; no real funds are involved.

## Architecture

```
kumpul-escrow/
├── Justfile          # top-level build / test / clean / frontend
├── on-chain/         # Aiken validators (KumpulEscrow + the gift-card template)
├── off-chain/        # MeshJS library + CLI (transaction builders, Settings driver)
├── frontend/         # CIP-30 dApp (esbuild bundle, served statically)
├── devnet/           # Yaci DevKit local devnet + integration tests
├── blueprint/        # CIP-57 Plutus blueprint produced by the on-chain build
├── spec/             # protocol specification
├── pitch/            # pitch deck PDF for the hackathon submission
├── docs/img/         # dApp screenshots used in this README and the pitch
└── .env.example      # provider configuration (Blockfrost / Koios / devnet)
```

The components compose through two seams, as cardano-init intends: the
**blueprint** (`blueprint/plutus.json`) carries the compiled validators from
the on-chain build to the off-chain library and frontend, and the **`.env`**
file carries the chain connection — a local devnet's `INDEXER_URL` when one
is running, otherwise your Blockfrost key, otherwise the public Koios API.

## Testing

- `just -f on-chain/Justfile test` — Aiken unit tests for the escrow
  validator: pledge/claim/refund happy paths plus the failure cases (paused
  protocol, malformed pot accounting, claim before the deadline, refund of
  someone else's pledge, and more).
- `just -f off-chain/Justfile test` — TypeScript unit tests for the datum
  encoding and transaction builders, plus devnet integration tests that run
  the full claim and refund lifecycles against a local Yaci devnet.
- `just test` — everything, with the devnet end-to-end tests included (they
  need `yaci-devkit` installed: `npm install -g @bloxbean/yaci-devkit`).

## Notes

- The gift-card validator from the cardano-init template is kept alongside
  the escrow validator; it exercises the same Settings pause and serves as a
  worked example of the pattern.
- `@contracts-library/meshjs` is pre-release and unaudited; the Aiken and
  npm versions are pinned together and should be bumped together.
