#!/bin/bash
set -euo pipefail
script=skills/orchestration/personal-skills/scripts/auto-update/update.sh
eval "$(awk '/^json\(\)/{print} /^model_releases\(\)/,/^JS$/{print; if ($0=="JS") print "}"}' "$script")"
ST=$(mktemp -d "${TMPDIR:-/tmp}/models.XXXXXXXX"); trap 'rm -rf "$ST"' EXIT
SW=$ST/auto-update/switch.json LOG=$ST/log CODEX_HOME=$ST UPDATE_LOADOUT=/repo MODE=run ONLY=' models '
echo '{"source_host":"src","hosts":[{"name":"src","checkout":"/repo"}]}' > "$ST/hosts.json"
echo '{"providers":{"codex":{"models":[{"id":"gpt-6.3-astra","label":"Astra"}]}}}' > "$ST/paseo-providers.json"
echo '{"models":[{"slug":"gpt-6.3-astra"}]}' > "$ST/models_cache.json"
bridge_models() { printf '{"data":[{"id":"%s"}]}' "${model:-existing}"; }
cpa_http() { return 1; }
say() { echo "$2 $1" >> "$ST/alerts"; }
model_releases
[[ ! -e $ST/alerts ]] && grep -q '"existing"' "$ST/model-seen.json" || exit 1
cpa_http() { echo '{"data":[{"id":"recovered"}]}'; }
model_releases
[[ ! -e $ST/alerts ]] && grep -q '"recovered"' "$ST/model-seen.json" || exit 1
cpa_http() { bridge_models; }
model=gpt-6.4-astra; model_releases
grep -Eq '^config Model gpt-6\.4-astra via bridge, cpa first seen .*Z gpt-astra after Astra$' "$ST/alerts"
cp "$ST/model-seen.json" "$ST/before"
model_releases
rm "$ST/models_cache.json"
model_releases
cmp "$ST/before" "$ST/model-seen.json"
[[ $(wc -l < "$ST/alerts") -eq 1 ]]
cpa_http() { printf '{"data":[{"id":"%0129d"},{"id":"bad☃"}]}' 0; }
model=another; model_releases
grep -q '2 invalid IDs dropped' "$ST/alerts"
! grep -Eq '000000|bad' "$ST/model-seen.json" "$ST/alerts" || exit 1
