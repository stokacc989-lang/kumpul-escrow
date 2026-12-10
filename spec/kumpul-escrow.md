# KumpulEscrow protocol

## Overview

**KumpulEscrow** is a group money pot escrow for Cardano. An **organizer**
creates a pot naming a **beneficiary**, a funding **goal** (ADA) and a
**deadline**. Anyone can **pledge** ADA into the pot before the deadline;
every pledge is recorded on-chain in the pot's datum. After the deadline:

- goal reached → the beneficiary **claims** the whole pot;
- goal missed → every pledger **refunds** exactly their own pledges.

The pot UTxO's lovelace always equals the sum of the recorded pledges. Every
spend re-checks that invariant, so a malformed pot can never move: its
creator only ever locks their own funds.

Like the gift-card example, every action is gated by the contracts-library
**Settings** protocol: while `pause_protocol` is `True`, no pot can be
pledged to, claimed or refunded. Which Settings instance counts is fixed by
the validator parameters, never by a datum or redeemer.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Organizer   | Creates the pot (beneficiary, goal, deadline) and usually pledges first. |
| Pledger     | Pledges ADA before the deadline; refunds after it if the goal is missed. |
| Beneficiary | Claims the pot after the deadline if the goal is reached.           |
| Admin       | Owns the Settings instance; can pause the protocol.                 |

## Validator: `kumpul_escrow` (spending)

Parameters: `settings_policy: PolicyId`, `settings_token_name: AssetName`
(the contracts-library Settings NFT).

Datum (`PotDatum`, inline):

| Field         | Meaning                                            |
|---------------|----------------------------------------------------|
| `beneficiary` | Verification-key hash allowed to claim.            |
| `goal`        | Funding goal in lovelace (> 0).                    |
| `deadline`    | POSIX time (ms). Pledges close at it; claim/refund open after it. |
| `pledges`     | Ordered list of `{ pledger, amount }`. Their sum is the pot value. |

Redeemer (`Action`): `Pledge { pledger }` | `Claim` | `Refund { pledger }`.

Common rules (every spend): exactly one pot input; pot lovelace == sum of
pledges; ADA only; goal > 0; protocol not paused (Settings reference input).

| Redeemer | Must hold |
|----------|-----------|
| `Pledge` | Pledger signed; validity range ends by the deadline; exactly one continuing pot output whose datum appends `{ pledger, increase }` (beneficiary/goal/deadline unchanged) and whose value grew by `increase ≥ 2 ADA`. |
| `Claim`  | Validity range starts after the deadline; total ≥ goal; beneficiary signed; no continuing pot output (pot closed). |
| `Refund` | Validity range starts after the deadline; total < goal; pledger signed and has pledges > 0; continuing pot output (if pledges remain) carries exactly the remaining pledges and their sum; refunding the last pledge closes the pot. |

## Transactions

### Create
Pay ≥ 2 ADA to the script address with an inline `PotDatum` whose pledges
sum to the paid amount (the organizer's first pledge). No validator runs on
creation; the invariant is enforced at spend time.

### Pledge
Spend the pot UTxO with redeemer `Pledge { pledger }`, pay the continuing
pot output (old value + pledge, appended datum), sign as the pledger, set
the validity upper bound ≤ deadline.

### Claim
Spend the pot UTxO with redeemer `Claim`, sign as the beneficiary, validity
lower bound > deadline, pay the pot value to the beneficiary.

### Refund
Spend the pot UTxO with redeemer `Refund { pledger }`, sign as the pledger,
validity lower bound > deadline, pay the continuing pot output (remaining
pledges) if any, and pay the pledger their refunded amount.

## Invariants

1. **Conservation.** Pot lovelace == sum of recorded pledges, before and
   after every action. Funds enter only as recorded pledges and leave only
   as a full claim or an exact own-pledge refund.
2. **No stealing.** A refund removes exactly the signer's pledges; the
   continuing datum and value must match the remaining pledges exactly.
3. **Deadline discipline.** Pledges are impossible after the deadline;
   claim/refund are impossible at or before it (validity-range enforced).
4. **Beneficiary-only claim.** Only the beneficiary's signature can claim,
   and only when the goal is reached.
5. **Pause.** While the Settings instance is paused, no pot moves.

## Implementation

- Validator: `on-chain/validators/kumpul_escrow.ak` (14 unit tests).
- Transactions: `off-chain/src/escrow.ts` (MeshJS builders) + CLI.
- Frontend: `frontend/` (CIP-30 wallet, preprod).
