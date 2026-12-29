---
name: trial
description: "Trial, replay or assess an idea before adoption."
---

# Trial

Test an idea against the person's own past work before adopting it. Do everything up to a verdict; never adopt the change yourself.

Read `references/local.md` first if it exists. A subagent here is any fresh agent that has not seen this chat: your app's subagent, a worker or a new chat.

Start open: assume the idea might help until a replay or a measurement shows otherwise. A prior judgment ("we already do this", "probably no better") is not a verdict.

## 1. Split the idea into rules
- Break the idea into separate rules that can each be tested on its own.
- For each rule, write down:
  - the symptom it should fix;
  - the harm it could cause, for example a review cap that cuts off a real finding.

## 2. Find cases (last 14 days, at most 20)
- Ask which past work you may read: files, notes, earlier chats. Open mail, messages or other people's things only after a clear yes.
- Collect both kinds:
  - **Help cases:** the symptom happened.
  - **Harm cases:** the rule would have stopped something that turned out to be useful.
- If a rule has no help cases, do not drop it yet. Get a second opinion on where it could help (a fresh subagent, on a stronger model if you have one), then look for that or measure it directly (step 4).
- Lists are often cut off. If one ends at a round number, page through until you have the whole 14 days. Name anything you could not read as a gap.
- Keep the evidence in one folder that lasts until the verdict.

## 3. Judge each case
- For every case, write: does the rule apply, and would the outcome have been better, worse or the same?
- Back every judgment with evidence: where it is, plus a short quote.
- If there's no evidence, write "unknown", not "same".

## 4. Replay or measure (at most 3 replays or measurements in total)
- Pick the most informative cases and rerun each from its original state, in a separate copy with no remote.
- Use the same model and prompt each time: once with the current way and once with the proposed one.
- Count only what you saw happen in those runs. A reasoned prediction is not a result.
- With no past case to replay, measure instead: run the idea once on a fresh task where it should matter, next to the current way.
- Give each replay to a fresh subagent. Check that it works in the copy, not in the real folder, before it starts.
- During a replay:
  - never push, publish, merge, send messages, or touch live services or real accounts;
  - stop if the replay would need any of those.

## Budget
- One subagent finds and judges the cases, and one checks the result, one after the other. They start no subagents of their own.
- Stop once the verdict is clear, even if you haven't used every case or replay.

## Verdict
- Write to the folder, for each rule: verdict, help cases, harm cases, unknown, replay result.
- Each verdict is one of Adopt, Adopt modified (say what changed), Drop or Untested (say which replay or measurement would settle it).
- Every verdict needs a replay or a measurement. Without one, the verdict is Untested, never Drop.
- Before any Drop, get that second opinion on the results and the evidence. Drop only if it sees no case worth testing further; otherwise test what it names, within that budget; past it, the verdict is Untested (name the test). Put the opinion in the report.
- A help case only shows that the symptom happened. Adopt and Adopt modified need a replay or a measurement that shows the improvement; help cases alone give Untested. Report gaps next to the verdicts.
- Report in at most 5 lines, verdicts first. Include harms and unknowns plainly; never hide a rule that did harm.
- End with how many cases and replays you used.
- The person decides what to adopt.

## Asking
Ask only when you are blocked. Put all the context in the question: what blocks you, the options, and your recommendation.
