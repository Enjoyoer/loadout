# Reviewer operation

The former [web lane](web-lane.md "runtime") is retired. These review rules still apply to ordinary reviews; historical web rounds may be reconciled and collected, not relaunched. See [Simplifier remit](simplifier-review.md "runtime").

## Review rules

These rules bind every review of a candidate, browser or not, and other skills point here.

- **R1 Review budget.** One review per task, across heads and PR versions; accepted fixes go in without another round. `review-security` too: the PM checks its fixes by reading the diff. See [security review escalation](routing.md#security-review-escalation "branch:routing").
- **R2 One reviewer.** The owning PM launches one authoritative reviewer per candidate head at a time. Owner-requested research panels and separately scoped audits are exempt from the count only. Reviewers never launch agents.

## Collect and repair

Call `collectReview(taskPath, {agentId, status, reviewId, reason})` using observed terminal `finished` or `failed`, numeric GitHub review ID, and applicable failure reason.

The PM triages findings and sends accepted repairs through the Worker state machine. Changed bytes require a new committed, published, and tested head. Completed verdict rounds cannot be reused on the same head.

A terminal model, connector, infrastructure, or formal-review failure records review unavailable, never approval. There is no review fallback or local retry. A failed round ends review for that PR run; unavailable review permits delivery after normal PM verification.

Set adapter errors' `terminal: true` only when the platform confirms no ongoing generation. Lost launch responses retain their round labels. Reconcile the actual lane read-only; once terminal, pass observed `labels`, `agentId`, and status to `collectReview`. Both `opc.run` and `opc.review-round` must match.
