# Redacted data requirements and shadow-mode plan

## What a redacted sample must carry

A sample is redacted before it reaches the router. No credential, account number, name,
address or customer record. References are stable pseudonyms. Adapters live in
`src/adapters.ts` and reject a sample that cannot support a comparable claim.

Per leg:
- source class (provider, partner, internal) and a stable redacted provider reference.
- from and to location and asset, rail, provider, network if any.
- rate as a rational with the observation timestamp, and the benchmark as a rational with
  the same timestamp. A rate and benchmark with different timestamps are refused, because
  the spread would not be comparable.
- fixed fee in numeraire minor units, fee bps, minimum and maximum amount.
- firm or indicative, and the quote TTL.
- duration and jitter, finality class.
- capacity or prefunding in numeraire minor units.
- shared dependency identifiers for correlated-outage reasoning.
- business calendar identifier.

Per observed event:
- leg reference, attempt reference, event reference, redacted provider reference.
- status, occurred-at and recorded-at as UTC.
- actual debit and credit with asset and scale.
- evidence reference.

## What is deliberately absent

No names, no account numbers, no raw provider payloads, no credentials, no live endpoints.
The router never needs the identity of a person to route a payment.

## Adapter checks

`ingestLegSamples` reports accepted and rejected counts with a reason per reject. A sample
with a non-integer amount, min above max, a firm quote with no TTL, or mismatched rate and
benchmark timestamps is refused. Run `node --test test/core.test.ts` to exercise the adapter
rules.

## Shadow mode, no live movement

Run the router beside the existing routing on the same requests and log both decisions.
Nothing moves because of the router.

1. Capture the request, the decision-time inputs (graph version, policy version, asOf,
   quotes with expiry, benchmarks), the router decision, the existing decision, and the
   route lineage.
2. Do not act on the router decision. The existing system moves the money.
3. Record realized outcomes from observed events: settlement time, recipient funds usable
   time, actual amounts, failed attempts, refunds, duplicate notifications.
4. Compare on paired chronological workloads. Historical chosen routes do not reveal the
   outcomes of untried routes, so label the comparison and bound the counterfactual. Report
   coverage, rejects and breaches by corridor and size.
5. Include unseen corridors and shocks. Keep cold, warm, stale and degraded paths separate.
6. Promote the router only after it beats the baseline beyond the repeatability noise
   threshold on paired runs, with no protected regression and no safety breach.

## Open evidence gaps

- No real volume, liquidity, tariff or event history. All synthetic scenarios are labeled.
- The outage and reliability model is a labeled assumption, not calibrated.
- No human usability result. The incident decision aid is an automation check only, and
  human results are marked unknown in `docs/INCIDENTS.md`.
