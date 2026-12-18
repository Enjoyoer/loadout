#!/bin/bash
set -euo pipefail
script=skills/orchestration/personal-skills/scripts/auto-update/update.sh
eval "$(awk '/^json\(\)|^say\(\)/{print} /^flush\(\)/,/^}/{print} /^model_probe\(\)/,/^cpa_ids\(\)/{if (!/^cpa_ids/) print}' "$script")"
ST=$(mktemp -d "${TMPDIR:-/tmp}/models.XXXXXXXX"); trap 'if [[ $? != 0 && -f $LOG ]]; then tail -25 "$LOG" >&2; fi; rm -rf "$ST"' EXIT
export HOME=$ST CODEX_HOME=$ST
SW=$ST/auto-update/switch.json LOG=$ST/log PIR=$ST UPDATE_LOADOUT=$PWD MODE=run ONLY=' models '
mkdir "$HOME/.paseo"
printf '{"source_host":"src","hosts":[{"name":"src","checkout":"%s"},{"name":"peer"}]}' "$PWD" > "$ST/hosts.json"
echo '{"providers":{"codex":{"models":[{"id":"gpt-6.3-astra","label":"Astra","thinkingOptions":[{"id":"medium"}]}]}}}' > "$ST/paseo-providers.json"
echo '{"models":[{"slug":"gpt-6.3-astra"}]}' > "$ST/models_cache.json"
echo '{"models":[{"id":"gpt-6.3-astra","name":"Astra","api":"openai-responses"}]}' > "$ST/runtime.json"
bridge_http() {
  if [[ $1 == models ]]; then printf '{"data":[{"id":"%s"%s}]}' "${model:-existing}" "${extra:-}"; return; fi
  [[ $1 == responses && ${!#} == *\"max_output_tokens\":16* && ${!#} == *\"$model\"* ]] || return 1
  echo "probe $model" >> "$ST/events"
  [[ ${fail:-0} != "$(grep -c "probe $model" "$ST/events")" ]] || return 1
  echo 'data: {"type":"response.completed","response":{"output":[{"content":[{"text":"OK"}]}]}}'
}
python3() {
  [[ $1 == "$PWD/skills/orchestration/personal-skills/scripts/sync.py" && $2 == --only && $3 == providers && $4 == --host ]] || return 1
  echo "sync $5" >> "$ST/events"
  [[ $5 == src ]] || return 1
  PYTHONPATH=${1%/*} command python3 -B - "$ST" <<'PY'
import json, sys
from paseo_providers import payload
from pathlib import Path
home = Path(sys.argv[1])
doc = json.loads((home/'paseo-providers.json').read_text())
doc['pi'] = {'root': str(home), 'runtime': {'baseUrl':'http://localhost', 'credential':{}, 'paseoMcp':{'url':'http://localhost'}}}
result = payload(doc,'src','fixture',False)
assert result['providers']['codex']['models'][0]['id']=='gpt-6.3-astra'
pi = result['pi']
from configure import build
pi['runtime']['catalogModelIds']=[r['id'] for r in pi['provider']['models'] if r.get('isSelectable') is not False]
assert pi['runtime']['models'][0]['thinkingLevelMap']['persistent'] == 'persistent'
for file,data in build(pi['runtime'],home).items():
    (home/file).parent.mkdir(exist_ok=True)
    (home/file).write_text(json.dumps(data))
(home/'.paseo/config.json').write_text(json.dumps({'agents': {'providers': {'pi': pi['provider']}}}))
PY
}
cpa_http() { return 1; }
HOST=fixture UPDATE_MODEL_SOURCE=1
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
model=gpt-6.4-astra
UPDATE_MODEL_SOURCE=0 model_releases
[[ ! -e $ST/events ]] && ! grep -q "$model" "$ST/model-seen.json" || exit 1
model_releases; flush
diff -u <(printf '%s\n' "probe $model" 'sync src' "probe $model" 'sync peer') "$ST/events"
grep -Eq '^config .*Astra gpt-6\.3-astra -> gpt-6\.4-astra .*Z; native .*owner action required; provider drift: peer$' "$ST/alerts"
grep -Eq '^paceline .*gpt-6\.4-astra.*24h.*25%.*gpt-6\.3-astra' "$ST/alerts"
grep -qxF gpt-6.3-astra "$ST/previous.Astra"
cp "${script%/auto-update/*}/pi/launch.mjs" "$ST/"
bundle=$ST/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle
mkdir -p "$bundle"; touch "$bundle/cli.js"
resume() { PASEO_AGENT_ID=fixture-agent node "$ST/launch.mjs" --model fleet/gpt-6.3-astra "$@"; }
resume --session saved
grep -q '"isSelectable": false' "$ST/agents/fixture-agent/models.json"
if resume 2>"$ST/refusal"; then exit 1; fi
grep -q 'does not serve exact model id' "$ST/refusal"
node --input-type=module <<'JS'
import { ladderRule } from './skills/orchestration/orchestrate/scripts/agent-routing.mjs';
import { LADDERS } from './skills/orchestration/orchestrate/scripts/route-ladders.mjs';
import { selectRow, rowOutput } from './skills/orchestration/orchestrate/scripts/route-table.mjs';
const old = ladderRule({kind:'code',source:'task-default',rungId:'CODE-ORD-1',model:'fleet/gpt-6.3-astra',effort:'medium',fastMode:false});
if (old.model !== 'fleet/gpt-6.3-astra' || rowOutput('CODE-PERSISTENT').model !== 'gpt-6.3-astra') process.exit(1);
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
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(r.tableHash, r.resultsHash)' "$ST/reference"
say() { echo "$2 $1" >> "$ST/alerts"; }
cp "$ST/model-seen.json" "$ST/before"
model_releases
rm "$ST/models_cache.json"
model_releases
cmp "$ST/before" "$ST/model-seen.json"
[[ $(wc -l < "$ST/alerts") -eq 2 && $(wc -l < "$ST/events") -eq 4 ]]
cp "$ST/paseo-providers.json" "$ST/good"
fleet=$ST label=Astra
echo gpt-6.4-astra > "$ST/previous.Astra.new"
model_swap gpt-6.4-astra gpt-6.5-astra; model_sync src
UPDATE_MODEL_SOURCE=0 model_releases
[[ -f $ST/previous.Astra.new ]] && grep -q gpt-6.5-astra "$ST/runtime.json" || exit 1
model_releases
cmp "$ST/good" "$ST/paseo-providers.json"
[[ ! -e $ST/previous.Astra.new && $(wc -l < "$ST/alerts") -eq 3 ]] && grep -q 'config Astra interrupted switch' "$ST/alerts" || exit 1
resume --session saved
fail=1 model=gpt-6.5-astra; model_releases
[[ -e $ST/retry.$model && ! -e $ST/failed ]]
fail=2; model_releases
grep -qxF "model $model" "$ST/failed"
cmp "$ST/good" "$ST/paseo-providers.json"
fail=2 model=gpt-6.6-astra; model_releases
cmp "$ST/good" "$ST/paseo-providers.json"
fail=4; model_releases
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
