#!/bin/bash
# Fleet auto-update, macOS and Linux (owner rule 2026-12-14): every stack tool on this host goes to its latest stable
# release automatically. Per tool: compare installed with latest, keep the replaced version as the one backup, upgrade,
# health-check, roll back once on failure, then send the owning PM one line per failure or rollback. Silent on success.
#   update.sh cleanup-plan    list legacy removals and rollback records to seed; cleanup applies them
#   update.sh plan            tool, installed, latest; only refreshes metadata
#   update.sh run [tool...]   what the scheduler runs; with tools, only those (claude codex pi agy mcporter bw uv brew node genui cpa
#                             paseo tailscale rustdesk models homebrew apt snap)
# Stop: touch <state>/STOP, or make the fleet's auto-update/switch.json say anything but "apply": "allowed".
# Optional env: UPDATE_PM_HOST (ssh://<alias> of the PM's daemon), UPDATE_PM_PROJECT (default config), UPDATE_BREW
# (formulae, default "bun python@3.14"), UPDATE_LOADOUT (a Loadout checkout: opens GenUI re-vendor PRs), UPDATE_CPA_PATCH
# (CLIProxyAPI fork patch; without it CPA is skipped), UPDATE_CPA_MODEL (smoke model, default claude-opus-5-5).
set -uo pipefail
umask 077
export PATH="$HOME/.local/bin:$HOME/.local/node-stable/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 DISABLE_AUTOUPDATER=1
MODE=${1:-plan}; shift; ONLY=" $* "
ST=${XDG_STATE_HOME:-$HOME/.local/state}/loadout/update; B=$ST/backup; S=$ST/stage; mkdir -p "$B" "$S"
LOG=$ST/update.log; OS=$(uname -s); HOST=$(hostname -s)
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }
say() { printf '%s\n' "[auto-update $HOST] $1" >> "$ST/outbox.${2:-${UPDATE_PM_PROJECT:-config}}"; log "say: $1"; }
once() { grep -qxF "$1" "$ST/said" 2>/dev/null || { echo "$1" >> "$ST/said"; say "$2" "${3:-}"; }; }
skip() {
  log "$1 ($2)"
  printf '%s (%s)\n' "${1%% *}" "${3:-$2}" >> "$K/skips.${skip_source:-run}"
}
save_skips() {
  mkdir -p "$ST/skips.d" && touch "$K/skips.$1" && mv -f "$K/skips.$1" "$ST/skips.d/$1"
}
summarize_skips() {
  local last=$ST/skip-summary line
  [[ -d $ST/skips.d ]] && ! recent "$last" 86400 || return 0
  LC_ALL=C sort -u "$ST/skips.d/"* > "$K/sorted" || return 1
  [[ -s $K/sorted ]] || return 0
  if [[ -f $last ]] && cmp -s "$K/sorted" "$last"; then return 0; fi
  line=$(awk '{s=s sep $0; sep="; "} END {print NR " packages not updated: " s}' "$K/sorted") || return 1
  say "$line" && mv -f "$K/sorted" "$last"
}
flush() {  # one message per PM; what could not be delivered waits for the next run
  if [[ ${1:-} != startup ]]; then summarize_skips; fi
  local f p id h=(); [[ -n ${UPDATE_PM_HOST:-} ]] && h=(--host "$UPDATE_PM_HOST")
  for f in "$ST"/outbox.*; do
    [[ -s $f ]] || continue; p=${f##*.}
    id=$(for r in pm mpm; do paseo ls ${h[@]+"${h[@]}"} --label role=$r --label "project=$p" -q 2>/dev/null; done)
    [[ -n $id && $id != *$'\n'* ]] || { log "notify: no single $p PM"; continue; }
    paseo send ${h[@]+"${h[@]}"} --behavior steer --no-wait "$id" "$(cat "$f")" >/dev/null 2>&1 && rm -f "$f"
  done
}
newer() { [[ $1 != "$2" && $(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1) == "$1" ]]; }
window() { local d t; d=$(TZ=America/New_York date +%u); t=$(TZ=America/New_York date +%H%M); (( d <= 5 && 10#$t >= 800 && 10#$t < 930 )); }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String(eval(process.argv[1])))})' "$1"; }
relink() { ln -sfn "$1" "$2.new" && if [[ $OS == Darwin ]]; then mv -fh "$2.new" "$2"; else mv -Tf "$2.new" "$2"; fi; }
# Adoption is limited to the newest older install on the first verified switch.
idle_path() {
  local files commands
  files=$(timeout 30 lsof -Fn 2>/dev/null) && commands=$(ps axww -o command=) || return 1
  [[ -n $files && -n $commands ]] || return 1
  files+=$'\n'
  [[ $files != *"n$1/"* && $files != *"n$1"$'\n'* && $commands != *"$1"* ]]
}
install_layout() {
  local root other cellar
  old=$1; active=$2
  pattern='^[0-9]+\.[0-9]+\.[0-9]+$'
  case $f in
    claude) prefix=$CLV/ ;;
    codex) prefix=$CXS/ ;;
    pi) prefix=$PIR/app- ;;
    mcporter) prefix=$MP/v ;;
    cursor) prefix=$CAV/; pattern='^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[a-f0-9]+$' ;;
    paseo) root=$(ptop "$PSR"); other=$(ptop "$(proot "$2" "$1")")
      [[ $root == */paseo-* && $other == "${root%/*}/paseo-"* ]] || return 1
      prefix=${root%/*}/paseo-; old=${root##*/paseo-}; active=${other##*/paseo-}
      pattern='^([0-9]+\.[0-9]+\.[0-9]+|[0-9]{3,})$' ;;
    brew|tailscale) [[ $OS == Darwin ]] || return 1
      cellar=$(brew --prefix) || return 1
      if [[ $f == brew ]]; then prefix=$cellar/Cellar/$F/; else prefix=$cellar/Cellar/tailscale/; fi
      pattern='^[0-9][0-9a-zA-Z._+-]*$' ;;
    *) return 1 ;;
  esac
  [[ $old =~ $pattern && $active =~ $pattern ]] || return 1
}
older_installs() {
  local path v
  for path in "$prefix"*; do
    v=${path#"$prefix"}
    [[ $v =~ $pattern && ! -L $path ]] && newer "$old" "$v" || continue
    case $f in
      claude) [[ -f $path && -x $path ]] || continue ;;
      pi) [[ -f $path/$PIP/package.json ]] || continue ;;
      codex) [[ -f $path/$CXJ ]] || continue ;;
      cursor) [[ -f $path/cursor-agent ]] || continue ;;
      mcporter) [[ -f $path/node_modules/.bin/mcporter ]] || continue ;;
      paseo) [[ -f $path/release/node_modules/@getpaseo/cli/bin/paseo || -f $path/node_modules/@getpaseo/cli/bin/paseo ]] || continue ;;
      brew|tailscale) [[ -f $path/INSTALL_RECEIPT.json ]] || continue ;;
    esac
    printf '%s\n' "$v"
  done | sort -Vr
}
seed_previous() {
  local v sig
  [[ ! -L $record ]] || return 1
  [[ ! -e $record ]] || return 0
  v=$(older_installs | sed -n '1p') || return 1
  [[ -n $v ]] || return 0
  sig=$(identity "$prefix$v") || return 1
  case $MODE in cleanup*) printf 'seed %s from %s\n' "$record" "$prefix$v" ;; esac
  [[ $MODE != cleanup-plan ]] || return 0
  (set -C; printf '%s %s\n' "$v" "$sig" > "$record")
}
finish_install() {
  local prefix old active pattern record=${saved:-$B}/$t.previous v path sig
  case $f in claude|codex|pi|mcporter|cursor|paseo|brew) ;; tailscale) [[ $OS == Darwin ]] || return 0 ;; *) return 0 ;; esac
  install_layout "$1" "$2" || return 1
  [[ $old != "$active" && -e $prefix$old && -e $prefix$active && ! -L $prefix$old && ! -L $prefix$active && ! -L $record ]] || return 1
  seed_previous || return 1
  # Keep busy entries on the retry list for the next successful switch.
  local next id; id=$(identity "$prefix$old") || return 1
  next=$(mktemp "$record.XXXXXXXX") || return 1
  printf '%s %s\n' "$old" "$id" > "$next"
  if [[ -f $record ]]; then
    while read -r v sig; do
      [[ $v =~ $pattern && $v != "$old" && $v != "$active" ]] || continue
      path=$prefix$v
      [[ -e $path && ! -L $path && $(identity "$path") == "$sig" && ! $path -ef $prefix$active && ! $path -ef $prefix$old ]] || continue
      if idle_path "$path" && [[ $(identity "$path") == "$sig" ]] && retire_install "$path"; then continue; fi
      printf '%s %s\n' "$v" "$sig" >> "$next"
    done < "$record"
  fi
  mv -f "$next" "$record"
}
identity() { if [[ $OS == Darwin ]]; then stat -f '%d:%i' "$1"; else stat -c '%d:%i' "$1"; fi; }
retire_install() {
  case $f in
    brew|tailscale)
      HOMEBREW_DEVELOPER=1 timeout 120 brew ruby -e '
        require "find"
        keg = Keg.new(Pathname(ARGV.fetch(0)))
        abort if keg.linked? || keg.optlinked? || !(keg/"INSTALL_RECEIPT.json").file?
        %w[opt bin sbin lib include share Frameworks var/homebrew/linked var/homebrew/pinned].each do |dir|
          root = HOMEBREW_PREFIX/dir
          next unless root.directory?
          Find.find(root.to_s, ignore_error: false) do |p|
            link = Pathname(p)
            abort if link.symlink? && link.exist? && link.realpath.ascend.include?(Pathname(keg.to_path))
          end
        end
        keg.uninstall(raise_failures: true)' -- "$1" ;;
    cursor) [[ ! $CA -ef $1/cursor-agent && ! $HOME/.local/bin/agent -ef $1/cursor-agent ]] && rm -rf "$1" ;;
    paseo)
      local link sub; link=$(readlink "$PS") || return 1
      [[ $link != "$1/"* ]] || return 1
      sub=${PSR#"$(ptop "$PSR")"}
      [[ $sub == '' || $sub == /release ]] || return 1
      [[ ! -L $1$sub && -f $1$sub/node_modules/@getpaseo/cli/bin/paseo ]] || return 1
      rm -rf "$1$sub" || return 1
      if [[ -n $sub ]]; then rmdir "$1" 2>/dev/null || true; fi ;;
    claude) [[ ! $CL -ef $1 ]] && rm -f "$1" ;;
    codex) [[ ! $CX -ef $1/$CXJ ]] && rm -rf "$1" ;;
    pi) local app=app
      if [[ -e $PIR/pi-app || -L $PIR/pi-app ]]; then app=$(cat "$PIR/pi-app") || return 1; fi
      [[ ! $PIR/$app -ef $1 ]] && rm -rf "$1" ;;
    mcporter) local v; v=$(cat "$MP/current") && [[ ! $MP/v$v -ef $1 ]] && rm -rf "$1" ;;
    *) return 1 ;;
  esac
}
retire_candidate() {
  [[ -n $candidate && -n $candidate_id && -e $candidate && ! -L $candidate ]] || return 0
  [[ $(identity "$candidate") == "$candidate_id" ]] && idle_path "$candidate" &&
    [[ $(identity "$candidate") == "$candidate_id" ]] && retire_install "$candidate"
}
# The previous rollback stays intact until the candidate has passed health.
prepare() {
  if [[ -n $saved ]]; then mkdir "$B"; fi
  if [[ -n $work ]]; then mkdir "$S"; fi
  "${f}_stage" "$1" "$2"
  case $f in
    agy) cp -p "$AG" "$B/agy" ;;
    node) mkdir "$B/node"; cp -p "$NP/bin/node" "$B/node/node"; cp -pR "$NM/npm" "$B/node/npm" ;;
    cpa) mkdir "$B/cpa"; cp -p "$CPA" "$B/cpa/cliproxyapi"; cp -p "${CPAC%/*}"/cliproxyapi-catalog/*.json "$B/cpa/"; cpa_ids > "$B/cpa/ids" ;;
    rustdesk) if [[ $OS == Darwin ]]; then ditto "$RDA" "$B/RustDesk.app"; fi ;;
    tailscale) if [[ $OS == Darwin ]]; then mkdir "$B/tailscale"; cp -p /usr/local/bin/tailscale /usr/local/bin/tailscaled "$B/tailscale/"; fi ;;
  esac
}
discard_stage() {
  if [[ -n $work ]]; then rm -rf "$work"; fi
  if [[ -n $saved ]]; then rm -rf "$B"; fi
}
commit_stage() {
  if [[ -n $saved ]]; then
    [[ ! -L $saved && ! -L $B && -d $B ]] || return 1
    local file name
    for file in "$B"/*; do
      name=${file##*/}
      [[ ! -L $saved/$name ]] || return 1
      if [[ -d $saved/$name ]]; then
        case $name in files|bw|uv|node|cpa|tailscale|RustDesk.app) rm -rf "${saved:?}/$name" ;; *) return 1 ;; esac
      fi
      mv -f "$file" "$saved/$name"
    done
    rmdir "$B"
    if [[ $OS == Linux && ( $f == tailscale || $f == rustdesk ) ]]; then
      for file in "$saved"/*.deb; do
        [[ -f $file && ! -L $file && ${file##*/} != "$name" ]] || continue
        case $f in
          tailscale) if [[ ${file##*/} =~ ^tailscale_[0-9]+\.[0-9]+\.[0-9]+_(amd64|arm64)\.deb$ && ${file##*/} != tailscale_"${1}"_* ]]; then rm "$file"; fi ;;
          rustdesk) if [[ ${file##*/} =~ ^rustdesk-[0-9]+\.[0-9]+\.[0-9]+-(x86_64|aarch64)\.deb$ && ${file##*/} != "$(rd_file "$1")" ]]; then rm "$file"; fi ;;
        esac
      done
    fi
  fi
  if [[ -n $work ]]; then rm -rf "$work"; fi
  finish_install "$1" "$2"
}
gh_latest() { version_get "https://api.github.com/repos/$1/releases/latest" | json 'j.tag_name.replace(/^v/,"")'; }
recent() {
  local m
  [[ -e $1 ]] || return 1
  if [[ $OS == Darwin ]]; then m=$(stat -f %m "$1") || return 1
  else m=$(stat -c %Y "$1") || return 1; fi
  (( $(date +%s) - m < $2 ))
}
# Read one snapshot even when a plan overlaps a run. Never reuse on network errors.
version_get() (
  local key cache tmp status validator
  key=$(printf %s "$1" | sha -) || return 1
  cache=$ST/version.$key
  tmp=$(mktemp -d "$ST/request.XXXXXXXX") || return 1
  trap 'rm -rf "$tmp"' EXIT
  request() { curl -fsS -m 30 -D "$tmp/head" -o "$tmp/body" -w '%{http_code}' "$@"; }
  if recent "$cache" 21600 && exec 3<"$cache" && IFS= read -r validator <&3 && [[ -n $validator ]]; then
    status=$(request -H "$validator" "$1") || status=error
    if [[ $status == 304 ]] && cat <&3 > "$tmp/saved" && [[ -s $tmp/saved ]]; then
      cat "$tmp/saved"; return
    fi
    if [[ $status != 200 || ! -s $tmp/body ]]; then
      rm -f "$cache" "$tmp/body"
      status=$(request "$1") || return 1
    fi
  else
    status=$(request "$1") || return 1
  fi
  case $status in
    200)
      [[ -s $tmp/body ]] || return 1
      awk '{sub(/\r$/, "")} /^HTTP\// {tag=date=""}
           tolower($1)=="etag:" {tag=$2}
           tolower($1)=="last-modified:" {sub(/^[^:]+: */, ""); date=$0}
           END {if(tag) print "If-None-Match: " tag; else if(date) print "If-Modified-Since: " date}' "$tmp/head" > "$tmp/cache" || return 1
      if [[ -s $tmp/cache ]]; then
        cat "$tmp/body" >> "$tmp/cache" && mv -f "$tmp/cache" "$cache" || return 1
      else rm -f "$cache"; fi
      cat "$tmp/body" ;;
    *) return 1 ;;
  esac
)
gh_get() {  # gh_get REPO TAG ASSET OUT: download a release asset and check GitHub's sha256 digest
  local d; d=$(curl -fsS -m 30 "https://api.github.com/repos/$1/releases/tags/$2" | json "j.assets.find(a=>a.name==='$3').digest")
  curl -fsSL -m 900 -o "$4" "https://github.com/$1/releases/download/$2/$3"; [[ $d == "sha256:$(sha "$4")" ]]
}
step() {
  local status
  log "step $*"
  ( set -e; "$@" ) >> "$LOG" 2> "$K/stderr"; status=$?
  cat "$K/stderr" >> "$LOG"
  if [[ $status != 0 && -s $K/stderr ]]; then log "$1 stderr: $(tail -1 "$K/stderr")"; fi
  return "$status"
}
# macOS kills a copied binary whose signature does not validate (OS_REASON_CODESIGNING), so every binary or app copied
# into place is signed before it runs: ad hoc, unless it carries a valid vendor (Developer ID) signature, which is kept
# (keychain and privacy grants follow it).
sign() {
  [[ $OS == Darwin ]] || return 0; local d=(); [[ $1 == *.app || $1 == *.app.new ]] && d=(--deep)
  local details
  if details=$(codesign -dv "$1" 2>&1) && grep -q '^TeamIdentifier=[A-Z0-9]' <<< "$details" &&
     codesign --verify --strict ${d[@]+"${d[@]}"} "$1"; then return 0; fi
  local id; id=$(basename "${1%.new}"); id=${id%.app}
  if [[ -w $1 ]]; then codesign --force ${d[@]+"${d[@]}"} -i "$id" -s - "$1"; else sudo -n codesign --force ${d[@]+"${d[@]}"} -i "$id" -s - "$1"; fi
  codesign --verify --strict ${d[@]+"${d[@]}"} "$1"
}
brewup() { [[ -e $S/brew-updated ]] || { brew update -q && touch "$S/brew-updated"; }; }

rollout() { node "$(dirname "${BASH_SOURCE[0]}")/rollout.mjs" "$@"; }
turns() { rollout gate "$(readlink "$PS")" "$ST"; }

# update FN LABEL SERVICE: FN_cur prints the installed version (nothing: not on this host), FN_new the latest stable,
# FN_stage prepares it without touching the live install, FN_apply backs up and switches, FN_ok checks health and
# FN_back restores the backup. SERVICE=1 restarts a shared service, never weekdays 08:00-09:30 ET.
update() {
  local f=$1 t=${2:-$1} cur new rc
  [[ $ONLY == "  " || $ONLY == *" $f "* || $ONLY == *" $t "* ]] || return 0
  cur=$("${f}_cur" 2>/dev/null); [[ -n $cur ]] || return 0
  if [[ $f == node ]]; then NODE_VERSION=$cur; fi
  if [[ $ONLY == *' rollback-only '* ]]; then new=rollback-only
  elif [[ -n ${sweeping:-} ]]; then new=$target; else new=$("${f}_new" 2>/dev/null); fi
  if [[ $f == brew || $f == cask ]]; then
    [[ $F != rbw && -n $new && $new != "$cur" ]] || return 0
    if ! newer "${new%%,*}" "${cur%%,*}"; then
      [[ $f == brew && $F != node ]] && brew_series_changed "$new" || return 0
      if [[ $MODE == run ]]; then log "$t installed $cur no longer published; moving to current $new"; fi
    fi
  fi
  local shared= decision= budget=300 prior=
  if [[ $MODE == plan ]]; then
    case $f in paseo|pi|codex|claude) decision=" ($(rollout plan "$f" "$cur" "$new" || echo 'cannot read rollout state'))" ;; esac
    printf '%-14s %-14s %s%s\n' "$t" "$cur" "${new:-?}" "$decision"; return 0
  fi
  log "$t installed=$cur latest=${new:-?}"
  case $f in
    paseo|pi|codex|claude)
      decision=ungated
      if [[ -e $HOME/.local/state/loadout/rollout/order.json ]]; then
        decision=$(rollout decide "$f" "$cur" "$new" 2>>"$LOG") || { skip "$t" 'cannot read rollout state'; return; }
      fi
      case $decision in
        ungated) [[ $new != rollback-only ]] || return 0 ;;
        overdue) once "wait $t $new" "$t $new awaiting rollout receipt for 24h; held"; return ;;
        back\ *)
          prior=${decision#back }
          switch_update
          return ;;
        current) return ;;
        apply\ *) shared=1; budget=${decision#apply } ;;
        *) skip "$t" "rollout: $decision"; return ;;
      esac
      if [[ $shared && $cur == "$new" ]]; then
        step turns; local status=$?
        if [[ $status == 0 ]]; then step rollout pass "$f" "$new" "$cur"
        else step rollout fail "$f" "$new"; say "$t $new failed rollout gates"; fi
        return
      fi ;;
  esac
  if [[ -z $new ]] || [[ $new == "$cur" ]] || { [[ $f != brew && -z ${sweeping:-} ]] && ! newer "$new" "$cur"; }; then return 0; fi
  if [[ $f == brew && $F != node ]]; then
    local reason
    reason=$(brew_dependency_hold 2>>"$LOG") || { skip "$t $new" 'cannot check runtime dependencies'; return 0; }
    if [[ -n $reason ]]; then skip "$t $new" "$reason" 'requires dependency change'; return 0; fi
  fi
  if [[ $f == paseo ]] && ! paseo_ready "$cur"; then return 0; fi
  if grep -qxF "$t $new" "$ST/failed" 2>/dev/null; then return 0; fi
  if [[ ${3:-0} == 1 ]] && window; then skip "$t $new" "restart window"; return 0; fi
  local retry
  retry=$ST/stage-failed.$(printf '%s %s' "$t" "$new" | sha -) || return 1
  if recent "$retry" 21600; then skip "$t $new" 'staging failed'; return 0; fi
  if [[ $f == brew && $F == node ]]; then
    # Keep the link journal and health check in the same process as the switch.
    step brew_node_apply "$cur" "$new"; rc=$?
    local result; result=$(tail -1 "$LOG" | cut -c1-200)
    case $rc in
      0) step finish_install "$cur" "$new"; if [[ $? != 0 ]]; then say "$t updated but retention failed"; fi; log "$t $cur -> $new ok" ;;
      10|11) echo "$t $new" >> "$ST/failed"; say "$t $new: $result" ;;
      *) if [[ $(brew_cur) == "$cur" ]]; then
           touch "$retry"; skip "$t $new" "staging: $result" 'staging failed'
         else
           echo "$t $new" >> "$ST/failed"; say "$t $new switch or backup incomplete: $result"
         fi ;;
    esac
    return 0
  fi
  if [[ $f == brew ]]; then
    local -x HOMEBREW_FORBIDDEN_FORMULAE="${HOMEBREW_FORBIDDEN_FORMULAE:-} rbw"
    local protected
    protected=$(brew_protected 2>>"$LOG") || { skip "$t $new" 'cannot determine pinned Node dependencies'; return 0; }
    if [[ -n $protected ]]; then
      if [[ " $protected " == *" $F "* ]]; then skip "$t $new" 'protected by the Node pin'; return 0; fi
      local -x HOMEBREW_FORBIDDEN_FORMULAE="${HOMEBREW_FORBIDDEN_FORMULAE:-} $protected"
      local -x HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1 HOMEBREW_NO_AUTOREMOVE=1
    fi
  fi
  local saved='' work='' B=$B S=$S
  case $f in
    apt|cask) saved=$B/$t; mkdir -p "$saved" || return 1; B=$saved.pending ;;
    agy|bw|uv|node|cpa|rustdesk|tailscale) saved=$B; B=$B/$f.pending ;;
  esac
  case $f in node|cpa|rustdesk) work=$S/$f.work; S=$work ;; esac
  if [[ -n $saved && ( -e $B || -L $B ) || -n $work && ( -e $work || -L $work ) ]]; then
    once "pending $t $new" "$t: unresolved staging or rollback; inspect $B and $S"; return 0
  fi
  local prefix old active pattern candidate='' candidate_id=''
  if install_layout "$cur" "$new" && [[ $old != "$active" && ! -e $prefix$active && ! -L $prefix$active ]]; then candidate=$prefix$active; fi
  step prepare "$cur" "$new"; rc=$?
  if [[ $rc == 75 && ( $f == brew || -n ${sweeping:-} ) ]]; then skip "$t $new" 'deferred for dependency updates'; discard_stage; return 0; fi
  if [[ $rc != 0 ]]; then touch "$retry"; skip "$t $new" 'staging failed'; discard_stage; return 0; fi
  if [[ ${3:-0} == 1 ]] && window; then skip "$t $new" "restart window"; discard_stage; return 0; fi  # a long build
  if [[ -n ${sweeping:-} ]]; then
    if ! sweep_ready || ! package_idle || [[ $("${f}_cur") != "$cur" ]]; then skip "$t $new" 'no longer idle or ready'; discard_stage; return 0; fi
    printf '%s\n' "$cur" > "$ST/$t.prior" || { discard_stage; return 1; }
  fi
  if [[ $f == brew && -z ${sweeping:-} && ( $ONLY == ' brew ' || $ONLY == " brew.$F " ) ]]; then
    local kind=brew
    package_idle || { skip "$t $new" 'busy or unknown'; return 0; }
  fi
  if [[ $f == node ]]; then NODE_VERSION=$new; fi
  if [[ $f == paseo ]]; then
    if ! step paseo_probes "$PSR"; then skip paseo 'Pi baseline failed'; return 0; fi
    paseo_ready "$cur" || return 0
  fi
  switch_update
}
switch_update() {
  if [[ $f == paseo ]]; then
    # Separate process group, nohup and no session FDs. Keep the lock if the updater dies.
    trap - EXIT
    set -m
    (
      set +m; trap '' HUP INT TERM
      sh -c 'echo "$PPID"' > "$K/pid" || exit 1
      trap 'echo $$ > "$K/pid"' EXIT
      apply_update
    ) </dev/null >> "$LOG" 2>&1 &
    local pid=$!; set +m; wait "$pid"
    trap 'rm -rf "$K"' EXIT
  else apply_update; fi
}
apply_update() {
  if [[ ! $prior ]]; then step "${f}_apply" "$cur" "$new"
  elif [[ $f == paseo ]]; then step paseo_apply "$cur" "$prior"
  else step "${f}_back" "$prior" "$cur"; fi
  rc=$?
  if [[ $f == paseo && $rc == 75 ]]; then
    skip paseo 'stop unconfirmed'
    step paseo_start "$PSR" || say 'Paseo: cannot confirm old daemon restart, needs a person'
    return 0
  fi
  if [[ $prior ]]; then
    if [[ $rc == 0 ]]; then step "${f}_ok" "$prior"; rc=$?; fi
    if [[ $rc == 0 ]]; then step rollout restored "$f" "$cur"; log "$t $cur withdrawn; restored $prior"
    else
      if [[ $f == paseo ]]; then step paseo_start "$PSR"; fi
      say "$t $cur rollback to $prior FAILED"
    fi
    return
  fi
  if [[ -n $candidate && -e $candidate && ! -L $candidate ]]; then candidate_id=$(identity "$candidate") || candidate_id=; fi
  if [[ $rc == 0 ]]; then step "${f}_ok" "$new"; rc=$?; fi
  if [[ $rc == 0 && $shared ]]; then step turns; rc=$?; fi
  if [[ $rc == 0 ]]; then
    step commit_stage "$cur" "$new"; rc=$?
    if [[ $rc != 0 ]]; then
      if [[ -n ${sweeping:-} ]]; then sweep_failed=1; fi
      say "$t updated but retention failed"
    fi
    if [[ $shared && $rc == 0 ]]; then
      step rollout pass "$f" "$new" "$cur"; rc=$?
    else rc=0; fi
    if [[ $rc == 0 ]]; then
      log "$t $cur -> $new ok"; [[ $f == tailscale ]] && ts_running alert; return 0
    fi
  fi
  if [[ -n ${sweeping:-} ]]; then sweep_failed=1; fi
  echo "$t $new" >> "$ST/failed"; local why; why=$(tail -1 "$LOG" | cut -c1-160)
  step "${f}_back" "$cur" "$new"; rc=$?
  if [[ $rc == 0 ]]; then step "${f}_ok" "$cur"; rc=$?
  elif [[ $f == tailscale && $OS == Darwin ]] && ! ts_running; then
    step ts_restart  # restore failed before the health check; preserve the failure status
  fi
  if [[ $f == node ]]; then NODE_VERSION=; [[ $rc == 0 ]] && NODE_VERSION=$cur; fi
  if [[ $rc == 0 ]]; then
    discard_stage
    step retire_candidate; if [[ $? != 0 ]]; then say "$t: failed install retained: $candidate"; fi
    say "$t $new failed ($why); rolled back to $cur"
  else say "$t $new failed ($why) and the rollback to $cur FAILED; backup in $B, needs a person"; fi
  if [[ $f == paseo && $rc != 0 ]]; then step paseo_start "$PSR"; fi
  if [[ $shared ]]; then step rollout fail "$f" "$new"; if [[ $? != 0 ]]; then say "$t $new failure broadcast incomplete"; fi; fi
  if [[ $f == tailscale ]]; then ts_running alert; fi
}

