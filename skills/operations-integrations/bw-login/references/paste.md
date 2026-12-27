# bw-paste: submit limits and recovery

Apply the host restrictions and all hard stops in `../SKILL.md` throughout. Escalate user actions through the main PM in Paseo.

## Submit controls

**Submit button.** bw-paste takes the first submit button of the form (or the only button near the field), leaves out known show/hide controls, and waits up to 5 s if the button is still disabled. **Use `--submit-id <id>` when the form has a show/hide control and more than one other button, or when another button comes before the one that signs in.** It names one visible button of the form, also one that is still disabled, never one that shows or hides the password. A sign-in button with a hidden text like "Show password" is accepted if its visible text is exactly a sign-in word such as "Sign In"; otherwise the site cannot be used.

Known limits; `--submit-id` avoids the first two:

- Another button before the sign-in button ("Forgot password?", "Create account", "Back") is clicked, exit 0 or 5. If a reset page opens, stop and tell your PM.
- After a show/hide control was left out, exactly one other button is there and it is the wrong one ("Help", or "Forgot password?" or "Continue with Google" while "Sign In" sits outside the form or appears later): it is clicked, exit 0 or 5.
- The sign-in button itself has a word like show, reveal or toggle in its text or name ("Sign in to show your bookings"): another button can be clicked, exit 0. `--submit-id` works only if its visible text is exactly a sign-in word.
- A page without a sign-in button, where Enter signs in: with no other button, `--submit` presses Enter itself. With "Show" and one more button it clicks that one, exit 5, nothing sent: paste the password with path a or b there and press Enter.
- The page takes "Sign In" away during the fill and leaves another button: that one can be clicked, exit 5.
- The page signs in by itself during the fill and leaves its button: the password can be sent twice, exit 5. Do not submit again.

## User-approved widget allowances

- Only for a Bitwarden item the user approved, bw-paste's local config (`BW_PASTE_CONFIG` when set, else `bw-paste.json` beside the executable) may hold one entry per item and origin in its `allowances` list (16 at most): `{"item": "<item uuid>", "page_origin": "<exact https origin>", "endpoint": "<exact https URL>", "descope_project": "<project-id>", "descope_flow": "<flow-id>"}`. The allowance never comes from the page or the item.
- With it, a password fill of that item id on exactly that origin lets one POST carrying the password through to exactly that URL, from the page's main frame or its workers, with an `Authorization: Bearer <project-id>` (or `Bearer <project-id>:<token>`) header for that project; a different `x-descope-project-id` header blocks it. bw-paste then prints `allowance used yes|no`.
- The focused field must sit inside a `<descope-wc>` with exactly that project-id and flow-id. Otherwise bw-paste refuses before filling (exit 5, `not inside the sign-in widget`).
- Everything else stays as above: a password in any URL, a request to any other URL or with another method, a request from a frame or a second request is still blocked. Any malformed entry turns off the whole list.
- Add an entry to that config only when the user asks for that item, and never to get past a refusal. Without one, the cross-site POST is refused.

## Exit handling

Exits 5 and 10: try again only where this page says so. Where the program says not to try again or not to submit another way, the one try with `--submit-id` named here is the only exception.

- 1: the second line names the reason of a failed Bitwarden call. "bw-paste must be updated": do not retry, tell your PM. "refused before touching the site" (rotate): the password is unchanged everywhere, tell your PM.
- 5 "has no single submit control", or the page "took its sign-in button away": nothing was submitted. Look at the page, reload, and try once with `--submit-id`.
- Other 5, refusal: wrong target/origin/field, page drift, verification, disabled/unsafe submit, blocked request or still filled after 10 seconds. For exact “refused before writing anything” close extra tabs, reload, retry once. If /json/list still shows shared_worker, reopen automation session with sign-in-only init script delete window.SharedWorker (addInitScript or browser.initScript), guard intact; stop and report if refused again. After-write refusals clear and verify fields; inspect if needed and report. “submitted nothing” only describes helper, not page code. Google: never retry after password submit even on 5; prefer authorized manual sign-in in normal persistent PC profile, no debugger.
- 6 UNSAFE STATE, CREDENTIAL LEAKED: URL exposure. Never print, snapshot or list tab, tabs or history. Helper closes affected tabs; close session if directed. Stop and request immediate rotation through the main PM.
- Other 6: unknown state, no snapshot. If helper couldn't close tab close whole session immediately and report; otherwise reopen if needed.
- 10 "STOPPED: the page made the password readable": the password was emptied. Look at the page.
  - bw-paste itself may have clicked a show button that is only an icon, or in a language it does not know. Then nothing was sent: reload and try once with `--submit-id` and the id of the sign-in button.
  - Otherwise the site cannot be used with bw-paste: do not try again, do not type the password yourself, tell your PM. The page's own script may have sent the password before, or an empty one after, which can count as a failed attempt.
- Other 10, outcome unknown: verified empty, inspect page; site may have password. Never rerun fill or resubmit this login by any means. Report site errors or page-initiated send; signed-in content or code prompt indicates progression. For add/rotate only follow printed signin/commit or recovery steps.
