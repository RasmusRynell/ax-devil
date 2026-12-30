# Sourced by smoke-packaged.sh after it enters the repository root.
source scripts/test-home.sh

# A path for the app and its tools: C:/... on Windows, unchanged elsewhere.
native() { if [[ $os == win ]]; then cygpath -m "$1"; else echo "$1"; fi; }

# Linux runs through scripts/isolated. Each native group needs its own profile
# before codec setup and the app start, both under that same home.
fresh_home() {
  [[ $os != linux ]] || return 0
  local root
  root="$(mktemp -d "$profiles/home.XXXXXX")" || return
  test_home "$root" "$os"
}

# MSYS job IDs and native Windows process IDs are separate namespaces.
alive() { [[ " $(jobs -pr | tr '\n' ' ') " == *" $pid "* ]]; }
winpid() { cat "/proc/$1/winpid" 2>/dev/null; }
# Windows keeps its existing taskkill tree handling; POSIX uses smoke-process.cjs below.
kill_tree() {
  ((stopped)) && return 0
  alive || return 0
  local native_pid error
  native_pid="$(winpid "$pid")" || native_pid=
  # The job can exit while its mapping is read. Only signal a still-owned job.
  alive || return 0
  if [[ ! $native_pid =~ ^[1-9][0-9]{0,9}$ ]] || ((native_pid > 4294967295)); then
    echo "Missing or invalid Windows PID for smoke job $pid" >&2
    return 1
  fi
  stopped=1
  if ! error=$(taskkill //F //T //PID "$native_pid" 2>&1); then
    echo "taskkill failed: $error" >&2
    return 1
  fi
}

# One launch of the app for one group: its scenarios in order, a fresh home, its own logs. Returns the verdict. The app
# fails a hung scenario by name, with its screenshot, well before the plan's deadline; the kill is only for an app that
# cannot report. The CI step that runs this script has its own, longer cap (see ci.yml).
run_group() {
  local group="$1" names="$2" deadline="$3" seconds=0 expired=0 stopped=0 log
  local result="$logs/result-$group.txt"
  local electron_log
  AX_DEVIL_SMOKE_RESULT="$(native "$result")" || return
  electron_log="$(native "$logs/electron-$group.log")" || return
  export AX_DEVIL_SMOKE_RUN="$names"
  fresh_home || return
  if [[ $os == win && ,$names, == *,export,* ]]; then
    "$dist/win-unpacked/resources/bin/ax-devil.exe" openh264 enable || return
  fi
  if [[ $os == linux ]]; then
    run[1]=--display
    [[ $group != native ]] || run[1]=--window-manager
  fi
  # POSIX launches share the source launcher's exit, pipe and process-group ownership.
  if [[ $os != win ]]; then
    local status=0
    node scripts/smoke-process.cjs "$deadline" "$result" "$names" "${run[@]}" "${flags[@]}" "--log-file=$electron_log" >"$logs/app-$group.log" 2>&1 || status=$?
    cat "$logs/app-$group.log"
    return "$status"
  fi
  # Job control gives the app its own process group, which kill_tree ends as a whole.
  set -m
  "${run[@]}" "${flags[@]}" "--log-file=$electron_log" </dev/null >"$logs/app-$group.log" 2>&1 &
  pid=$!
  set +m

  until [[ -s $result ]] || ((seconds >= deadline)); do
    # An app that ended without a verdict gets one more second for the file to appear.
    if ! alive; then
      sleep 1
      break
    fi
    sleep 1
    seconds=$((seconds + 1))
  done
  # A launch still without a verdict at its deadline has failed for good: a PASS written while it is ended does not count.
  if [[ ! -s $result ]] && ((seconds >= deadline)); then expired=1; fi
  # After the verdict the app quits by itself; what is left is ended.
  for ((n = 0; n < stop_seconds; n++)); do
    alive || break
    sleep 1
  done
  local cleanup_failed=0
  kill_tree || cleanup_failed=1

  for log in "app-$group.log" "electron-$group.log"; do
    echo "--- $log"
    cat "$logs/$log" 2>/dev/null || echo "(none)"
  done
  echo "--- result $group"
  if ((cleanup_failed)); then
    echo "FAIL: cleanup could not be confirmed. The app may still be running." | tee "$result"
    return 1
  elif ((expired)); then
    echo "FAIL: no result after $seconds seconds" | tee "$result"
  elif ((stopped)); then
    echo "FAIL: app required forced stopping after its verdict" | tee "$result"
  elif [[ -s $result ]]; then
    cat "$result"
  else
    echo "FAIL: no result after $seconds seconds" | tee "$result"
  fi
  node scripts/smoke-verdict.cjs "$expired" "$stopped" "$result"
}