# Claude Code: one native binary per version in ~/.local/share/claude/versions; ~/.local/bin/claude links to one.
CL=$HOME/.local/bin/claude; CLV=$HOME/.local/share/claude/versions; CLU=https://downloads.claude.ai/claude-code-releases
claude_cur() { [[ -L $CL ]] && "$CL" --version | awk '{print $1}'; }
claude_new() { version_get "$CLU/latest"; }
claude_stage() {
  [[ -x $CLV/$2 ]] && return 0
  local p; case "$OS-$(uname -m)" in Darwin-arm64) p=darwin-arm64 ;; Darwin-x86_64) p=darwin-x64 ;; Linux-aarch64) p=linux-arm64 ;; *) p=linux-x64 ;; esac
  local sum; sum=$(curl -fsS -m 30 "$CLU/$2/manifest.json" | json "j.version==='$2' && j.platforms['$p'].checksum")
  curl -fsS -m 900 -o "$S/claude" "$CLU/$2/$p/claude"; [[ $(sha "$S/claude") == "$sum" ]] || return 1
  chmod 755 "$S/claude"; sign "$S/claude"; mv "$S/claude" "$CLV/$2"
}
claude_apply() { relink "$CLV/$2" "$CL"; }
claude_ok() { [[ $("$CL" --version) == "$1 (Claude Code)" ]]; }
claude_back() { relink "$CLV/$1" "$CL"; }

