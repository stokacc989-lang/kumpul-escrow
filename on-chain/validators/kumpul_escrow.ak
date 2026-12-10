use aiken/collection/list
use aiken/interval.{Finite, Interval, after, before}
use cardano/address.{Script, from_script}
use cardano/assets.{
  AssetName, PolicyId, from_lovelace, lovelace_of, without_lovelace, zero,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

// KumpulEscrow — a group money pot escrow.
//
// An organizer creates a pot: a UTxO at this script address holding ADA and
// a `PotDatum` naming the beneficiary, the funding goal and the deadline.
// Anyone can pledge ADA into the pot before the deadline; every pledge is
// recorded in the datum. After the deadline:
//
//   * goal reached  -> the beneficiary claims the whole pot;
//   * goal missed   -> every pledger refunds exactly their own pledges.
//
// The pot UTxO's lovelace always equals the sum of the recorded pledges.
// Every action re-checks that invariant, so a malformed pot (value != sum of
// pledges) can never be spent: its creator only locks their own funds.
//
// Like the gift card, every action is gated by the contracts-library
// Settings protocol: while `pause_protocol` is True nothing moves. The
// Settings instance is fixed by the validator parameters.

/// One recorded pledge inside a pot.
pub type PledgeEntry {
  pledger: ByteArray,
  amount: Int,
}

/// The pot state carried as the script UTxO's inline datum.
pub type PotDatum {
  /// Verification-key hash allowed to claim once the goal is reached.
  beneficiary: ByteArray,
  /// Funding goal in lovelace. Must be positive.
  goal: Int,
  /// Deadline as POSIX time in milliseconds. Pledges close at the deadline;
  /// claim/refund open after it.
  deadline: Int,
  /// Every pledge made so far, in order. The pot's lovelace is their sum.
  pledges: List<PledgeEntry>,
}

/// Actions a pot UTxO can be spent with.
pub type Action {
  /// Add `amount` lovelace from `pledger` (who must sign). Before deadline.
  Pledge { pledger: ByteArray }
  /// Beneficiary takes the pot. After deadline, goal reached.
  Claim
  /// `pledger` (who must sign) takes their pledges back. After deadline,
  /// goal missed.
  Refund { pledger: ByteArray }
}

/// Smallest pledge the protocol accepts (2 ADA). Keeps every continuing pot
/// UTxO comfortably above the minimum-UTxO threshold for its datum size.
pub const min_pledge = 2_000_000

validator kumpul_escrow(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<PotDatum>,
    redeemer: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // The pot datum must be present and well-formed.
    expect Some(pot) = datum
    let Transaction { inputs, outputs, extra_signatories, validity_range, .. } =
      tx

    // Locate our own input and its script credential.
    expect Some(own_input) =
      list.find(inputs, fn(input) { input.output_reference == own_ref })
    expect Script(own_hash) = own_input.output.address.payment_credential

    // Exactly one pot input per transaction: the accounting below is per-pot,
    // so spending two pots at once could blur their balances.
    let script_inputs =
      list.filter(
        inputs,
        fn(input) {
          input.output.address.payment_credential == Script(own_hash)
        },
      )
    expect script_inputs == [own_input]

    // Core invariant: the pot holds exactly the sum of its pledges, in ADA
    // only, and the goal is positive.
    let total = sum_pledges(pot.pledges)
    let pot_value = own_input.output.value
    expect lovelace_of(pot_value) == total
    expect without_lovelace(pot_value) == zero
    expect pot.goal > 0

    // Protocol must not be paused (contracts-library Settings gate).
    let settings =
      protocol_settings.read(tx, settings_policy, settings_token_name)
    expect !settings.pause_protocol

    when redeemer is {
      Pledge { pledger } -> {
        // Pledger signs, and the whole validity range ends by the deadline.
        expect list.has(extra_signatories, pledger)
        expect ends_by(validity_range, pot.deadline)
        // Exactly one continuing pot output, carrying the appended datum and
        // the increased value; the increase is the new pledge.
        expect [continuing] = continuing_outputs(outputs, own_hash)
        expect InlineDatum(continuing_data) = continuing.datum
        expect new_pot: PotDatum = continuing_data
        expect new_pot.beneficiary == pot.beneficiary
        expect new_pot.goal == pot.goal
        expect new_pot.deadline == pot.deadline
        expect without_lovelace(continuing.value) == zero
        let new_total = lovelace_of(continuing.value)
        let increase = new_total - total
        expect increase >= min_pledge
        expect new_pot.pledges ==
          list.concat(pot.pledges, [PledgeEntry { pledger, amount: increase }])
        True
      }
      Claim -> {
        // After the deadline, goal reached, beneficiary signs. The
        // beneficiary's signature is the authorization; where they send the
        // funds is their choice.
        expect starts_after(validity_range, pot.deadline)
        expect total >= pot.goal
        expect list.has(extra_signatories, pot.beneficiary)
        // The pot is closed: no continuing output may keep its datum alive.
        expect continuing_outputs(outputs, own_hash) == []
        True
      }
      Refund { pledger } -> {
        // After the deadline, goal missed, pledger signs and takes exactly
        // their own pledges back.
        expect starts_after(validity_range, pot.deadline)
        expect total < pot.goal
        expect list.has(extra_signatories, pledger)
        let own_total =
          pot.pledges
            |> list.filter(fn(p) { p.pledger == pledger })
            |> sum_pledges
        expect own_total > 0
        let remaining =
          list.filter(pot.pledges, fn(p) { p.pledger != pledger })
        let remaining_total = sum_pledges(remaining)
        when remaining is {
          [] -> {
            // Last pledger out closes the pot.
            expect continuing_outputs(outputs, own_hash) == []
            True
          }
          _ -> {
            expect [continuing] = continuing_outputs(outputs, own_hash)
            expect InlineDatum(continuing_data) = continuing.datum
            expect new_pot: PotDatum = continuing_data
            expect new_pot.beneficiary == pot.beneficiary
            expect new_pot.goal == pot.goal
            expect new_pot.deadline == pot.deadline
            expect new_pot.pledges == remaining
            expect lovelace_of(continuing.value) == remaining_total
            expect without_lovelace(continuing.value) == zero
            True
          }
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- HELPERS --------------------------------------

fn sum_pledges(pledges: List<PledgeEntry>) -> Int {
  list.foldl(pledges, 0, fn(p, acc) { acc + p.amount })
}

/// Outputs paying back to this script (the continuing pot UTxO).
fn continuing_outputs(outputs: List<Output>, own_hash: ByteArray) -> List<Output> {
  list.filter(
    outputs,
    fn(output) { output.address.payment_credential == Script(own_hash) },
  )
}

/// The validity range starts strictly after `time` (POSIX ms): its lower
/// bound is finite and greater than `time` (or equal when exclusive).
fn starts_after(range: Interval, time: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(bound) ->
      bound > time || (bound == time && !range.lower_bound.is_inclusive)
    _ -> False
  }
}

/// The validity range ends by `time` (POSIX ms): its upper bound is finite
/// and at most `time`.
fn ends_by(range: Interval, time: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(bound) -> bound <= time
    _ -> False
  }
}

// --------------------------------- TESTS --------------------------------------

const test_beneficiary = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const test_pledger_a = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_pledger_b = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const test_deadline = 1_800_000_000_000

fn base_pot() -> PotDatum {
  PotDatum {
    beneficiary: test_beneficiary,
    goal: 10_000_000,
    deadline: test_deadline,
    pledges: [
      PledgeEntry { pledger: test_pledger_a, amount: 4_000_000 },
      PledgeEntry { pledger: test_pledger_b, amount: 3_000_000 },
    ],
  }
}

fn script_input(pot: PotDatum) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address_from_script(),
      value: assets_from_lovelace(sum_pledges(pot.pledges)),
      datum: InlineDatum(pot),
      reference_script: None,
    },
  }
}

