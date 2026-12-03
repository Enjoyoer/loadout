---
name: call-coach
description: 'Coach the user live during a phone or video call: a prep page he keeps open, plus one-line prompts as the transcript arrives. Use when he says "coach me on this call" or "live edit" a call page.'
metadata:
  version: "1.3.3"
---

# Call coach

Coach the user while he is on a call. He keeps a prep page open on the tailnet. You read the live transcript and put one coaching line at a time in a red bar at the top of that page.

Everything runs through one script, `scripts/call-coach.mjs`, with Node. Run it with `--help` for every option. Each command takes `--call <name>` (the folder `call-coach/<name>` under `$FLEET_SCRATCH`, else under `.cache` in your home folder) or `--dir <folder>`. Pick one name per call and use it every time. State stays in that folder, never in this skill folder or the project. The folder is owner-only; the script refuses a symlink, a folder another user owns, or one that group or others can write.

| Command | What it does |
|---|---|
| `page <source.md>` | Writes the prep page. The live bar is part of the template, so a rewrite never drops it. Open pages reload within 1 s. |
| `serve` | Serves the page on the host's tailnet address only (`tailscale ip -4`), on a free port, and prints the URL. It refuses to start without a tailnet address. The red live bar is fixed to the top of the screen and always visible without scrolling: the coach's line on the left, a small note box with Send on the right. The user types a silent note to the coach, the page shows "sent", and the server appends `{ts, text}` to `inject.jsonl` in the call folder. It takes plain text only (1,000 characters a note, 256 KB in all), only from that page, and never shows it on the page. |
| `share --https <port> [--path /<name>]` | Also mounts the page under this host's own `tailscale serve` on that HTTPS port (default path `/coach-<call>`) and prints the `https://<host>.ts.net:<port>/<path>/` URL. Notes sent through that URL are accepted, because the server allows the origin of a serve entry that proxies to it. It refuses a port that has Funnel (public) on, or a path that serves something else. A mount at that path that proxies to a dead port on this host (left by an earlier call, or added by hand) is replaced. `stop` removes the mount `share` made. |
| `live -` / `live --clear` | Sets the bar from stdin, or clears it. The page checks it every 0.5 s and turns the bar grey with "OFFLINE" after 4 s without an answer from the server. It prints the line back; check it before you move on. |
| `poll --project <dir>` | Takes the live-share link from `link.txt` in the call folder, moves it into the private state, deletes `link.txt`, records session start metadata (requires `PASEO_AGENT_ID`) to `<dir>/calls/<date>/session.json` and `~/.local/state/call-coach/sessions.jsonl`, starts the transcript poller in the background, and waits up to 60 s for the first lines. |
| `next` | Waits until new transcript lines exist or 20 s pass, then lets them settle: it returns once the text has not grown for 1 s (`--settle`), at most 3 s after the first new words and never past `--wait`. It prints only the new lines as `m:ss text`. Empty output means nothing new. A line that grew prints as `m:ss ... added words`. A note the user sent from the page also ends the wait at once and prints first as `[from the user] text`. |
| `stop --project <dir>` | Stops the poller and the server, removes any `share` mount, saves `<dir>/calls/<date>/transcript.txt`, updates `<dir>/calls/<date>/session.json`, appends the stop row to `~/.local/state/call-coach/sessions.jsonl`, appends one intake row to `~/Library/Application Support/calls-pipeline/inbox/coach-sessions.jsonl` on the intake Mac (local on that Mac, or over existing `ssh` with `BatchMode=yes` and JSON on stdin from other hosts), and removes the share link from state and any leftover `link.txt`. It kills only processes whose command line names this call's folder and says so when a saved process ID now belongs to something else. |

## Context pack