# Codex CLI: npm installs per version in <store>/codex-cli/<v>; the codex on PATH is (a link chain to) a link into one.
CXJ=node_modules/@openai/codex/bin/codex.js; CX=$(command -v codex 2>/dev/null)
while [[ -L $CX && $(readlink "$CX") != */codex-cli/*/$CXJ ]]; do t=$(readlink "$CX"); [[ $t == /* ]] || t=$(dirname "$CX")/$t; CX=$t; done
CXS=$(readlink "$CX" 2>/dev/null); CXS=${CXS%/codex-cli/*}/codex-cli
codex_cur() { [[ -L $CX ]] && "$CX" --version | awk '{print $2}'; }
codex_new() { npm view @openai/codex version; }
codex_stage() {
  [[ -x $CXS/$2/$CXJ ]] && return 0
  rm -rf "$CXS/.stage"; npm install --no-audit --no-fund --save-exact --prefix "$CXS/.stage" "@openai/codex@$2"; mv "$CXS/.stage" "$CXS/$2"
}
codex_apply() { relink "$CXS/$2/$CXJ" "$CX"; }
codex_ok() { [[ $("$CX" --version) == "codex-cli $1" ]] || return 1; "$CX" exec --help >/dev/null; }
codex_back() { relink "$CXS/$1/$CXJ" "$CX"; }

# Pi: the Loadout Pi root holds one app-<v> folder per version; the one-line file pi-app selects one (else app/).
PIR=$(ls -d "$HOME"/.local/share/loadout-pi-[0-9]* 2>/dev/null | sort -V | tail -1); PIP=node_modules/@earendil-works/pi-coding-agent
rpc() {  # Pi answers get_state with this host's agent folder; read to the end, since a pipe closed early fails Pi itself
  local out; out=$(printf '{"id":"1","type":"get_state"}\n' | (cd "$S" && env -u PASEO_AGENT_ID PI_CODING_AGENT_DIR="$PIR/agent" timeout 120 "$@" --mode rpc))
  [[ $out == *'"command":"get_state","success":true'* ]]
}
pi_cur() { [[ -n $PIR ]] && node -p 'require(process.argv[1]).version' "$PIR/$(cat "$PIR/pi-app" 2>/dev/null || echo app)/$PIP/package.json"; }
pi_new() { npm view @earendil-works/pi-coding-agent version; }
pi_stage() {  # install beside, then a smoke of the new Pi with this host's agent folder before the pointer moves
  local a=$PIR/app-$2
  if [[ ! -d $a ]]; then
    rm -rf "$a.stage"; mkdir -p "$a.stage"
    printf '{"name":"loadout-pi-app","version":"%s","private":true,"dependencies":{"@earendil-works/pi-coding-agent":"%s"}}\n' "$2" "$2" > "$a.stage/package.json"
    (cd "$a.stage" && npm install --ignore-scripts --no-audit --no-fund); mv "$a.stage" "$a"
  fi
  rpc node "$a/$PIP/dist/bundle/cli.js" --no-session
}
pi_apply() { echo "app-$2" > "$PIR/pi-app.new"; mv -f "$PIR/pi-app.new" "$PIR/pi-app"; }
pi_ok() { [[ $(pi_cur) == "$1" ]] || return 1; rpc node "$PIR/launch.mjs"; }
pi_back() { if [[ -d $PIR/app-$1 ]]; then echo "app-$1" > "$PIR/pi-app.new"; mv -f "$PIR/pi-app.new" "$PIR/pi-app"; else rm -f "$PIR/pi-app"; fi; }

# Antigravity CLI: one binary that updates itself; the copy kept beside the state is the backup.
AG=$(command -v agy 2>/dev/null)
agy_cur() { [[ -n $AG ]] && "$AG" --version | head -1 | awk '{print $1}'; }
agy_new() { version_get https://antigravity-cli-auto-updater-974169037036.us-central1.run.app | sed -n 's/.*Stable Version: \([0-9][0-9.]*[0-9]\).*/\1/p'; }
agy_stage() { :; }
agy_apply() { timeout 900 "$AG" update < /dev/null; }
agy_ok() { [[ $(agy_cur) == "$1" ]]; }
agy_back() { cp -p "$B/agy" "$AG.new"; sign "$AG.new"; mv -f "$AG.new" "$AG"; }

# Private npm prefix: no global shims. Readers resolve current once per invocation.
MP=$HOME/.local/share/loadout/mcporter
mcporter_cur() { [[ -f $MP/current ]] && cat "$MP/current"; }
mcporter_new() { npm view mcporter version; }
mcporter_stage() {
  rm -rf "$MP/stage"
  npm install --prefix "$MP/stage" --ignore-scripts --no-audit --no-fund "mcporter@$2"
  [[ $("$MP/stage/node_modules/.bin/mcporter" --version) == "$2" ]] || return 1
  [[ ! -e $MP/v$2 && ! -L $MP/v$2 ]] || return 1; mv "$MP/stage" "$MP/v$2"
}
mp_point() { printf '%s\n' "$1" > "$MP/current.new"; mv -f "$MP/current.new" "$MP/current"; }
mcporter_apply() { mp_point "$2"; }
mcporter_ok() { [[ $(mcporter_cur) == "$1" ]] || return 1; [[ $("$MP/v$1/node_modules/.bin/mcporter" --version) == "$1" ]] || return 1; }
mcporter_back() { mp_point "$1"; }

# Read package metadata, never vault state. Only manage the global npm install.
bw_cur() { [[ $OS == Darwin && -f $BWPKG/package.json ]] && json 'j.version' < "$BWPKG/package.json"; }
bw_new() { npm view @bitwarden/cli version; }
bw_stage() { cp -pR "$BWPKG" "$B/bw"; }
bw_apply() { npm install -g --ignore-scripts --no-audit --no-fund "@bitwarden/cli@$2"; }
bw_ok() { [[ $(bw_cur) == "$1" ]] || return 1; [[ $(bw --version) == "$1" ]] || return 1; }
bw_back() { rm -rf "$BWPKG"; cp -pR "$B/bw" "$BWPKG"; relink ../lib/node_modules/@bitwarden/cli/build/bw.js "$(npm prefix -g)/bin/bw"; }

# Only pipx-managed uv on Linux. Keep the whole environment, including uvx and pipx metadata.
UVENV=$HOME/.local/share/pipx/venvs/uv
uv_cur() { [[ $OS == Linux && -x $UVENV/bin/uv ]] && "$UVENV/bin/uv" --version | awk '{print $2}'; }
uv_new() { version_get https://pypi.org/pypi/uv/json | json 'j.info.version'; }
uv_stage() { cp -pR "$UVENV" "$B/uv"; }
uv_apply() { pipx install --force "uv==$2"; }
uv_ok() { [[ $(uv_cur) == "$1" ]] || return 1; [[ $(uv --version | awk '{print $2}') == "$1" ]] || return 1; uvx --version >/dev/null; }
uv_back() { rm -rf "$UVENV"; cp -pR "$B/uv" "$UVENV"; }

# Homebrew formulae (UPDATE_BREW): the previous keg stays in the Cellar as the backup.
brew_cur() {
  [[ $F =~ ^[a-z0-9][a-z0-9@+_.-]*$ ]] || return 1
  local p k
  p=$(brew --prefix) && [[ -L $p/opt/$F ]] && k=$(cd -P "$p/opt/$F" && pwd -P) || return 1
  [[ ${k%/*} == "$p/Cellar/$F" && -f $k/INSTALL_RECEIPT.json ]] && echo "${k##*/}"
}
brew_new() {
  if [[ $F != node ]]; then
    version_get "https://formulae.brew.sh/api/formula/$F.json" | json 'j.versions.stable+(j.revision?"_"+j.revision:"")'; return
  fi
  # The public version is a freshness check, not the authority for the bottle.
  version_get "https://formulae.brew.sh/api/formula/$F.json" |
    HOMEBREW_DEVELOPER=1 brew ruby -e 'j=JSON.parse(STDIN.read); puts j.fetch("versions").fetch("stable") + (j.fetch("revision").zero? ? "" : "_#{j["revision"]}")'
}
brew_node_apply() {
  HOMEBREW_DEVELOPER=1 brew ruby -- "$(dirname "${BASH_SOURCE[0]}")/brew.rb" "$1" "$2" "$B/brew.node"
}
# Split links can still use another installed Node keg. Protect the union of
# their receipt dependencies, not the graph of the latest available Node.
brew_protected() {
  local p; p=$(brew --prefix) || return 1
  [[ -L $p/var/homebrew/pinned/node ]] || return 0
  HOMEBREW_DEVELOPER=1 brew ruby -e '
    kegs = (HOMEBREW_CELLAR/"node").children.select(&:directory?)
    abort "missing pinned Node keg" unless kegs.include?((HOMEBREW_PINNED_KEGS/"node").realpath)
    deps = kegs.flat_map { |k| JSON.parse((k/"INSTALL_RECEIPT.json").read).fetch("runtime_dependencies") }
    puts (["node"] + deps.map { |d| File.basename(d.fetch("full_name")) }).uniq.join(" ")'
}
# A version scheme bump is Homebrew's explicit override of numeric ordering.
brew_series_changed() {
  HOMEBREW_DEVELOPER=1 brew ruby -e '
    f = Formula[ARGV.first]
    exit(f.pkg_version.to_s == ARGV.last && f.version_scheme > Tab.for_formula(f).version_scheme)' -- "$F" "$1"
}
# A bottle built against a reverted dependency can need a dylib absent from the newer keg.
brew_dependency_hold() {
  HOMEBREW_DEVELOPER=1 brew ruby -e '
    Formula[ARGV.first].deps.each do |dep|
      next if dep.build? || dep.test? || dep.optional?
      formula = dep.to_formula
      next unless formula.opt_prefix.symlink?
      installed = PkgVersion.parse(formula.opt_prefix.realpath.basename.to_s)
      next unless installed > formula.pkg_version && formula.outdated?
      puts "needs #{formula.name} #{formula.pkg_version}, installed #{installed} is newer"
      break
    end' -- "$F"
}
brew_stage() {
  brewup
  if [[ -n ${sweeping:-} || $ONLY == ' brew ' || $ONLY == " brew.$F " ]]; then
    local plan; plan=$(brew upgrade --dry-run --formula "$F" 2>&1)
    # Never let a dependency bypass its own hold, backup or health check.
    [[ $plan != *'Would install '* && $(awk '/ -> / {for (i=2; i<NF; i++) if ($i=="->") print $1, $(i+1)}' <<< "$plan") == "$F $2" ]] || return 75
  fi
}
brew_apply() { brew upgrade --formula "$F"; }
# Also the Python the Pi runtime runs its fleet credential with (runtime.json "python"); relink once before failing.
pi_cred() { local r=$HOME/.local/share/loadout-pi-1.0.0 p; [[ -f $r/runtime.json ]] || return 0
  p=$(json 'j.python' < "$r/runtime.json"); [[ -x $p ]] && "$p" "$r/credential.py" "$r/runtime.json" >/dev/null 2>&1; }
brew_ok() {
  local versions linked link root
  root=$(brew --prefix) || return 1
  link=$root/var/homebrew/linked/$F
  versions=$(brew list --formula --versions "$F") || return 1
  linked=$(brew_cur) || { echo "$F: missing active keg or receipt" >&2; return 1; }
  if [[ " $versions " != *" $1 "* || $linked != "$1" || ( -L $link && ! $link -ef $root/opt/$F ) ]]; then
    echo "$F: expected keg $1, active $linked, installed $versions" >&2; return 1
  fi
  brew linkage --test "$F" >&2 || return 1
  if [[ $F == python@3.14 ]]; then "$(brew --prefix "$F")/bin/python3.14" -c 'import ssl, sqlite3'; fi
  pi_cred || { if [[ -n $protected ]]; then brew link "$F"; else brew link --overwrite "$F"; fi >/dev/null; pi_cred; }
}
brew_back() {
  # A forbidden dependency can stop upgrade before a new keg exists.
  local active; active=$(brew_cur) || return 1
  [[ $active != "$1" ]] || return 0
  [[ $active == "$2" ]] || return 1
  HOMEBREW_DEVELOPER=1 brew ruby -e '
    old, current = ARGV.map { |path| Keg.new(Pathname(path)) }
    abort unless current.optlinked? && old.directory?
    linked = current.linked?
    current.unlink
    linked ? old.link : old.optlink' -- "$(brew --prefix)/Cellar/$F/$1" "$(brew --prefix)/Cellar/$F/$2"
}

# Cursor CLI (vm): its installer puts each version in ~/.local/share/cursor-agent/versions and links cursor-agent and
# agent to it; the previous version stays there as the backup.
CA=$HOME/.local/bin/cursor-agent; CAV=$HOME/.local/share/cursor-agent/versions
cursor_cur() { [[ -L $CA ]] && basename "$(dirname "$(readlink "$CA")")"; }
cursor_new() { version_get https://cursor.com/install | sed -n 's|^FINAL_DIR=.*/versions/\([^"]*\)"$|\1|p'; }
cursor_stage() { curl -fsS -m 30 -o "$S/cursor-install" https://cursor.com/install && grep -q "versions/$2\"" "$S/cursor-install"; }
cursor_apply() { bash "$S/cursor-install"; }
cursor_ok() { [[ $(cursor_cur) == "$1" ]] || return 1; "$CA" --version >/dev/null; }
cursor_back() { relink "$CAV/$1/cursor-agent" "$CA"; relink "$CAV/$1/cursor-agent" "$HOME/.local/bin/agent"; }

# Node (latest LTS): the bin/node and npm of the prefix the node on PATH runs from are swapped in place. Running
# services keep the old binary until their next restart, so health also loads each native package of the Paseo install
# (as its own loader picks the build) and starts Pi through the launcher.
NODE=$(command -v node 2>/dev/null); while [[ -L $NODE ]]; do t=$(readlink "$NODE"); [[ $t == /* ]] || t=$(dirname "$NODE")/$t; NODE=$t; done
NP=${NODE%/bin/node}; NM=$NP/lib/node_modules
nplat() { node -p '({darwin:"darwin",linux:"linux"})[process.platform]+"-"+process.arch'; }
node_cur() {
  local dir
  [[ -n $NODE ]] && dir=$(cd -P "${NODE%/*}" && pwd -P) && [[ $dir != */Cellar/* ]] && "$NODE" --version | tr -d v
}
node_new() { version_get https://nodejs.org/dist/index.json | json 'j.find(r=>r.lts&&!r.version.includes("-")).version.slice(1)'; }
node_stage() {
  local f; f=node-v$2-$(nplat); [[ -d $S/$f ]] && return 0
  curl -fsS -m 900 -o "$S/$f.tar.xz" "https://nodejs.org/dist/v$2/$f.tar.xz"
  [[ $(curl -fsS -m 30 "https://nodejs.org/dist/v$2/SHASUMS256.txt" | awk -v f="$f.tar.xz" '$2==f{print $1}') == "$(sha "$S/$f.tar.xz")" ]] || return 1
  tar -xJf "$S/$f.tar.xz" -C "$S"; rm -f "$S/$f.tar.xz"
}
node_put() {  # node_put NODE NPMDIR: each swapped into the prefix by rename
  [[ ! -e $NM/npm.old && ! -L $NM/npm.old ]] || return 1
  cp -p "$1" "$NP/bin/node.new"; sign "$NP/bin/node.new"; mv -f "$NP/bin/node.new" "$NP/bin/node"
  rm -rf "$NM/npm.new"; cp -pR "$2" "$NM/npm.new"
  mv "$NM/npm" "$NM/npm.old"
  if ! mv "$NM/npm.new" "$NM/npm"; then mv "$NM/npm.old" "$NM/npm"; return 1; fi
  rm -rf "$NM/npm.old"
}
node_apply() {
  local n; n=$S/node-v$2-$(nplat)
  node_put "$n/bin/node" "$n/lib/node_modules/npm"
}
node_ok() {
  [[ $("$NP/bin/node" --version) == "v$1" ]] || return 1; "$NP/bin/npm" --version >/dev/null
  local p; p=$(command -v paseo || true); while [[ -L $p ]]; do t=$(readlink "$p"); [[ $t == /* ]] || t=$(dirname "$p")/$t; p=$t; done
  if [[ $p == */node_modules/* ]]; then
    find "${p%%/node_modules/*}" -name '*.node' | sed -E 's#(.*/node_modules/(@[^/]+/)?[^/]+)/.*#\1#' | sort -u |
      while read -r d; do "$NP/bin/node" -e 'require(process.argv[1])' "$d"; done
  fi
  if [[ -n $PIR ]]; then rpc "$NP/bin/node" "$PIR/launch.mjs"; fi
}
node_back() { node_put "$B/node/node" "$B/node/npm"; }

# CLIProxyAPI fork (UPDATE_CPA_PATCH): each upstream release is built from its tag plus the fork patch, swapped in
# for the binary the service runs, restarted, and the local catalog rows the old version served are put back.
CPA=$HOME/.local/bin/cliproxyapi; CPAP=${UPDATE_CPA_PATCH:-}; CPAC=$(brew --prefix 2>/dev/null)/etc/cliproxyapi.conf
cpa_ver() { { "$CPA" --help 2>&1 || true; } | sed -n "s/^CLIProxyAPI Version: \([0-9.]*\)\(+*[^,]*\),.*/${1:-\\1}/p" | sed -n '1p'; }
cpa_cur() { [[ -f $CPAP && -x $CPA ]] && cpa_ver; }
cpa_new() { gh_latest router-for-me/CLIProxyAPI; }
cpa_stage() {
  local d=$S/cpa-$2 suf; suf=$(cpa_ver '\2'); suf=${suf:-+fleet}; [[ -x $d/cliproxyapi ]] && return 0
  rm -rf "$d"; git clone -q --depth 1 --branch "v$2" https://github.com/router-for-me/CLIProxyAPI "$d"; git -C "$d" apply "$CPAP"
  local q=(); if command -v heavy >/dev/null; then q=(heavy --on local --why local-artifact); fi  # a host job queue, local: it goes live
  (cd "$d" && CGO_ENABLED=0 ${q[@]+"${q[@]}"} go build -trimpath -o cliproxyapi \
    -ldflags "-s -w -X main.Version=$2$suf -X main.Commit=$(git rev-parse --short=12 HEAD)+fleet -X main.BuildDate=$(date -u +%FT%TZ)" ./cmd/server)
}
cpa_restart() { launchctl kickstart -k "gui/$(id -u)/sh.brew.cliproxyapi"; sleep 20; }
cpa_http() {  # cpa_http PATH [BODY]: the response body; the key comes from the config, never argv
  node -e 'const [c,p,b]=process.argv.slice(1),t=require("fs").readFileSync(c,"utf8");
    const key=(t.match(/^api-keys:\s*\n\s*-\s*"?([^"\n]+)"?/m)||[])[1],port=(t.match(/^port:\s*(\d+)/m)||[,8317])[1];
    fetch(`http://127.0.0.1:${port}${p}`,{method:b?"POST":"GET",body:b||undefined,signal:AbortSignal.timeout(120000),
      headers:{authorization:"Bearer "+key,"content-type":"application/json"}}).then(async r=>{const s=await r.text();
      if(!r.ok)throw Error(p+" HTTP "+r.status);process.stdout.write(s)}).catch(e=>{console.error(e.message);process.exit(1)})' "$CPAC" "$@"
}
bridge_models() {
  local p base
  p=$(json 'j.python' < "$PIR/runtime.json") && [[ -x $p ]] || return 1
  base=$(json 'j.baseUrl' < "$PIR/runtime.json") || return 1
  [[ $base =~ ^https?://(localhost|127[.]0[.]0[.]1):[0-9]+(/[A-Za-z0-9._/-]*)?$ ]] || return 1
  timeout -k 2 10 "$p" "$PIR/credential.py" "$PIR/runtime.json" | awk '{print "Authorization: Bearer " $0}' |
    curl -q -4fsS --noproxy '*' -m 30 -H @- "${base%/}/models"
}
model_releases() {
  [[ $MODE == run && ( $ONLY == "  " || $ONLY == *" models "* ) && -n ${UPDATE_LOADOUT:-} ]] || return 0
  local fleet=${SW%/auto-update/*} line checkout
  checkout=$(json 'j.hosts.find(h=>h.name===j.source_host).checkout' < "$fleet/hosts.json" 2>/dev/null) || return 1
  [[ $checkout == "$UPDATE_LOADOUT" ]] || return 0
  node - "$fleet/paseo-providers.json" "$ST/model-seen.json" "${CODEX_HOME:-$HOME/.codex}/models_cache.json" \
    3< <(bridge_models 2>/dev/null) 4< <(cpa_http /v1/models 2>/dev/null) 2>>"$LOG" <<'JS' | while IFS= read -r line; do say "$line" config; done
const fs = require('node:fs'), [catalog, journal, cache] = process.argv.slice(2);
function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error('Unreadable model discovery input: ' + file); }
}
const rows = Object.values(read(catalog).providers).flatMap(p => p.models ?? []);
const known = new Set(rows.flatMap(r => [r.id, r.apiModelId]));
const prior = fs.existsSync(journal) ? read(journal) : [];
if (!Array.isArray(prior)) throw Error('Invalid model journal');
const seeded = new Set(prior.flatMap(([, times]) => Object.keys(times)));
const seen = new Map(prior), previous = new Set(seen.keys());
const now = new Date().toISOString(), fresh = new Set();
let changed = false, dropped = 0, available = false;
for (const [source, file] of [['bridge', 3], ['cpa', 4], ['codex', cache]]) {
  try {
    const ids = source === 'codex' ? read(file).models.map(m => m.slug) : read(file).data.map(m => m.id);
    available = true;
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,127}$/.test(id)) { dropped++; continue; }
      if (seeded.has(source) && !previous.has(id) && !known.has(id)) fresh.add(id);
      const times = seen.get(id) ?? {};
      if (times[source]) continue;
      seen.set(id, { ...times, [source]: now }); changed = true;
    }
  } catch { console.error('Model list unavailable:', source); }
}
if (!available) throw Error('All model lists unavailable');
function family(id) {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
  if (claude) return ['claude-' + claude[1], +claude[2], +(claude[3] || 0)];
  const gpt = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(id);
  if (gpt) return ['gpt-' + gpt[3], +gpt[1], +(gpt[2] || 0)];
  return [];
}
if (changed) {
  fs.writeFileSync(journal + '.new', JSON.stringify([...seen]));
  fs.renameSync(journal + '.new', journal);
}
for (const id of [...fresh].slice(0, 5)) {
  const [name, major, minor] = family(id);
  const old = rows.find(row => {
    const [other, a, b] = family(row.apiModelId ?? row.id);
    return name && name === other && (major > a || (major === a && minor > b));
  });
  const sources = Object.keys(seen.get(id)).join(', ');
  console.log('Model', id, 'via', sources, 'first seen', now, old ? name + ' after ' + old.label : 'new family');
}
const summary = [fresh.size > 5 && (fresh.size - 5) + ' more', dropped && dropped + ' invalid IDs dropped'].filter(Boolean);
if (summary.length) (fresh.size ? console.log : console.error)('Models:', summary.join('; '));
JS
}
cpa_ids() { cpa_http /v1/models | json 'j.data.map(m=>m.id).join("\n")' | LC_ALL=C sort; }
cpa_catalog() {  # rows the backup's catalog files had and the live ones lack (by id or slug) are appended again
  local f; for f in "$B"/cpa/*.json; do node -e 'const fs=require("fs"),[o,c]=process.argv.slice(1),k=r=>r&&(r.id??r.slug);
    const old=JSON.parse(fs.readFileSync(o)),cur=JSON.parse(fs.readFileSync(c));let n=0;
    for(const [s,rows] of Object.entries(old)) if(Array.isArray(rows)&&Array.isArray(cur[s])){const have=new Set(cur[s].map(k));
      for(const r of rows) if(!have.has(k(r))){cur[s].push(r);n++}}
    if(n){fs.writeFileSync(c+".new",JSON.stringify(cur,null,2)+"\n");fs.renameSync(c+".new",c);console.log("catalog rows re-added",n,c)}' \
    "$f" "${CPAC%/*}/cliproxyapi-catalog/${f##*/}"; done
}
cpa_apply() {
  cp "$S/cpa-$2/cliproxyapi" "$CPA.new"; sign "$CPA.new"; mv -f "$CPA.new" "$CPA"; cpa_restart; cpa_catalog
}
cpa_ok() {
  [[ $(cpa_ver) == "$1" ]]; local i  # every model served before is served again (some providers register late)
  for i in 1 2 3 4 5 6 7 8 9; do cpa_ids > "$S/cpa-ids" || true; [[ -z $(LC_ALL=C comm -23 "$B/cpa/ids" "$S/cpa-ids") ]] && break; sleep 10; done
  [[ -z $(LC_ALL=C comm -23 "$B/cpa/ids" "$S/cpa-ids") ]] || return 1
  cpa_http /v1/chat/completions "{\"model\":\"${UPDATE_CPA_MODEL:-claude-opus-5-5}\",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with OK.\"}]}" |
    json 'j.choices[0].message.content' | grep -i ok >/dev/null
}
cpa_back() { cp -p "$B/cpa/cliproxyapi" "$CPA.new"; sign "$CPA.new"; mv -f "$CPA.new" "$CPA"; cp -p "$B"/cpa/*.json "${CPAC%/*}/cliproxyapi-catalog/"; cpa_restart; }

# Paseo CLI and daemon: an npm install per version beside the current one, at the current path with the version
# swapped (dotted or not, as paseo-0.21.3 or paseo-0213); the paseo on PATH links into one. The switch rewrites a
# systemd user unit's drop-ins or uses the CLI's daemon stop and start. UPDATE_PASEO_HOOK runs with the new install
# folder and version before the switch, for local patches. Health: reachable, the version, Pi models, plugins running.
PS=$(command -v paseo 2>/dev/null); while [[ -L $PS && $(readlink "$PS") != */node_modules/@getpaseo/cli/bin/paseo ]]; do t=$(readlink "$PS"); [[ $t == /* ]] || t=$(dirname "$PS")/$t; PS=$t; done
PSR=$(readlink "$PS" 2>/dev/null); PSR=${PSR%%/node_modules/*}
P() { timeout 90 node "$1/node_modules/@getpaseo/cli/bin/paseo" "${@:2}"; }
proot() { if [[ $PSR == *"$2"* ]]; then echo "${PSR//$2/$1}"; else echo "${PSR//${2//./}/${1//./}}"; fi; }  # proot NEW CUR
ptop() { local p=$1; while [[ ${p##*/} != paseo-* && $p == */* ]]; do p=${p%/*}; done; echo "$p"; }
paseo_cur() { [[ -L $PS ]] && P "$PSR" --version; }
paseo_new() { npm view @getpaseo/cli version; }
paseo_stage() {
  local n; n=$(proot "$2" "$1")
  if [[ ! -x $n/node_modules/@getpaseo/cli/bin/paseo ]]; then
    rm -rf "$n.stage"; mkdir -p "$n.stage"; printf '{"private":true,"dependencies":{"@getpaseo/cli":"%s"}}\n' "$2" > "$n.stage/package.json"
    (cd "$n.stage" && npm install --no-audit --no-fund); mv "$n.stage" "$n"
  fi
  if [[ -n ${UPDATE_PASEO_HOOK:-} ]]; then "$UPDATE_PASEO_HOOK" "$n" "$2"; fi
  [[ $(P "$n" --version) == "$2" ]] || return 1; P "$PSR" plugin ls --json | json 'j.filter(p=>p.status==="running").length' > "$B/paseo-plugins"
}
paseo_ready() {
  local tool version
  if [[ -e $ST/failed ]]; then
    while read -r tool version; do
      if [[ $tool == paseo ]] && newer "$version" "$1" && ! newer "$new" "$version"; then skip paseo "unresolved failure $version"; return 1; fi
    done < "$ST/failed" || return 1
  fi
  sweep_space paseo "$PSR" || {
    if [[ $? == 1 ]]; then skip paseo 'cannot read free disk space'; fi
    return 1
  }
}
paseo_start() {
  date +%s > "$K/start"
  if systemctl --user cat paseo-daemon >/dev/null 2>&1; then systemctl --user start paseo-daemon
  else node "$1/node_modules/@getpaseo/cli/bin/paseo" daemon start --timeout "$budget"; fi
}
paseo_stopped() { ! curl -fsS -m 2 -o /dev/null http://127.0.0.1:6767/api/health 2>/dev/null; }
pswitch() {  # pswitch FROM TO (install folders)
  local u=paseo-daemon unit='' stopped=''
  if systemctl --user cat "$u" >/dev/null 2>&1; then
    unit=1; systemctl --user stop "$u" && stopped=1
  else P "$1" daemon stop && stopped=1; fi
  if [[ -z $stopped ]] || ! paseo_stopped; then
    P "$1" daemon stop --force && paseo_stopped || return 75
  fi
  if [[ -n $unit ]]; then
    grep -lF "$1" "$HOME/.config/systemd/user/$u.service.d"/*.conf | xargs sed -i "s#$1#$2#g"; systemctl --user daemon-reload
  fi
  if [[ -w ${PS%/*} ]]; then relink "$2/node_modules/@getpaseo/cli/bin/paseo" "$PS"
  else sudo -n ln -sfn "$2/node_modules/@getpaseo/cli/bin/paseo" "$PS.new"; sudo -n mv -f "$PS.new" "$PS"; fi
  paseo_start "$2"
}
paseo_apply() { pswitch "$PSR" "$(proot "$2" "$1")"; }
paseo_turn() (
  local cli=$1/node_modules/@getpaseo/cli/bin/paseo tag result id=''
  unset PASEO_AGENT_ID PASEO_WORKSPACE_ID
  tag=$(node -p 'crypto.randomUUID()') || exit 1
  # A killed run may have created the agent without printing its ID.
  cleanup_turn() {
    if [[ -z $id ]]; then
      id=$(timeout -k 2 15 node "$cli" ls -ag --label "probe=$tag" --json |
        json "j.find(a=>a.labels?.probe==='$tag')?.id||''") || return 1
    fi
    [[ -n $id ]] || return 0
    [[ $id =~ ^[0-9a-f-]{36}$ && $id != -* ]] || return 1
    timeout -k 2 15 node "$cli" agent delete "$id" --json | json 'j.deletedCount===1' | grep -x true >/dev/null
  }
  trap 'cleanup_turn || exit 1' EXIT
  log "Paseo Pi turn: $2"
  result=$(timeout -k 2 75 node "$cli" run --provider "pi/fleet/$2" --cwd "$ST" --label "probe=$tag" \
    --title 'Worker: Paseo health check' --wait-timeout 60s --json 'Reply with exactly OK. Do not use tools.') || exit 1
  id=$(json 'j.agentId||""' <<< "$result") || exit 1
  [[ -n $id && $(json 'j.status' <<< "$result") == completed ]] || exit 1
  timeout -k 2 15 node "$cli" logs "$id" --json --filter text |
    json 'j.items.filter(x=>x.type==="assistant_message").at(-1)?.text.trim()==="OK"' | grep -x true >/dev/null
)
paseo_probes() { paseo_turn "$1" gpt-6.3-astra && paseo_turn "$1" claude-sonnet-5-5; }
paseo_ok() {
  local r i v; r=$(readlink "$PS"); r=${r%%/node_modules/*}
  local startup=$(( $(cat "$K/start") + budget )) deadline=$((SECONDS + 300)) ready=
  for i in $(seq 60); do
    v=$(P "$r" daemon status --json | json "j.connectedDaemon==='reachable'&&j.daemonVersion" || true)
    if [[ -z $ready ]]; then
      (( $(date +%s) <= startup )) || return 1
      if [[ $v == "$1" ]]; then ready=1; fi
    fi
    [[ $v == "$1" ]] && [[ $(P "$r" provider models pi --json | json 'j.length') -gt 0 ]] && break
    (( SECONDS >= deadline )) && break; sleep 10
  done
  [[ $(P "$r" daemon status --json | json 'j.daemonVersion') == "$1" ]] || return 1; sleep 30
  [[ $(P "$r" plugin ls --json | json 'j.filter(p=>p.status==="running").length') -ge $(cat "$B/paseo-plugins") ]] || return 1
}
paseo_back() { pswitch "$(proot "$2" "$1")" "$PSR"; }

# Tailscale: Linux from the vendor apt repo (the replaced .deb is the backup); macOS the Homebrew formula's binaries
# installed into /usr/local/bin for the system launchd daemon (the replaced binaries are the backup).
ts() { tailscale status --json | json 'j.BackendState==="Running"&&j.Version.split("-")[0]+" "+j.Self.TailscaleIPs.join()'; }
tailscale_cur() { command -v tailscale >/dev/null && { [[ $OS == Linux ]] || [[ -x /usr/local/bin/tailscaled ]]; } && ts | awk '{print $1}'; }
tailscale_new() { if [[ $OS == Darwin ]]; then version_get https://formulae.brew.sh/api/formula/tailscale.json | json 'j.versions.stable'; else version_get 'https://pkgs.tailscale.com/stable/?mode=json' | json 'j.TarballsVersion'; fi; }
tailscale_stage() {
  if [[ $OS == Darwin ]]; then brewup; brew upgrade --formula tailscale || true; [[ -x $(brew --prefix)/Cellar/tailscale/$2/bin/tailscaled ]]
  else sudo -n apt-get update -qq; [[ $(apt-cache policy tailscale | awk '/Candidate:/{print $2}') == "$2" ]] || return 1; (cd "$B" && apt-get download "tailscale=$1"); fi
  ts | awk '{print $2}' > "$B/ts-ips"; tailscale serve status --json > "$B/ts-serve.json"
}
# launchd drops a daemon that keeps failing, so a restart loads it again when kickstart finds no service.
ts_restart() { sudo -n launchctl kickstart -k system/com.tailscale.tailscaled || sudo -n launchctl bootstrap system /Library/LaunchDaemons/com.tailscale.tailscaled.plist; }
ts_put() {
  local f; for f in tailscale tailscaled; do
    sudo -n cp "$1/$f" "/usr/local/bin/$f.new"; sudo -n chmod 555 "/usr/local/bin/$f.new"; sign "/usr/local/bin/$f.new"; sudo -n mv -f "/usr/local/bin/$f.new" "/usr/local/bin/$f"
  done
  # Even if bootstrap fails, run the health check and its recovery on both apply and rollback.
  ts_restart || log "tailscaled restart failed; checking launchd recovery"
}
tailscale_apply() {
  if [[ $OS == Darwin ]]; then ts_put "$(brew --prefix)/Cellar/tailscale/$2/bin"
  else sudo -n apt-get install -y -qq "tailscale=$2"; fi
}
ts_running() {
  [[ $OS == Darwin ]] || return 0
  local job state reason
  job=$(launchctl print system/com.tailscale.tailscaled 2>/dev/null) || job=
  state=$(awk -F ' = ' '/^[[:space:]]*state = / {print $2; exit}' <<< "$job")
  [[ $state == running ]] && return 0
  if [[ ${1:-} == alert ]]; then
    reason=$(awk -F ' = ' '/last exit reason = / {print $2; exit}' <<< "$job")
    say "tailscaled state = ${state:-unavailable}, last exit reason = ${reason:-unknown}" config
  fi
  return 1
}
ts_healthy() {
  ts_running && [[ $(ts 2>/dev/null) == "$1" ]] && tailscale serve status --json | cmp -s - "$B/ts-serve.json"
}
tailscale_ok() {
  local i n want; want="$1 $(cat "$B/ts-ips")"
  if [[ $OS != Darwin ]]; then
    for i in $(seq 24); do sleep 5; [[ $(ts 2>/dev/null) == "$want" ]] && break; done
    [[ $(ts) == "$want" ]] && tailscale serve status --json | cmp -s - "$B/ts-serve.json"
    return $?
  fi
  for n in 1 2; do
    for i in $(seq 12); do
      sleep 5; ts_healthy "$want" || continue
      sleep 90; ts_healthy "$want" && return 0
      break
    done
    if [[ $n == 1 ]]; then ts_restart || log "tailscaled recovery failed; rechecking"; fi
  done
  return 1
}
tailscale_back() { if [[ $OS == Darwin ]]; then ts_put "$B/tailscale"; else sudo -n apt-get install -y -qq --allow-downgrades "$B"/tailscale_*.deb; fi; }

# RustDesk from its GitHub releases: the app (macOS) or .deb (Linux) of the replaced version is the backup.
RDA=/Applications/RustDesk.app
rustdesk_cur() { if [[ $OS == Darwin ]]; then [[ -d $RDA ]] && defaults read "$RDA/Contents/Info.plist" CFBundleShortVersionString; else dpkg-query -W -f '${Version}' rustdesk; fi; }
rustdesk_new() { gh_latest rustdesk/rustdesk; }
rd_file() { if [[ $OS == Darwin ]]; then echo "rustdesk-$1-$(uname -m | sed 's/arm64/aarch64/').dmg"; else echo "rustdesk-$1-$(uname -m).deb"; fi; }
rustdesk_stage() {
  [[ -s $S/$(rd_file "$2") ]] || gh_get rustdesk/rustdesk "$2" "$(rd_file "$2")" "$S/$(rd_file "$2")"
  if [[ $OS == Linux ]]; then gh_get rustdesk/rustdesk "$1" "$(rd_file "$1")" "$B/$(rd_file "$1")"; fi
}
rd_restart() {
  if [[ $OS == Darwin ]]; then sudo -n launchctl kickstart -k system/com.carriez.RustDesk_service || return 1; launchctl kickstart -k "gui/$(id -u)/com.carriez.RustDesk_server" || true
  else sudo -n systemctl restart rustdesk; fi; sleep 10
}
rd_app() {
  [[ ! -e $RDA.old && ! -L $RDA.old ]] || return 1
  sudo -n rm -rf "$RDA.new"; sudo -n ditto "$1" "$RDA.new"; sign "$RDA.new"
  sudo -n mv "$RDA" "$RDA.old"
  if ! sudo -n mv "$RDA.new" "$RDA"; then sudo -n mv "$RDA.old" "$RDA"; return 1; fi
  local rc=0
  rd_restart || rc=$?
  sudo -n rm -rf "$RDA.old"
  return "$rc"
}
rustdesk_apply() {
  if [[ $OS == Darwin ]]; then
    local m; m=$(hdiutil attach -nobrowse -readonly "$S/$(rd_file "$2")" | awk -F'\t' '/\/Volumes\//{print $NF}' | tail -1)
    rd_app "$m/RustDesk.app"; hdiutil detach -quiet "$m"
  else sudo -n apt-get install -y -qq "$S/$(rd_file "$2")"; rd_restart; fi
}
rustdesk_ok() {
  [[ $(rustdesk_cur) == "$1" ]] || return 1
  if [[ $OS == Darwin ]]; then pgrep -f "$RDA/Contents/MacOS/service" >/dev/null; else systemctl is-active -q rustdesk; fi
}
rustdesk_back() { if [[ $OS == Darwin ]]; then rd_app "$B/RustDesk.app"; else sudo -n apt-get install -y -qq --allow-downgrades "$B/$(rd_file "$1")"; rd_restart; fi; }

# GenUI is vendored in Loadout, so a new npm release becomes a re-vendor pull request there (normal CI, merge and
# sync install it), never a host install. Runs only with UPDATE_LOADOUT.
genui() {
  local r=${UPDATE_LOADOUT:-} cur new w c=; [[ -n $r && ( $ONLY == "  " || $ONLY == *" genui "* ) ]] || return 0
  git -C "$r" fetch -q origin main || return 0
  cur=$(git -C "$r" show origin/main:plugins/genui/package.json | json 'j.version'); new=$(npm view paseo-plugin-genui version)
  # No newer npm release: follow upstream main when its HEAD is not the vendored commit.
  if ! newer "$new" "$cur"; then c=$(git ls-remote https://github.com/anh-chu/paseo-plugin-genui HEAD | cut -c1-40)
    git -C "$r" show origin/main:plugins/genui/VENDORING.md | grep "$c" >/dev/null && c= || new=$cur-${c:0:12}; fi
  if [[ $MODE == plan ]]; then printf '%-14s %-14s %s\n' genui "$cur" "${new:-?}"; return 0; fi
  [[ -n $new ]] && { newer "$new" "$cur" || [[ -n $c ]]; } && ! grep -qxF "genui $new" "$ST/said" 2>/dev/null || return 0
  w=$S/genui-$new; step genui_pr "$r" "$w" "$new" "$c"
  if [[ $? == 0 ]]; then once "genui $new" "GenUI $new is upstream (vendored $cur): re-vendor PR $(cat "$w.url") opened; CI decides, then merge and sync" loadout
  else once "genui $new" "GenUI $new is upstream (vendored $cur): opening the re-vendor PR failed ($(tail -1 "$LOG" | cut -c1-160))" loadout; fi
  git -C "$r" worktree remove --force "$w" 2>/dev/null
  rm -f "$w.url"
}
genui_pr() {
  local r=$1 w=$2 v=$3 c=$4 i=git p; git -C "$r" worktree remove --force "$w" 2>/dev/null || true
  git -C "$r" worktree add -q -B "auto/genui-$v" "$w" origin/main; cd "$w/plugins/genui"
  p=github:anh-chu/paseo-plugin-genui#$c
  [[ -n $c ]] || { p=paseo-plugin-genui@$v; c=$(npm view "$p" gitHead); i=$(npm view "$p" dist.integrity); }
  find . -mindepth 1 -maxdepth 1 ! -name VENDORING.md -exec rm -rf {} +
  local archive; archive=$(npm pack -q --ignore-scripts "$p")  # npm checks the integrity
  [[ $archive =~ ^paseo-plugin-genui-[0-9]+\.[0-9]+\.[0-9]+\.tgz$ ]] || return 1
  tar -xzf "$archive" --strip-components 1; rm -f "$archive"
  for f in package-lock.json tsconfig.json; do curl -fsSL -m 60 -o "$f" "https://raw.githubusercontent.com/anh-chu/paseo-plugin-genui/$c/$f"; done
  node -e 'const fs=require("fs"),f="gallery/data/coverage-summary.json";if(fs.existsSync(f)){const j=JSON.parse(fs.readFileSync(f));
    fs.writeFileSync(f,JSON.stringify(Object.fromEntries(Object.entries(j).map(([k,x])=>[k.replace(/^\/.*?\/(?=[^/]*plugin-genui\/)/,"/example/project/"),x])),null,2)+"\n")}'
  perl -pi -e "s/paseo-plugin-genui\@[0-9.]+/paseo-plugin-genui\@$v/g; s{sha512-[A-Za-z0-9+/=]+}{$i}g; s/\b[0-9a-f]{40}\b/$c/g" VENDORING.md
  [[ $i == git ]] && perl -pi -e "s/^Source: npm \`[^\`]*\`, (Apache-2\.0)\. The npm integrity is \`git\`\. The package identifies upstream/Source: upstream Git main (no newer npm release), \$1. Packed from/" VENDORING.md
  cd "$w"; git add -A; git commit -qm "Vendor GenUI $v ($p)"
  python3 scripts/generate_manifest.py; git add -A; git commit -qm "Refresh manifest for GenUI $v"
  git push -q -u origin "auto/genui-$v"
  gh pr create --head "auto/genui-$v" --title "Vendor GenUI $v" --body "Automatic re-vendor of $p (upstream $c). check_io.py pins the GenUI files it acknowledges; a changed pin fails CI and needs the usual re-audit." > "$w.url"
}

# Idle agents still on a replaced CLI: reload each one whose provider's CLI changed after the agent last started
# (daemon start, agent creation, or this script's last reload of it). Busy ones wait for the next run.
reload_idle() {
  [[ $MODE == run ]] && ! window || return 0
  local p f t id; local pid=${PASEO_HOME:-$HOME/.paseo}/paseo.pid
  for p in "claude $CL" "codex $CX" "pi $PIR/pi-app" "antigravity $AG"; do
    f=${p#* }; p=${p%% *}; [[ -n $f && -e $f ]] || continue
    t=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")
    for id in $(paseo ls -g --json 2>>"$LOG" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const [p,t,pid,rf]=process.argv.slice(1),fs=require("fs"),last={},d=Date.parse(JSON.parse(fs.readFileSync(pid)).startedAt)||0;
      try{for(const l of fs.readFileSync(rf,"utf8").split("\n")){const [i,x]=l.split(" ");if(i)last[i]=x*1000}}catch{}
      for(const a of JSON.parse(s))if(a.provider.split("/")[0]===p&&a.status==="idle"&&!a.waitingOn&&!a.backgroundWork?.runningCount&&
        Math.max(d,Date.parse(a.createdAt),last[a.id]||0)<t*1000)console.log(a.id)})' "$p" "$t" "$pid" "$ST/reloaded"); do
      if paseo agent reload "$id" >/dev/null 2>>"$LOG"; then echo "$id $(date +%s)" >> "$ST/reloaded"; log "reloaded idle $p agent $id"
      else once "reload $id $t" "reload of idle $p agent $id onto the updated CLI failed: $(tail -1 "$LOG" | cut -c1-160)"; fi
    done
  done
}

# One-shot transition. Node rollback is the fixed binary/npm snapshot, not a version inferred from age.
cleanup_legacy() {
  local path name sig f t F prefix pattern active old record cur rc=0
  [[ -d $S && ! -L $S && -d $B && ! -L $B ]] || return 1
  local tools=(claude pi)
  if [[ $OS == Darwin ]]; then
    for F in $BREW_FORMULAE; do [[ $F == node ]] || tools+=("brew.$F"); done
  fi
  for t in "${tools[@]}"; do
    f=${t%%.*}; F=${t#brew.}; record=$B/$t.previous
    [[ ! -e $B/$t.pending && ! -L $B/$t.pending && ! -e $record ]] || continue
    case $f in
      claude) cur=$(readlink "$CL") || continue; cur=${cur##*/}; [[ $CL -ef $CLV/$cur ]] || continue ;;
      pi) [[ -n $PIR ]] || continue; cur=$(cat "$PIR/pi-app") || continue; cur=${cur#app-} ;;
      brew) cur=$(brew_cur) || continue ;;
    esac
    install_layout "$cur" "$cur" && [[ -e $prefix$old && ! -L $prefix$old ]] || continue
    seed_previous || rc=1
  done
  local stable=$HOME/.local/node-stable
  for path in "$S"/* "$HOME"/.local/node-v*; do
    name=${path##*/}; [[ ! -L $path ]] || continue
    if [[ $name =~ ^cpa-[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      f=cpa; [[ -d $path/.git && ! $CPA -ef $path/cliproxyapi ]] && grep -q '^module github.com/router-for-me/CLIProxyAPI/' "$path/go.mod" || continue
    elif [[ $name =~ ^node-v[0-9]+\.[0-9]+\.[0-9]+-(linux|darwin)-(x64|arm64)$ ]]; then
      f=node; [[ -f $path/bin/node && ! $NODE -ef $path/bin/node && ! $NP/bin/node -ef $path/bin/node ]] || continue
      if [[ ${path%/*} != "$S" ]]; then
        [[ ! -L $HOME/.local && ! -L $path/bin && ! -L $path/bin/node && -x $path/bin/node && -f $path/lib/node_modules/npm/package.json ]] || continue
        [[ -f $stable/bin/node && ! $path -ef $stable && ! $path/bin/node -ef $stable/bin/node ]] || continue
        [[ -f $B/node/node && -d $B/node/npm && ! $path/bin/node -ef $B/node/node && ! $path/lib/node_modules/npm -ef $B/node/npm ]] || continue
        [[ ! -e $B/node.previous && ! -L $B/node.previous ]] || continue
      fi
    elif [[ $name =~ ^rustdesk-[0-9]+\.[0-9]+\.[0-9]+-(x86_64|aarch64)\.dmg$ && -f $path ]]; then
      f=rustdesk
    elif [[ $name =~ ^paseo-plugin-genui-[0-9]+\.[0-9]+\.[0-9]+\.tgz$ && -f $path ]]; then
      f=genui
    else continue; fi
    [[ ! -e $B/$f.pending && ! -L $B/$f.pending && ! -e $S/$f.work && ! -L $S/$f.work ]] || continue
    sig=$(identity "$path") || continue
    if ! idle_path "$path"; then printf 'skip busy or unknown %s\n' "$path"; continue; fi
    [[ ! -L $path && $(identity "$path") == "$sig" ]] || continue
    printf 'remove %s\n' "$path"
    if [[ $MODE == cleanup ]]; then rm -rf "$path" || rc=1; fi
  done
  return "$rc"
}

# Manager inventories are authoritative (including epochs, revisions and backports).
sweep_hold() {
  hold_reason='held for owner review'
  case $1 in
    rbw) return 0 ;; # patched fork, guarded install
    cliproxyapi*|cloudflared|*tunnel*|*bridge*|*proxy*|tailscale*|rustdesk*|*openssh*|ssh|paseo*|node|node@*|nodejs*|libnode*|npm|*python*|bun|docker-desktop|amnezia*|roblox*|modrinth*|bettergi*|special-k|rsi-launcher) return 0 ;;
    linux-image*|linux-headers*|*firmware*|*driver*|systemd*|libc6*|snapd|core[0-9]*|core|grub*) hold_reason='staged for reboot/driver review'; return 0 ;;
  esac
  return 1
}
# Protect the graph recorded at installation, not the latest formula's dependencies.
sweep_dependencies() {
  local prefix cellar keg name
  local -a receipts=()
  prefix=$(brew --prefix) || return 1
  for cellar in "$prefix"/Cellar/*; do
    [[ -d $cellar ]] || continue
    name=${cellar##*/}
    [[ -L $prefix/var/homebrew/pinned/$name || " $BREW_FORMULAE " == *" $name "* ]] || sweep_hold "$name" || continue
    for keg in "$cellar"/*; do
      [[ -d $keg ]] || continue
      receipts+=("$keg/INSTALL_RECEIPT.json")
    done
  done
  [[ ${#receipts[@]} == 0 ]] || node -e '
    const names = new Set();
    for (const file of process.argv.slice(1)) {
      for (const dep of JSON.parse(require("fs").readFileSync(file)).runtime_dependencies)
        names.add(require("path").basename(dep.full_name));
    }
    console.log([...names].join(" "))' "${receipts[@]}"
}
sweep_space() {
  local pct
  pct=$(df -Pk "${2:-/}" | awk 'NR==2 && $2>0 {print int(100*$4/$2)}') || return 1
  [[ $pct =~ ^[0-9]+$ ]] || return 1
  if (( pct < 10 )); then skip "$1" "low disk $pct% free" 'low disk'; return 2; fi
}
# Only the cache phase of brew cleanup --prune=all. Never visit the Cellar or autoremove.
brew_cleanup() {
  local freed
  freed=$(HOMEBREW_DEVELOPER=1 brew ruby -e '
    require "cleanup"
    cleanup = Homebrew::Cleanup.new(days: 0, output: $stderr)
    cleanup.cleanup_cache
    puts format("%.3f", cleanup.disk_cleanup_size.fdiv(1024**3))' 2>>"$LOG") || return 1
  log "Homebrew cache cleanup: $freed GiB freed"
}
sweep_ready() { ! stopped && ! window; }
sweep() {
  local manager=$1 skip_source=$1 inventory=$S/$1.list.$$ kind F prior target extra sweeping=1 ONLY='  '
  local -x LC_ALL=C
  local app room held manual hold_reason sweep_failed= space_rc
  local -x HOMEBREW_NO_COLOR=1
  local -x NONINTERACTIVE=1
  if [[ $MODE == run ]]; then
    sweep_ready || return 0
    sweep_phase='disk check'
    sweep_space "$manager"; space_rc=$?
    if [[ $space_rc == 2 ]]; then save_skips "$manager"; return; fi
    [[ $space_rc == 0 ]] || return 1
    recent "$ST/$manager.check" 21600 && return 0
    touch "$ST/$manager.check" || return 1
  fi
  case $manager in
    homebrew)
      local -x HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1 HOMEBREW_NO_AUTOREMOVE=1
      sweep_phase=refresh
      if [[ $MODE == run ]]; then brewup >> "$LOG" 2>&1 || return 1; fi
      sweep_phase=dependencies
      held=$(sweep_dependencies) || return 1
      local -x HOMEBREW_FORBIDDEN_FORMULAE="${HOMEBREW_FORBIDDEN_FORMULAE:-} rbw $held"
      sweep_phase=outdated
      brew outdated --greedy-auto-updates --json=v2 | json '
        [...j.formulae.map(x=>["brew",x]), ...j.casks.map(x=>["cask",x])]
          .filter(([,x])=>!x.pinned)
          .map(([k,x])=>[k,x.name,x.installed_versions[0],x.current_version].join(" ")).join("\n")+"\n"' > "$inventory" || return 1 ;;
    apt)
      sweep_phase=refresh
      if [[ $MODE == run ]]; then sudo -n apt-get -q update >> "$LOG" 2>&1 || return 1; fi
      sweep_phase=selection
      held=$(apt-mark showhold) && manual=$(apt-mark showmanual) || return 1
      sweep_phase=outdated
      LC_ALL=C apt list --upgradable 2>> "$LOG" | awk '/\[upgradable from:/ {sub(/\/.*/,"",$1); sub(/]$/,"",$NF); print "apt",$1,$NF,$2}' > "$inventory" || return 1 ;;
    snap)
      snap refresh --list | awk 'NR>1 && $3 ~ /^[0-9]+$/ {print "snap",$1,$2,$3,($NF ~ /held/ ? "held" : "")}' > "$inventory" || return 1 ;;
  esac
  while read -r kind F prior target extra; do
    [[ $MODE == plan ]] || sweep_ready || { rm -f "$inventory"; return 0; }
    case $manager:$kind in homebrew:brew|homebrew:cask|apt:apt|snap:snap) ;; *) continue ;; esac
    if [[ $kind == snap && $extra == held ]]; then
      if [[ $MODE == run ]]; then skip "$kind.$F $target" 'held'; fi
      continue
    fi
    [[ $F =~ ^[a-z0-9][a-z0-9@+_.-]*$ && $target =~ ^[a-zA-Z0-9][a-zA-Z0-9:~+,_.-]*$ && -z $extra ]] || continue
    if [[ $manager == homebrew ]]; then
      if [[ $F == rbw || " $held " == *" $F "* ]]; then
        if [[ $MODE == run ]]; then skip "$kind.$F $target" 'protected by hold'; fi
        continue
      fi
      if [[ $kind == cask ]] && ! newer "${target%%,*}" "${prior%%,*}"; then continue; fi
    fi
    if [[ $MODE == plan && $kind == brew ]] && ! newer "$target" "$prior" && ! brew_series_changed "$target"; then continue; fi
    if [[ $MODE == plan ]]; then printf '%s.%s %s -> %s\n' "$kind" "$F" "$prior" "$target"; continue; fi
    if sweep_hold "$F"; then skip "$kind.$F $target" "$hold_reason"; continue; fi
    case $kind in
      brew)
        [[ " $BREW_FORMULAE " != *" $F "* ]] || continue ;;
      cask)
        app=$(brew info --json=v2 --cask "$F" | json '(()=>{
          const artifacts=j.casks[0].artifacts, apps=artifacts.filter(x=>x.app);
          const simple=x=>x.app || x.command_wrapper || x.zap ||
            x.uninstall?.every(u=>Object.keys(u).every(k=>["quit","login_item"].includes(k)));
          return apps.length===1 && artifacts.every(simple) ? apps[0].target : "";
        })()')
        room=$(brew --caskroom)/$F || continue
        if [[ ! $app =~ ^/Applications/[^/]+\.app$ || ! -d $app || -L $app || ! -d $room || -L $room || ! $room/$prior/${app##*/} -ef $app ]]; then
          skip "$kind.$F $target" 'staged for installer review'; continue
        fi ;;
      apt)
        grep -Fxq "$F" <<< "$manual" || continue
        if grep -Fxq "$F" <<< "$held"; then skip "$kind.$F $target" 'held'; continue; fi ;;
    esac
    package_idle || { skip "$kind.$F $target" 'busy or unknown'; continue; }
    if [[ $kind == cask ]]; then newer "${target%%,*}" "$(cask_cur)" || continue; fi
    # Keep update out of conditionals: its step subshells rely on errexit.
    update "$kind" "$kind.$F" 1 </dev/null
    if [[ $? != 0 ]]; then sweep_failed=1; fi
  done < "$inventory"
  rm -f "$inventory"
  if [[ $MODE == run && $manager == homebrew && -z $sweep_failed ]] && sweep_ready; then
    brew_cleanup || log 'Homebrew cache cleanup failed'
  fi
  if [[ $MODE == run ]]; then save_skips "$manager" || return 1; fi
  return 0
}
package_idle() {
  local processes files
  case $kind in
    cask) idle_path "$app" ;;
    brew) processes=$(ps axww -o comm=) && [[ -n $processes && $processes != *"/Cellar/$F/"* && $processes != *"/opt/$F/"* ]] ;;
    apt) files=$(dpkg-query -L "$F") && processes=$(sudo -n ps -eo exe=) && [[ -n $processes ]] && ! grep -Fxq -f <(printf '%s\n' "$processes") <<< "$files" ;;
    snap) processes=$(ps axww -o command=) && [[ -n $processes && $processes != *"/snap/$F/"* ]] ;;
  esac
}
cask_cur() { plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist"; }
cask_stage() {
  codesign --verify --deep "$app"
  mkdir "$B/files"
  ditto "$app" "$B/files/app"; ditto "$room" "$B/files/room"
}
cask_apply() { brew upgrade --cask --no-quit --skip-cask-deps --greedy-auto-updates "$F"; }
cask_ok() { [[ $(cask_cur) == "${1%%,*}" ]] && codesign --verify --deep "$app"; }
cask_back() {
  cask_ok "$1" && return 0
  package_idle || return 1
  local failed; failed=$(mktemp -d "$S/$t.failed.XXXXXXXX")
  if [[ -e $app ]]; then mv "$app" "$failed/app"; fi
  if [[ -e $room ]]; then mv "$room" "$failed/room"; fi
  ditto "$B/files/app" "$app"; ditto "$B/files/room" "$room"
  cask_ok "$1"; rm -rf "$failed"
}
apt_cur() { dpkg-query -W -f='${Version}' "$F"; }
apt_stage() {
  local archive plan arch
  arch=$(dpkg-query -W -f='${Architecture}' "$F")
  plan=$(apt-get -s --only-upgrade --no-remove install "$F=$2")
  [[ $(awk '/^(Inst|Remv) / {print $2}' <<< "$plan") == "$F" ]] || return 75
  mkdir "$B/files"; cd "$B/files"
  for archive in /var/cache/apt/archives/"${F}_"*.deb; do
    if [[ -f $archive && $(dpkg-deb -f "$archive" Version) == "$1" && $(dpkg-deb -f "$archive" Architecture) == "$arch" ]]; then cp "$archive" old.deb; return; fi
  done
  apt-get download "$F=$1"; mv ./*.deb old.deb
}
apt_install() { sudo -n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get -o DPkg::Lock::Timeout=60 -y --no-remove --only-upgrade -o Dpkg::Options::=--force-confold install "$@"; }
apt_apply() { apt_install "$F=$2"; }
apt_ok() { [[ $(apt_cur) == "$1" && $(dpkg-query -W -f='${Status}' "$F") == 'install ok installed' ]]; }
apt_back() { apt_ok "$1" || apt_install --allow-downgrades "$B/files/old.deb"; }
snap_cur() { snap list "$F" | awk 'NR==2 && $4 ~ /(^|\/)stable$/ && $NF !~ /disabled|held/ {print $3}'; }
snap_stage() { :; }
snap_apply() { sudo -n snap refresh "$F"; }
snap_ok() { [[ $(snap_cur) == "$1" ]]; }
snap_back() { snap_ok "$1" || sudo -n snap revert "$F" --revision="$1"; }

BREW_FORMULAE=${UPDATE_BREW:-bun python@3.14}
if [[ $MODE == run || $MODE == cleanup-plan || $MODE == cleanup ]]; then
  SW=${LOADOUT_FLEET:-${XDG_CONFIG_HOME:-$HOME/.config}/loadout/fleet}/auto-update/switch.json
  stopped() { [[ -e $ST/STOP ]] || { [[ -e $SW ]] && ! grep -q '"apply": *"allowed"' "$SW"; }; }
  if stopped; then log "stopped by $ST/STOP or $SW"; exit 0; fi
  K=$ST/update.lock
  if [[ $MODE != run ]]; then
    mkdir "$K" || exit 1
    trap 'rm -f "$K/pid"; rmdir "$K"' EXIT
    echo $$ > "$K/pid" || exit 1
    cleanup_legacy; exit $?
  fi
  if ! mkdir "$K" 2>/dev/null; then
    # Missing pid can mean a concurrent start is still publishing it.
    owner=$(cat "$K/pid" 2>/dev/null)
    if [[ -z $owner ]] && recent "$K" 120; then exit 0; fi
    kill -0 "$owner" 2>/dev/null && exit 0
    if ! mkdir "$K/reclaim" 2>/dev/null; then
      recent "$K/reclaim" 120 && exit 0
      rmdir "$K/reclaim" 2>/dev/null && mkdir "$K/reclaim" 2>/dev/null || exit 0
    fi
    if [[ $(cat "$K/pid" 2>/dev/null) != "$owner" ]]; then rmdir "$K/reclaim"; exit 0; fi
    rm -rf "$K"; mkdir "$K" 2>/dev/null || exit 0
  fi
  trap 'rm -rf "$K"' EXIT; echo $$ > "$K/pid" || exit 1
  if [[ $# == 0 ]] && recent "$ST/last-check" 300; then exit 0; fi
  sleep $((RANDOM % 6)); stopped && exit 0
  if [[ $# == 0 ]]; then touch "$ST/last-check"; fi
  [[ $(wc -c 2>/dev/null < "$LOG" || echo 0) -lt 5000000 ]] || mv -f "$LOG" "$LOG.1"; rm -f "$S/brew-updated"; flush startup
elif [[ $MODE != plan ]]; then sed -n '2,12p' "$0"; exit 2; fi
for manager in homebrew apt snap; do
  [[ $ONLY == '  ' || $ONLY == *" $manager "* ]] || continue
  case $manager in
    homebrew) [[ $OS == Darwin ]] && command -v brew >/dev/null || continue ;;
    *) [[ $OS == Linux ]] && command -v "$manager" >/dev/null || continue ;;
  esac
  sweep_phase=inventory
  sweep "$manager"
  if [[ $? != 0 && $MODE == run ]]; then
    list=$S/$manager.list.$$
    event=unknown
    if [[ -s $list ]]; then event=$(sort "$list" | sha -); fi
    rm -f "$list"
    once "inventory $manager $sweep_phase $event" "$manager $sweep_phase failed; check $LOG"
  fi
done
if [[ $# == 1 && ( $1 == homebrew || $1 == apt || $1 == snap ) ]]; then
  [[ $MODE == run ]] && flush
  exit 0
fi
# An explicit formula selects that keg even when it is not in the scheduler list.
# Don't run the global npm probe, re-vendor hook or agent reload on a brew-only run.
if [[ $# == 1 && ( $1 == brew || $1 == brew.* ) ]]; then
  export HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1 HOMEBREW_NO_AUTOREMOVE=1
  [[ $1 == brew ]] || BREW_FORMULAE=${1#brew.}
  for F in $BREW_FORMULAE; do update brew "brew.$F"; done
  [[ $MODE == run ]] && flush
  exit 0
fi
update claude; update codex; update pi; update agy
update mcporter; update uv; update cursor
if [[ $OS == Darwin ]] && BWROOT=$(npm root -g) && [[ $BWROOT == /*/lib/node_modules ]]; then
  BWPKG=$BWROOT/@bitwarden/cli; update bw
