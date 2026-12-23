---
name: attribution
description: "For attribution reports, latency maps and questions about where time goes, what uses storage, who spends tokens or money, or who owns and uses a tool."
---

# Attribution

Identify the resource, scope (system and window or snapshot), and decision the report should inform. If any are unclear from context, ask once before measuring, all three in one message, filled in where you know them.

Work read-only. Propose cuts; do not apply them. Ask before you sign in anywhere or open mail, messages, bank or other private records. For a big job, give separate parts to helper agents if you have them. Consult `references/local.md` if present.

## What to count

- **Time:** map a request, turn or job as below.
- **Space:** distinguish logical size from allocated and reclaimable bytes. Count shared blocks once or mark overlap unknown.
- **Tokens or money:** group usage by caller and model. Separate billed charges from calculations using dated rates; show cache and retry treatment.
- **Ownership:** count distinct items. Label each ours, third-party, ours wrapping third-party, or unknown. Cite source or upstream and identify observed consumers. Configuration alone doesn't prove use.

## Latency map

Measure, never estimate. Trace one run ID from start to finish using timestamps, traces, HAR or logs on a common clock. Record each stage's boundaries, including waits and retries. Show parallel spans; count their union once for elapsed coverage. Don't add children to parents. Mark gaps unmeasured. Identify which stages actually delayed completion when dependencies are known.

If your app can draw a timeline, show one from the HAR or spans (name, start offset, duration, depth) in milliseconds. Otherwise list the same timings in start order.

## Report

Keep the chat answer short: the total, the top contributors and the cuts worth making. Give the rest when asked, or in a file.

1. **Total:** answer the decision first. Give units, scope, evidence, coverage and exclusions. Label missing data **unmeasured**, never zero. Call partial totals subtotals.
2. **Breakdown:** group by owner and component. Reconcile to the total with an unattributed remainder where known. Flag non-additive rows.
3. **Top contributors:** rank comparable amounts, cite evidence and name the denominator for shares. Distinguish proxies from direct measurements.
4. **Cuts:** separate one-time recovery from durable reductions. For each give expected saving, basis, period and risk. Mark unsupported savings unknown; don't sum overlapping cuts. Where a measurable score fits, offer to improve the top contributor in scored rounds (the hill-climb skill, if installed).
