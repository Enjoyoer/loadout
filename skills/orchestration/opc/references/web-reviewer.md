# Reviewer operation

The former [web lane](web-lane.md "runtime") is retired. These review rules still apply to ordinary reviews; historical web rounds may be reconciled and collected, not relaunched. See [Simplifier remit](simplifier-review.md "runtime").

## Review rules

These rules bind every review of a candidate, browser or not, and other skills point here.

- **R1 Review budget.** At most one ordinary review per PR. For `review-security`, one round and one fix check of accepted repairs on the repaired head. There, only when the primary review ran on the Sol route, after the Sol lane ends in a terminal failure (a launch failure, provider refusal, rate limit or quota stop, or a failure a continue follow-up did not clear) or a blocker verdict, the round may add one sequential Opus xhigh lane on the same head and brief by the [security review escalation](routing.md#security-review-escalation "branch:routing"), without asking the owner again (decision 332). A primary Opus review gets no escalation. The PM checks the primary agent, its terminal outcome, the candidate head and brief, that no other reviewer is running and that the one escalation has not been used. A Worker route record binds none of these outcomes; a web reviewer round is not a Worker verdict. Do not substitute an owner-named command for a refused escalation. Other findings become follow-ups.
- **R2 One reviewer.** The owning PM launches one authoritative reviewer per candidate head at a time. Owner-requested research panels and separately scoped audits are exempt from the count only. Reviewers never launch agents.

## Collect and repair

Call `collectReview(taskPath, {agentId, status, reviewId, reason})` using observed terminal `finished` or `failed`, numeric GitHub review ID, and applicable failure reason. The helper checks live evidence against the remit. The account is discovered, not configured. Task-state validates Pro provider and one latest active round. Preserve legacy fallback evidence outside new tasks.

The PM triages findings and sends accepted repairs through the Worker state machine. Changed bytes require a new committed, published, and tested head. Completed verdict rounds cannot be reused on the same head.

A terminal model, connector, infrastructure, or formal-review failure records review unavailable, never approval. There is no review fallback or local retry. A failed round ends review for that PR run; unavailable review permits delivery after normal PM verification.

Set adapter errors' `terminal: true` only when the platform confirms no ongoing generation. Lost launch responses retain their round labels. Reconcile the actual lane read-only; once terminal, pass observed `labels`, `agentId`, and status to `collectReview`. Both `opc.run` and `opc.review-round` must match.

## Delivery gate

`verifyDelivery` rereads complete live review history, including unavailable rounds.