fn address_from_script() {
  // Any script credential works for the mock; the validator only compares
  // input/output credentials for equality.
  from_script(#"22222222222222222222222222222222222222222222222222222222")
}

fn assets_from_lovelace(amount: Int) {
  from_lovelace(amount)
}

fn continuing_output(pot: PotDatum) -> Output {
  Output {
    address: address_from_script(),
    value: assets_from_lovelace(sum_pledges(pot.pledges)),
    datum: InlineDatum(pot),
    reference_script: None,
  }
}

fn run(pot: PotDatum, redeemer: Action, tx: Transaction) -> Bool {
  kumpul_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(pot),
    redeemer,
    mock_output_reference(0),
    tx,
  )
}

fn pledge_tx() -> Transaction {
  let pot = base_pot()
  let new_pot =
    PotDatum {
      ..pot,
      pledges: list.concat(
        pot.pledges,
        [PledgeEntry { pledger: test_pledger_a, amount: 2_000_000 }],
      ),
    }
  Transaction {
    ..placeholder,
    inputs: [script_input(pot)],
    outputs: [continuing_output(new_pot)],
    extra_signatories: [test_pledger_a],
    validity_range: interval_before(test_deadline),
  }
  |> with_settings(False)
}

fn interval_before(deadline: Int) -> Interval {
  before(deadline)
}

