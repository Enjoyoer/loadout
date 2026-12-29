---
name: hill-climb
description: "Hill-climb, measurable improvement or speedups."
---

# Hill climb

A round counts only when a score proves it. An estimate or a diff is not a result.

Read `references/local.md` first if it exists. A subagent here is any fresh agent that has not seen this chat: your app's subagent, a worker or a new chat. Without subagents, use only a score a program counts; for taste, ask the person to score.

## 1. Agree the score first
- Propose what the score means: the metric, the scenario it runs on, the categories, the bar, and the budget (builders per round, rounds, hours, money or units).
- Target unknown? Measure where the time, space or money goes first and take that as the baseline; the attribution skill does this, if you have it. Skip it when the person names a target.
- The person confirms before any round runs. Write the agreed definition in your project notes.
- Prefer a score a program can count: tests, an eval built from real past failures, a benchmark, latency, size or token count. Use model judges (subagents that score by reading) only for taste (UI, writing, design).
- A score that a builder can raise without the work getting better is the wrong score. Fix the score with the person before climbing.

## 2. Roles
- Whoever runs this job starts the builder and each model judge as separate subagents. Subagents do not start their own. The builder never scores its own work.
- Each judge scores fresh every round, as a new subagent, without seeing other judges' scores or earlier rounds. Judges score, they do not review.
- Judges score each named category from 1 to 10, with a one-line reason per score.
- Every judging pass also scores at least one known-good reference in the same pass: a competitor, the prior best, or a gold sample. A judge whose reference scores low is miscalibrated; report it, do not average it in.
- Judges are not told the bar. Whoever runs the job adds up the scores and decides.
- Scores from a program are judges too: run them the same way each round and record their raw output.

## 3. Judge ladder
- Gate with the cheapest judge first (a test run, a script, a small model). Add the expensive judges only after it passes.
- A judge must be able to see what it scores: run the checks, open the page or the picture.
- Keep any limits the person set on which models may read the work.

## 4. Rounds
- One fresh builder per round, in a clean copy of the best version so far, with no earlier notes, scripts or failed attempts. The brief gives the score definition, never the bar.
- Score from a program: the builder picks its own changes and works until the score stops improving. Whoever runs the job reruns the score; that run counts. Model judges run only when it improved. The agreed budget may set two to four builders per round, in parallel and without contact; the best rerun starts the next round.
- Score from model judges: the brief adds the last round's scores and reasons and one change to try, so the score change has one cause.
- A change that does less work, skips a check or narrows coverage is a regression, even if the score rises.

## 5. Stop rules
Stop when one of these holds:
- every gating judge meets the bar in every category;
- the person's budget is spent.

After two consecutive rounds with no gain above the noise floor, hand off to a fresh builder if another round is allowed.
Keep the score definition. As an exception to section 4, pass along only the best version, its score and a short note on what was tried and ruled out.

End with a report: best version, scores, what was tried. Save the passing version before trying any higher bar. Raise the bar only when the person asks. Ask before you replace the original, publish or send anything.

## 6. Phase 2 (optional)
- Once the bar is met, the person may ask to cut size, tokens or time. Every gating judge must still meet the bar after each cut; a cut that drops the score is logged as "no win".

## 7. Evidence
- Log every round: round number, version, and the score per judge and per category, plus the reference scores. A plateau must be visible from the log.
- Keep the current best and a short round log in your project notes, or in one file they link. Do not create a new tracker.
- In the chat, one line per round: the score before and after, and what changed.

## Time metric
Prove each cut with before and after measurements.

### Fix the scenario
- Write down one scenario: input, workload size, computer, version, settings. Mark it warm or cold; never mix the two.
- Record workload counts and outcomes with every run. Runs compare only when both match.

### Baseline and noise floor
- Run the scenario at least 5 times (3 when one run takes over 10 minutes). Take median and p90 per stage.
- Noise floor: the larger of (p90 minus median) of the total and 2% of the median total. A smaller change is noise.
- Without controlled runs (live systems), use only comparable natural runs and say so. Offline replay of saved inputs proves a stage got faster, not the whole run.

### Pick and prove cuts
- Do not cut recovery waits or cold loads to shrink a number, and do not count background work the critical path does not wait for.
- Never book a saving twice or promise the sum of upper bounds; overlapping fixes share the same seconds.
- Per cut, report stage and total median before and after, delta, noise floor, n, and both versions. Keep it only if the delta beats the noise floor, workload and outcomes match, and correctness checks are green; otherwise log "no win".
- Stop when the top stage is below the noise floor, the next target costs more to prove than it saves, or the person's target is met. Claim a sustained win only after 3 comparable clean runs at the new version.
