# GenUI vendoring

Source: npm `paseo-plugin-genui@0.3.3`, Apache-2.0. The npm integrity is `sha512-PC6RjjVfViph+F/Cnn4oVpmRdOl3wG6p43Nt+6uLVTJYn1p0iIs1FgYj2g9WMerYnghTzfGuz/xslodvork8Jg==`. The package identifies upstream Git commit [`cd50b2a6b86583eb48915a17d919fd319f0c30ec`](https://github.com/anh-chu/paseo-plugin-genui/commit/cd50b2a6b86583eb48915a17d919fd319f0c30ec).

All npm payload files are byte-identical except `gallery/data/coverage-summary.json`, a gallery fixture. Its 21 absolute coverage key prefixes were changed to `/example/project`; test counts and coverage values were not changed. The fixture's original SHA-256 was `eb0f06e16b0a4ddb59e18a3c083bbaacddba63ede2acb8c1d9b7d025bd34f46d`.

The npm archive omits `package-lock.json` and `tsconfig.json`. Both are copied verbatim from the exact upstream Git commit so Loadout can run `npm ci --ignore-scripts` and `npm run typecheck`.

`GENUI_IO_ACK` in `scripts/check_io.py` records the reviewed SHA-256s and exact findings for three unchanged runtime files. `server/data-source.ts` imports `open` for a guarded read using `O_RDONLY` and `O_NOFOLLOW` where available. The acknowledgment also covers only the named fallback probes in that file, `server/web/commons.ts`, and `server/web/lookups.ts`. Any byte change in a pinned file fails the check and requires review. The daemon-home check uses the same `server/data-source.ts` digest and acknowledges only its exact line 330, a `PASEO_HOME` read for gallery-root discovery. That line does not connect to a daemon or write state. The rest of the plugin is checked normally.
