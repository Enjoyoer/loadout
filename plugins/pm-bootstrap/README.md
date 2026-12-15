# PM bootstrap

Install the orchestrate skill and its private `references/local.md` for each PM provider. On the daemon host, run `npm ci && npm run check && paseo plugin install "$PWD"` in this directory. The server hook is active immediately.

Set `role=pm` (`role=mpm` for a main PM) and `project=<slug>` at creation. On each interactive open (including resume, reload and provider switch), the hook appends one reminder to the system prompt for PMs only. Missing or non-slug project names get a generic PM reminder. An in-session model change keeps the session prompt; reload after changing labels. Providers must support appended system prompts. The hook does not read files or enforce compliance.
