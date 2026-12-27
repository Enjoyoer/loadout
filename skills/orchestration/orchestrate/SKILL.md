---
name: orchestrate
description: "For project managers and workers in Paseo (PM, OPC, OPN), and for any big job run from one chat: split it, start helpers together, check their work, answer short."
---

# Orchestrate

This chat is for the person. Keep it free for them: helpers do the long work, you plan it, check it and give the answer.

If `references/local.md` exists beside this page, read it: the names, machines and permissions of this setup. Without it, this page is all you need.

Running in Paseo (its agent tools are there, or `PASEO_AGENT_ID` is set), or a project manager anywhere (your STATUS.html has a `Reports to:` line)? If `paseo.md` is beside this page, open it first; where they differ, it and the files it links win. A worker in Paseo starts nobody, even when the task asks for a second agent: it asks its project manager for one.

If you are a helper yourself, do only your part and report to the chat that started you. Start helpers of your own only if your brief makes you the manager of a part; otherwise ask the chat that started you.

## Do the job

1. **Decide what to hand off.** A question or a small change: do it yourself, now. Anything long, or with a lot to read, goes to a helper.
2. **Split it.** Find the parts that do not need each other's result and do not change the same files. Give each its own helper and start them all together. Parts that build on each other stay with one helper, in order. Two or three good parts beat ten small ones.
3. **Brief each helper.** It has not seen this chat. Tell it:
   - the goal, and where the files or facts are
   - the limits: what it must not touch, send, buy or delete
   - what proves it is done: a test that passes, a page that opens, a source for each fact
   - to come back with a short result and that proof, not a diary
4. **Stay available.** Say in one line what is running. Do not repeat the helpers' work or keep asking how far they are. If the person writes, answer them.
5. **Check it yourself.** Open the file, run the test, follow the source. "Done" from a helper is not proof. Send mistakes back to the same helper. If a mistake could cost money, lose data or reach other people, have a fresh helper check it too.
6. **Answer short.** The result first, then what you checked, then anything still open. No list of who did what.

## Asking the person

Only the main PM asks the person in Paseo, except direct threads as defined in `paseo.md`. Helpers route questions through their PM. In standalone work only this chat asks. Unless the person, global rules or `references/local.md` explicitly authorize it, ask first about a change of goal, sign-in or code, private mail or messages, merge, archive, deploy, install, restart, send, publication or deletion. Host bans always apply. Money, accounting writes, outward actions and irreversible steps (including unrecoverable deletions) require specific user authorization. Send as the user only on a task request or their scoped written project exception. Decide the rest and mention it. Group questions and show recommendations only when permitted.

## How to start a helper

Use what your app has:

- **Claude (Claude Code, the Code tab, Cowork):** subagents. Start the independent ones in the same message so they run side by side. A helper can start its own, a few levels deep; here only you start them, unless a part is big enough to split again. With several projects, start one manager per project; each starts its own helpers.
- **Codex:** subagents. It starts them when asked to, and this page is that request: one for each independent part, then wait for all of them.
- **Paseo:** project managers and workers, as `paseo.md` says, if it is beside this page; without it, use Paseo's own agent tools the same way.
- **None of these:** do the parts yourself, one after another, and check each before the next.
