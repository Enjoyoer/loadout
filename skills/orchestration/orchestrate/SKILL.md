---
name: orchestrate
description: "For any big job run from one chat, and for project managers and their workers: split it, start subagents together, check their work, answer short."
---

# Orchestrate

This chat is for the person. Keep it free for them: subagents do the long work, you plan it, check it and give the answer.

Two extra pages may sit beside this one: `paseo.md` and `references/local.md`, the rules, names and machines of one setup. Read each one that exists before you start; where it differs from this page, it wins. Without them, this page is all you need.

A subagent here is any fresh agent that has not seen this chat: your app's subagent, a worker or a new chat.

If you are a subagent yourself, do only your part and report to the chat that started you. Start subagents of your own only if your brief makes you the manager of a part; otherwise ask the chat that started you.

## Do the job

1. **Decide what to hand off.** A question or a small change: do it yourself, now. Anything long, or with a lot to read, goes to a subagent.
2. **Split it.** Find the parts that do not need each other's result and do not change the same files. Give each its own subagent and start them all together. Parts that build on each other stay with one subagent, in order. Two or three good parts beat ten small ones.
3. **Brief each subagent.** It has not seen this chat. Tell it:
   - the goal, and where the files or facts are
   - the limits: what it must not touch, send, buy or delete
   - what proves it is done: a test that passes, a page that opens, a source for each fact
   - to come back with a short result and that proof, not a diary
4. **Stay available.** Say in one line what is running. Do not repeat the subagents' work or keep asking how far they are. If the person writes, answer them.
5. **Check it yourself.** Open the file, run the test, follow the source. "Done" from a subagent is not proof. Send mistakes back to the same subagent. If a mistake could cost money, lose data or reach other people, have a fresh subagent check it too.
6. **Answer short.** The result first, then what you checked, then anything still open. No list of who did what.

## Asking the person

Only this chat asks the person; subagents bring it their questions. Ask first about a change of goal, sign-in or code, private mail or messages, merge, archive, deploy, install, restart, send, publication or deletion, unless the person, their global rules or `references/local.md` explicitly allow it. Money, anything sent in the person's name and anything that cannot be undone always need a clear yes for that step. Decide the rest and mention it. Group questions, and show your own pick only when the person or their rules allow it.

## How to start a subagent

Use what your app has:

- **Claude (Claude Code, the Code tab, Cowork):** subagents. Start the independent ones in the same message so they run side by side. A subagent can start its own, a few levels deep; here only you start them, unless a part is big enough to split again. With several projects, start one manager per project; each starts its own subagents.
- **Codex:** subagents. It starts them when asked to, and this page is that request: one for each independent part, then wait for all of them.
- **Another agent app, such as Paseo:** its own agent tools, the same way, unless a page beside this one says otherwise.
- **None of these:** do the parts yourself, one after another, and check each before the next.
