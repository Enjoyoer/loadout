# Shared OPC and OPN rules

1. **Worker reporting.** Report your final outcome to the PM that launched you. Resolve that PM on its host at send time with `paseo ls --host ssh://<pm-host> --label role=pm --label project=<project>`; require one active match and never guess. Send with `paseo send --host ssh://<pm-host> --behavior steer <pm-id> "<report>"`. Omit `--host` for the local daemon. Use Paseo from every worker host, including Windows. For a Paseo PM, use the PC bridge `fleet msg` only when the Paseo send fails. Its normal use is for Codex app threads and family apps.
2. **Archive on acceptance.** In the same turn that you accept a worker's final report, archive its finished helpers first, then the worker, except agents marked `keep=1`. Preserve unmerged work and transfer anything that still needs to report before acceptance.
3. **Open page answers.** Follow the `wo` skill, section “Reading his answers,” for the on-item reply rule.