fn interval_after(deadline: Int) -> Interval {
  after(deadline + 1)
}

test success_pledge() {
  run(base_pot(), Pledge { pledger: test_pledger_a }, pledge_tx())
}

test fail_pledge_without_signature() fail {
  let tx = Transaction { ..pledge_tx(), extra_signatories: [] }
  run(base_pot(), Pledge { pledger: test_pledger_a }, tx)
}

test fail_pledge_after_deadline() fail {
  let tx =
    Transaction { ..pledge_tx(), validity_range: interval_after(test_deadline) }
  run(base_pot(), Pledge { pledger: test_pledger_a }, tx)
}

test fail_pledge_below_minimum() fail {
  let pot = base_pot()
  let new_pot =
    PotDatum {
      ..pot,
      pledges: list.concat(
        pot.pledges,
        [PledgeEntry { pledger: test_pledger_a, amount: 1_000_000 }],
      ),
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [continuing_output(new_pot)],
      extra_signatories: [test_pledger_a],
      validity_range: interval_before(test_deadline),
    }
    |> with_settings(False)
  run(pot, Pledge { pledger: test_pledger_a }, tx)
}

test fail_pledge_when_paused() fail {
  let pot = base_pot()
  let tx =
    Transaction {
      ..pledge_tx(),
      reference_inputs: [],
    }
    |> with_settings(True)
  run(pot, Pledge { pledger: test_pledger_a }, tx)
}

test success_claim() {
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [
        PledgeEntry { pledger: test_pledger_a, amount: 6_000_000 },
        PledgeEntry { pledger: test_pledger_b, amount: 5_000_000 },
      ],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [],
      extra_signatories: [test_beneficiary],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Claim, tx)
}

test fail_claim_before_deadline() fail {
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [PledgeEntry { pledger: test_pledger_a, amount: 11_000_000 }],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [],
      extra_signatories: [test_beneficiary],
      validity_range: interval_before(test_deadline),
    }
    |> with_settings(False)
  run(pot, Claim, tx)
}

test fail_claim_goal_missed() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(base_pot())],
      outputs: [],
      extra_signatories: [test_beneficiary],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(base_pot(), Claim, tx)
}

test fail_claim_without_beneficiary_signature() fail {
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [PledgeEntry { pledger: test_pledger_a, amount: 11_000_000 }],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Claim, tx)
}

test success_refund_partial() {
  let pot = base_pot()
  let remaining =
    PotDatum {
      ..pot,
      pledges: [PledgeEntry { pledger: test_pledger_b, amount: 3_000_000 }],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [continuing_output(remaining)],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Refund { pledger: test_pledger_a }, tx)
}

test success_refund_closes_pot() {
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [PledgeEntry { pledger: test_pledger_a, amount: 4_000_000 }],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Refund { pledger: test_pledger_a }, tx)
}

test fail_refund_when_goal_reached() fail {
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [
        PledgeEntry { pledger: test_pledger_a, amount: 6_000_000 },
        PledgeEntry { pledger: test_pledger_b, amount: 5_000_000 },
      ],
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Refund { pledger: test_pledger_a }, tx)
}

test fail_refund_steals_other_pledge() fail {
  // Pledger A tries to keep B's pledge in the continuing output value while
  // removing B from the datum (value 7 ADA, datum sum 4 ADA).
  let pot = base_pot()
  let forged =
    PotDatum {
      ..pot,
      pledges: [PledgeEntry { pledger: test_pledger_a, amount: 4_000_000 }],
    }
  let bad_output =
    Output {
      ..continuing_output(forged),
      value: assets_from_lovelace(7_000_000),
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [script_input(pot)],
      outputs: [bad_output],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Refund { pledger: test_pledger_b }, tx)
}

test fail_spend_malformed_pot() fail {
  // Pot value (7 ADA) does not equal the sum of pledges (4 ADA).
  let pot =
    PotDatum {
      ..base_pot(),
      pledges: [PledgeEntry { pledger: test_pledger_a, amount: 4_000_000 }],
    }
  let bad_input =
    Input {
      ..script_input(pot),
      output: Output {
        ..script_input(pot).output,
        value: assets_from_lovelace(7_000_000),
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [bad_input],
      outputs: [],
      extra_signatories: [test_pledger_a],
      validity_range: interval_after(test_deadline),
    }
    |> with_settings(False)
  run(pot, Refund { pledger: test_pledger_a }, tx)
}