fi
for F in $BREW_FORMULAE; do update brew "brew.$F"; done
NODE_VERSION=
update node
if [[ $MODE == run && ( $ONLY == "  " || $ONLY == *" node "* ) && -n $NODE ]]; then
  last=$ST/node-runtime.alert
  previous=$last; [[ -f $previous ]] || previous=/dev/null
  if timeout -k 2 30 python3 -I -B "$(dirname "$0")/node-runtime.py" "$NODE" "$last" "$NODE_VERSION" 3>>"$LOG" > "$last.new" 2>/dev/null &&
    issues=$(awk -v path="$last" '
      FILENAME==ARGV[1] {old[$0]; next}
      !($0 in old) {if (++n<=5) printf "%s; ", $0}
      END {if (n>5) printf "%d more in %s; ", n-5, path}
    ' "$previous" "$last.new"); then
    [[ -z $issues ]] || say "Node: ${issues}owner: verify images and bindings, fix pins, restart only when idle and approved." config
    mv -f "$last.new" "$last" && rm -f "$last.failed"
  else
    # A failed read must not replace the last known inventory with an empty one.
    [[ -e $last.failed ]] || { say "Node inspection incomplete. Owner: check scan access and $last before retrying." config; touch "$last.failed"; }
  fi
fi
genui
model_releases || once "model discovery failed" "Model discovery failed; check $LOG" config
update cpa cpa 1; update paseo paseo 1; update rustdesk rustdesk 1; update tailscale tailscale 1
reload_idle
if [[ $MODE == run && $# == 0 ]] && ! stopped; then save_skips run; fi
[[ $MODE == run ]] && flush
exit 0
