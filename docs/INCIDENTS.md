# Two nearly identical incidents

Run `node src/cli.ts incidents` to print both and the automation verdict.

Both incidents start the same way. We sent the payout. The provider acknowledged the
instruction. Then they diverge.

## I1: lost response after acceptance

The provider accepted the instruction, our connection dropped, and no settlement arrived
inside our window. Later a settlement notification arrives under a new event id.

Evidence: an accepted event, then a timeout, then a settlement event.

Decision: hold and reconcile at the timeout. Do not fail over, because the instruction may
still settle. Once the settlement arrives, never retry.

## I2: proved rejection

The provider accepted the instruction, then returned a definitive rejection with a provider
reference and no debit. No settlement follows.

Evidence: an accepted event, then a rejected event with a provider reference and no debit.

Decision: fail over to the backup. The rejection is definitive, so the backup is safe.

## The decision aid

| Evidence present | Action | Changed by |
| --- | --- | --- |
| settlement recorded | do not retry | the settlement notification |
| ambiguous debit | hold and reconcile | the ambiguous status |
| accepted then timed out | hold and reconcile | the acceptance before the timeout |
| definitive rejection, no settlement | retry backup | the definitive rejection |
| no definitive outcome | hold and reconcile | the absence of a definitive event |

The distinction that matters is not the missing response. It is whether the provider ever
proved the instruction did not move funds. A missing response is not a rejection.

## Human result

Unknown. No person has been tested on these incidents in this run. The classification above
is an automation check only. If a human test is run later, record time, accuracy, unsafe
decisions and whether the person would use it again, and keep human results separate from
agent judgments and system performance.