The coach can only help with facts it already holds; it has no time to search during the call. So the owning PM (the agent that holds the project's context) writes `pack.md` in the call folder before the coach starts, and the coach reads only the pack during the call. The pack holds facts, not paths:

- **Goal and limits**, from the user before the worker starts: what a good outcome is, his floor, what he will not agree to.
- **Numbered agenda.** Each item: one line of background, then the current answer, number or status (amounts, dates, who owes what).
- Today's decisions and open questions, a cash or numbers snapshot if money comes up, and the relevant email or chat lines quoted with sender and date.
- Names, roles and IDs (people, trucks, invoices, accounts) the call may mention.

If the pack has no goal, ask for it before you serve the page; never start a live call without one.

## Page source

A small text file, one item per line:

- `# Title` once at the top.
- `## Section` for each numbered part, for example `## 2. Price`. A section whose title starts with "Don't" shows its bullets in red.
- `> "exact words"` is a yellow box with what to say. `**bold**` works in any line.
- `- item` is a bullet. `! text` is a red line, for example `! Then stop talking.`
- `~ text` lines right under a `- item` fold under it: the bullet becomes a headline that opens on a tap, and the `~ ` lines are its bullets. A `~ Say: ...` line shows yellow. Open folds stay open when the page reloads. Everything is still escaped; the page never takes raw HTML.
- Any other line is a paragraph.

Write every agenda point as a one-line `- ` headline with 2 or 3 `~ ` bullets under it. Together the bullets cover:

- why: how we found it, the evidence;
- a sentence the user can say out loud;
- the exact ask;
- where the number comes from;
- what happens if they say no.

Write "unknown" for any fact the pack does not give; never invent one. The owning PM decides the order of the points.

Put the agenda first, with each point's status: `- ▶ 2. Kenworth: ...` for the point being discussed, `- ○ 3. ...` for the rest, `- ✓ 1. Truck 16: done, ...` for done points. A `▶` point renders open; the others stay closed unless the user opens them. Keep the agenda in live order (see step 3), so the user always sees where the call is.

## Steps

1. **Before the call.** Read `pack.md` (see Context pack). Confirm the goal and limits in it with the user. Write the source file with the agenda steps and run `page`, then `serve`, and give him the URL. **Share:** if his device cannot reach that raw port (a phone limited by the tailnet ACL, for example), run `share --https <port>` with a tailnet-only serve port his device can reach, and give him that URL instead. Run one full dry cycle: set a `live` test line, check it shows on the page, then `live --clear`. Ask him to send a test note from the page's note box and check that `next` prints it. Tell him it worked. End your turn there and let his reply start the next one. That proves a turn completes on your current model route before the call depends on it.
2. **Call started.** Ask for the live transcript link (an Otter live-share link). Write the link with your file-write tool to `link.txt` in the call folder, then run `poll --project <project dir>`. Never put the link in any shell command, heredoc or echo: the shell's own command line is visible to other users on the host. Confirm the first line arrived. If `poll` says the link went to a sign-in page, the share was revoked or is private: ask for a new link.
3. **During the call.** Loop: run `next`, read the new lines, decide. The live bar always shows the user's next move. Every line starts with what to say or do next: `Say: "..."`, `Ask: "..."`, `Wait, let him finish.` or `Move to point 3.`. Never write a bare observation such as "He sounds hesitant". Write a new line when the next move changes; when nothing new happens, leave the last next move in place. Never clear the bar during the call (`live --clear` is for the dry run and after `stop`). Format: the move first, with the trigger in bold if it helps, then the exact words in quotes, about 30 words at most. Pass the line on stdin through a quoted heredoc, so `$`, quotes and apostrophes arrive unchanged, and run `next` in the same command, so writing a line costs no extra model step:

   ```bash
   node call-coach.mjs live --call <name> - <<'EOF' && node call-coach.mjs next --call <name>
   <b>Say:</b> "$2,700 total." (he asked for your fixed price)
   EOF
   ```

   **Notes from the page.** A `[from the user]` line is the user talking to you without leaving the call. Treat it like a chat message from him: act on it in the next `live` line or page update, and never read it out or show it back on the page.

   **Follow, don't lead.** Coach only the item being discussed now. Move to the next item only when the transcript or the user shows the current one is done, then mark it ✓ on the page. Never put up a line for an item before the call reaches it, or for one already covered.

   **Unknowns go to the PM, not to a search.** Never search Drive, mail, chats or the web during the call. When a question comes up that the pack does not answer, send it as one line to the owning PM (`paseo send --behavior steer --no-wait <pm-id> "<call>: <question>"`), put up a next move such as `Say: "Let me check that and come back to you." (sent to PM: <question>)`, and keep coaching. When the PM's answer arrives (it interrupts your turn), turn it into a `Say: "..."` line in the live bar, add it as a `~ ` bullet under that point, then go straight back to `next`.

   Say when to stop talking and when to let the deal go. Answer what the other side is doing, not only what they said. Never invent a fact, a price or a concession the user did not give you, and never put his floor or limits in the words he says; if unsure, write the question he should ask. Keep each turn short: no reasoning in the chat, only the line. Put each line in the chat too.

   **Live-edit the page.** Keep the source file current during the call, and run `page` after each point changes:

   - live order: the point being discussed goes FIRST, marked ▶; the next points follow, marked ○, in the planned order; done points go to the bottom, marked ✓. When the topic changes, move the points to match;
   - a new `~ ` bullet under the current point for what was learned or agreed, with facts from the call or the PM's answers only;
   - a new topic becomes a new ▶ point at the top, and the old ▶ point becomes ○ or ✓.

   After `page`, the open page jumps to the top with the ▶ point open. It waits while the user is typing a note, or for 10 s after he last scrolled, so it never moves the page while he reads. Folds he opened himself stay open.
4. **The one loop exception.** The fleet rule against holding a turn open in a sleep or poll loop has one exception: this loop, only between "call started" and "call ended", and only through `next`. Never use a fixed sleep instead.
5. **Who runs it.** Usually the owning PM writes the pack and starts a coaching worker, which runs the call. The worker messages no one during the call except the owning PM, for unknowns as above. The PM answers each question fast (aim under 5 minutes), in one line, by `paseo send --behavior steer` to the worker. If the PM runs the call itself, it starts one lookup worker for the unknowns instead of searching.
   - If the user asks for a separate coaching worker, resolve its route just before the call with `route.mjs --class plan` run as yourself (`PASEO_AGENT_ID` set). Start the worker only if the resolver returns a Pi route, using its exact model and effort. If it returns a non-Pi route, start no worker and run the call yourself. Use low thinking for the live loop below. Never use the native `claude` provider or a `[1m]` model variant.
   - **Fast lane for the live loop.** Each line waits on one model step, so run the call turn at low thinking. On Paseo, end the dry-run turn (step 1) with `paseo agent update "$PASEO_AGENT_ID" --thinking low`; the setting takes effect from the next turn, the one the user's "call started" opens. After `stop`, set it back the same way (for example `--thinking high`). Prep and notes are not on the clock and keep the normal setting. Measured on Claude Opus 5.5 (Nov 2026), 15 live-line steps each: low took 5.9 s median and 10 s at worst, high 7.4 s median and 33 s at worst, with lines of the same quality. With about 60k tokens of project context already in the session, low took 6.3 s median.
6. **Nothing goes to the other party.** Never join, speak on or record the call yourself. The user starts the transcription.
7. **Call ended.** Run `stop --project <project dir>`. Write notes into the project: what was agreed, what the user promised, follow-ups. Offer the follow-up as a numbered decision.

## Poller and browser

- `poll` reads the share page with a headless browser through `playwright-core`, found at run time: `--playwright <dir>` or `CALL_COACH_PLAYWRIGHT` first, then a normal `require` from the current folder, then the npm global root, then the newest copy in the npx cache. It is never bundled here. If none is found it says so and how to install it.
- The browser: `--browser <path or channel>` or `CALL_COACH_BROWSER` first, then Playwright's own build, then installed Chrome, then Edge. The error names each one tried.
- If your fleet rules send browser launches through a wrapper, pass it: `poll --project <dir> --wrap "<wrapper command>"`. The poller holds that wrapper, and whatever lock or slot it takes, for the whole call, until `stop`.
- The poller reads what the share page itself receives: the transcript response when the page loads, then the live word updates the page gets over its WebSocket, about every half second while someone talks. Otter shows words about 2 to 3 s after they are spoken; the poller has them within a few milliseconds of the page. It skips updates it already applied (by message index, as the page does) and holds any that arrive before the transcript, then applies them on top of it. It reloads the page when an update does not fit the words it holds, and after 45 quiet seconds (`--stale`) as a fallback. `poll --status` shows its state. `next` exits with an error if the poller stopped or the link was revoked.
- Test hook: `poll --project <dir> --replay <file>` feeds one saved transcript response, or JSON lines of responses and WebSocket messages, through the source without a browser (and writes session start metadata).
- The transcript source sits behind one small interface (`SOURCES` in the script). Otter is the only source.

## Limits

- No new service and nothing that starts at boot. The server and poller run only for the call; `stop` ends them, and they end on their own after 6 hours.
- The page is reachable on the tailnet only, also through `share`, which refuses Funnel ports.
- Do not keep the live-share link after the call. `stop` removes it from state.
- A call that is already running keeps its old page layout until you run `page` again with the updated script. The server needs no restart for a layout change, but a server started before 1.3.0 has no note endpoint until it is restarted; do not restart a server during a call.
- Notes from the page stay in `inject.jsonl` in the call folder, which is owner-only, and are not copied to the project.
- Session metadata (`<project>/calls/<date>/session.json` and `~/.local/state/call-coach/sessions.jsonl`) records only `{paseo_agent_id, host, started_at, stopped_at, project_dir}` at `poll` and `stop`, never the share link, transcript, or call contents.
- At `stop`, one intake row `{agentId, host, start, end}` (full originating `PASEO_AGENT_ID`, canonical fleet host name, integer UTC epoch seconds) is appended to `~/Library/Application Support/calls-pipeline/inbox/coach-sessions.jsonl` on the intake Mac. Supply the canonical fleet host via `--fleet-host` / `CALL_COACH_HOST` (or an unambiguous match in private fleet `hosts.json`) and the intake Mac via `--intake-host <ssh-alias|local>` / `CALL_COACH_INTAKE_HOST` (or a macOS `source_host` in `hosts.json`); the remote command runs in the intake Mac's login shell, so it finds `node` on the PATH its login profile sets (zsh: `~/.zprofile`, not `~/.zshrc`); optional `--intake-node` / `CALL_COACH_INTAKE_NODE` and `--ssh-identity` / `CALL_COACH_SSH_IDENTITY` tune non-interactive SSH. Non-metadata cleanup and local session metadata complete even if intake delivery fails.
- No tests beyond the fleet rule. Verify with one live dry run: a short Otter recording. Without the model, a line written right after `next` shows on the page 1.5 to 3.5 s after Otter shows the words, the 1 s settle included (target: under 5 s). With the model step (Opus low, about 6 s median at a PM's context size), expect about 7 to 10 s from Otter to the page.
