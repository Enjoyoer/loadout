# Changelog

## 1.1.2

The skills are the same as in 1.1.1. Only the pages around them changed.

- The README is shorter and starts with how to install. It has a picture of which skill to use when, three lines to copy a skill yourself, and a real example of what you get back.
- The walkthrough for your agent and the update prompt are now in `docs/INSTALL.md`. The line you paste points there.
- `wo`, `bw-login` and `browser` moved to `docs/my-setup.md`.

## 1.1.1

Fixes for people who are new here.

- `repo-lessons` works without my private script. `orchestrate` works without my setup.
- Your agent writes down what it installed in `~/.loadout.md`. The update prompt reads that file.
- `browse-reddit` says where to get a key and how to set it. `call-coach` is shorter and works without Paseo.
- `wo`, `bw-login` and `browser` are now under "My setup, for reference". They need things you can't get here.
- The example rules now say to test a new check on past data first.

## 1.1.0

- `browser` moves Chrome client discovery from an inline example to a reusable script.
- `bw-login` adds a reference for checking submit buttons and recovering from failed fills.
- `tco-search` compares options by total cost over the time you plan to keep them, including used options and what you already own.
- `unstuck` now asks whether a simpler design would solve the same problem.

## 1.0.0

First numbered release.

- 12 skills. The table in the README says what each one does and what it needs. Six of them work anywhere.
- One line to paste into your agent, which then shows you the skills one at a time.
- Nothing installs or updates by itself.
- If you added the old Loadout marketplace to Claude Code or Codex, remove it: `claude plugin marketplace remove loadout` or `codex plugin marketplace remove loadout`.
