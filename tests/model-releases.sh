#!/bin/bash
set -euo pipefail
script=skills/orchestration/personal-skills/scripts/auto-update/update.sh
eval "$(awk '/^json\(\)|^say\(\)/{print} /^flush\(\)/,/^}/{print} /^model_probe\(\)/,/^cpa_ids\(\)/{if (!/^cpa_ids/) print}' "$script")"
ST=$(mktemp -d "${TMPDIR:-/tmp}/models.XXXXXXXX"); trap 'rm -rf "$ST"' EXIT
export HOME=$ST CODEX_HOME=$ST
SW=$ST/auto-update/switch.json LOG=$ST/log PIR=$ST UPDATE_LOADOUT=$PWD MODE=run ONLY=' models '
mkdir "$HOME/.paseo"
printf '{"source_host":"src","hosts":[{"name":"src","checkout":"%s"},{"name":"peer"}]}' "$PWD" > "$ST/hosts.json"
echo '{"providers":{"codex":{"models":[{"id":"gpt-6.3-astra","label":"Astra","thinkingOptions":[{"id":"medium"}]}]}}}' > "$ST/paseo-providers.json"
echo '{"models":[{"slug":"gpt-6.3-astra"}]}' > "$ST/models_cache.json"
bridge_http() {
  if [[ $1 == models ]]; then printf '{"data":[{"id":"%s"%s}]}' "${model:-existing}" "${extra:-}"; return; fi
  [[ $1 == responses && ${!#} == *\"$model\"* ]] || return 1
  echo "probe $model" >> "$ST/events"
  [[ ${fail:-0} != "$(grep -c "probe $model" "$ST/events")" ]] || return 1
  echo 'data: {"type":"response.completed","response":{"output":[{"content":[{"text":"OK"}]}]}}'
}
python3() {
  [[ $1 == "$PWD/skills/orchestration/personal-skills/scripts/sync.py" && $2 == --only && $3 == providers && $4 == --host ]] || return 1
  echo "sync $5" >> "$ST/events"
  [[ $5 == src ]] || return 1
  PYTHONPATH=${1%/*}/pi command python3 -B - "$ST" <<'PY'
import json, sys
from catalog import derive
from pathlib import Path
home = Path(sys.argv[1])
pi = derive(json.loads((home/'paseo-providers.json').read_text())['providers'], {'root': str(home), 'runtime': {}})
assert pi['runtime']['models'][0]['thinkingLevelMap']['persistent'] == 'persistent'
(home/'runtime.json').write_text(json.dumps(pi['runtime']))
(home/'.paseo/config.json').write_text(json.dumps({'agents': {'providers': {'pi': pi['provider']}}}))
PY
}
cpa_http() { return 1; }
HOST=fixture
log() { :; }
paseo() {
  if [[ $1 == ls ]]; then
    [[ $* != *role=pm* || $* != *project=config* ]] || echo config-id
    return 0
  fi
  [[ $* == 'send --behavior steer --no-wait config-id '* ]] || return 1
  echo "config ${!#}" >> "$ST/alerts"
}
fleet-send() {
  [[ $* == 'pm:paceline -' ]] || return 1
  IFS= read -r message || return 1
  echo "paceline $message" >> "$ST/alerts"
}
model_releases
[[ ! -e $ST/alerts ]] && grep -q '"existing"' "$ST/model-seen.json" || exit 1
cpa_http() { echo '{"data":[{"id":"recovered"}]}'; }
model_releases
[[ ! -e $ST/alerts ]] && grep -q '"recovered"' "$ST/model-seen.json" || exit 1
cpa_http() { bridge_http models; }
model=gpt-6.4-astra; model_releases; flush
diff -u <(printf '%s\n' "probe $model" 'sync src' "probe $model" 'sync peer') "$ST/events"
grep -Eq '^config .*Astra gpt-6\.3-astra -> gpt-6\.4-astra .*Z; provider drift: peer$' "$ST/alerts"
grep -Eq '^paceline .*gpt-6\.4-astra.*24h.*25%.*gpt-6\.3-astra' "$ST/alerts"
grep -qxF gpt-6.3-astra "$ST/previous.Astra"
node --input-type=module <<'JS'
import { LADDERS } from './skills/orchestration/orchestrate/scripts/route-ladders.mjs';
import { selectRow } from './skills/orchestration/orchestrate/scripts/route-table.mjs';
const {inputs, row} = selectRow({class:'code'});
if (inputs.unscored !== 'gpt-6.4-astra' || row.output.model !== 'fleet/gpt-6.4-astra' || LADDERS[row.id][0].model !== row.output.model) process.exit(1);
JS
# The same published picker and route vectors must yield identical all-class results.
for target in darwin-1 linux-1 win32-1 win32-2; do
  mkdir -p "$ST/$target/.paseo"
  cp "$ST/.paseo/config.json" "$ST/$target/.paseo/"
  HOME="$ST/$target" USERPROFILE="$ST/$target" node --import "data:text/javascript,Object.defineProperty(process,'platform',{value:'${target%-*}'})" \
    skills/orchestration/orchestrate/scripts/route.mjs --inputs tests/route_vectors.json > "$ST/result"
  [[ -e $ST/reference ]] || cp "$ST/result" "$ST/reference"
  cmp "$ST/reference" "$ST/result"
done
say() { echo "$2 $1" >> "$ST/alerts"; }
cp "$ST/model-seen.json" "$ST/before"
model_releases
rm "$ST/models_cache.json"
model_releases
cmp "$ST/before" "$ST/model-seen.json"
[[ $(wc -l < "$ST/alerts") -eq 2 && $(wc -l < "$ST/events") -eq 4 ]]
cp "$ST/paseo-providers.json" "$ST/good"
fail=1 model=gpt-6.5-astra; model_releases
grep -qxF "model $model" "$ST/failed"
cmp "$ST/good" "$ST/paseo-providers.json"
fail=2 model=gpt-6.6-astra; model_releases
grep -qxF "model $model" "$ST/failed"
cmp "$ST/good" "$ST/paseo-providers.json"
grep -q 'health failed; restored gpt-6.4-astra' "$ST/alerts"
grep -q gpt-6.4-astra "$ST/runtime.json"
cp "$ST/events" "$ST/no-more"
fail=0
for model in gpt-7-other gpt-7-astra-preview claude-opus-20270201; do
  model_releases; grep -q "Model $model .*alert only" "$ST/alerts"
done
extra=',"pricing":{"input":5}' model=gpt-7-astra; model_releases
grep -q 'Model gpt-7-astra .*alert only' "$ST/alerts"
cmp "$ST/no-more" "$ST/events"
cpa_http() { printf '{"data":[{"id":"%0129d"},{"id":"bad☃"}]}' 0; }
extra= model=another; model_releases
grep -q '2 invalid IDs dropped' "$ST/alerts"
! grep -Eq '000000|bad' "$ST/model-seen.json" "$ST/alerts" || exit 1
