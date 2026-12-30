# Shared by scripts/isolated and native packaged smoke launches. The latter run
# inside an if, where Bash ignores errexit, so each setup failure must propagate.
test_home() {
  local root="$1" platform="$2"
  mkdir -p "$root"/{home,config/ax-devil,data,cache,state,runtime} || return
  chmod 700 "$root/runtime" || return
  # Never probe the runner's network. A first run otherwise scans its /24.
  printf '{"version": 1, "settings": {"scan.on_startup": false}}\n' >"$root/config/ax-devil/settings.json" || return
  export HOME="$root/home" XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data"
  export XDG_CACHE_HOME="$root/cache" XDG_STATE_HOME="$root/state" XDG_RUNTIME_DIR="$root/runtime"
  if [[ $platform == Windows_NT || $platform == win ]]; then
    # Native tools also read the Windows profile. This does not isolate a Windows desktop.
    mkdir -p "$HOME"/AppData/{Roaming,Local} || return
    export USERPROFILE APPDATA LOCALAPPDATA
    USERPROFILE="$(cygpath -w "$HOME")" || return
    APPDATA="$USERPROFILE\AppData\Roaming"
    LOCALAPPDATA="$USERPROFILE\AppData\Local"
  fi
  # The live form looks up the configured camera as soon as it opens. The
  # separate real-camera suite still needs the operator's environment.
  if [[ -n ${AX_DEVIL_SMOKE_RUN:-} ]]; then
    unset AX_DEVIL_TARGET_ADDR AX_DEVIL_TARGET_USER AX_DEVIL_TARGET_PASS
    unset AX_DEVIL_MQTT_BROKER_ADDR AX_DEVIL_MQTT_BROKER_USER AX_DEVIL_MQTT_BROKER_PASS
  fi
}
