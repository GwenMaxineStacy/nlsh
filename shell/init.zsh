# nlsh — 100% local Zsh integration + pure-local PTY SSH wrapper.
# Source this single file in ~/.zshrc. Adds ZERO commands to PATH
# and NEVER modifies or injects anything onto remote SSH hosts.

if [[ -n "${__NLSH_INITIALIZED:-}" ]]; then
  return 0
fi
typeset -g __NLSH_INITIALIZED=1

typeset -g __NLSH_ROOT="${${(%):-%x}:A:h:h}"
typeset -g __NLSH_RUNTIME_DIR="${NLSH_RUNTIME_DIR:-/tmp/nlsh-${UID}}"
typeset -g __NLSH_SOCKET="${__NLSH_RUNTIME_DIR}/nlshd.sock"
typeset -g __NLSH_LAST_EXIT=0

__nlsh_find_node() {
  if [[ -n "${NLSH_NODE_BIN:-}" && -x "${NLSH_NODE_BIN}" ]]; then
    printf '%s' "${NLSH_NODE_BIN}"
    return 0
  fi
  local cand
  for cand in /opt/homebrew/bin/node /usr/local/bin/node "${commands[node]:-}"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

__nlsh_ensure_daemon() {
  if [[ -S "${__NLSH_SOCKET}" ]] && /usr/bin/curl -sf --max-time 1 --unix-socket "${__NLSH_SOCKET}" http://localhost/health >/dev/null 2>&1; then
    return 0
  fi

  local node_bin
  node_bin="$(__nlsh_find_node)" || return 1

  mkdir -p -m 700 "${__NLSH_RUNTIME_DIR}" 2>/dev/null || true
  NLSH_RUNTIME_DIR="${__NLSH_RUNTIME_DIR}" \
    nohup "${node_bin}" "${__NLSH_ROOT}/src/daemon.mjs" \
    </dev/null >>"${__NLSH_RUNTIME_DIR}/daemon.log" 2>&1 &!

  local i=0
  while (( i < 25 )); do
    if [[ -S "${__NLSH_SOCKET}" ]] && /usr/bin/curl -sf --max-time 1 --unix-socket "${__NLSH_SOCKET}" http://localhost/health >/dev/null 2>&1; then
      return 0
    fi
    /bin/sleep 0.08
    (( i++ ))
  done
  return 1
}

__nlsh_b64() {
  printf '%s' "$1" | /usr/bin/base64 | /usr/bin/tr -d '\r\n'
}

__nlsh_precmd() {
  __NLSH_LAST_EXIT=$?
}
autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd __nlsh_precmd

__nlsh_is_valid_cmd() {
  emulate -L zsh
  local line="$1"
  line="${line#"${line%%[![:space:]]*}"}"
  [[ -z "$line" ]] && return 0
  [[ "$line" == *$'\n'* ]] && return 0

  case "$line" in
    \#*|!*|\(*|\{*|\[*|:*|\;*) return 0 ;;
  esac

  local -a words
  words=(${(z)line})
  local tok="" w
  for w in "${words[@]}"; do
    if [[ "$w" =~ '^[A-Za-z_][A-Za-z0-9_]*=' ]]; then
      continue
    fi
    tok="$w"
    break
  done

  [[ -z "$tok" ]] && return 0

  local unquoted="${(Q)tok}"
  local expanded="$unquoted"
  [[ "$expanded" == "~/"* ]] && expanded="${HOME}/${expanded#~/}"
  if [[ "$expanded" == */* ]]; then
    [[ -x "$expanded" && ! -d "$expanded" ]] && return 0
    [[ -o autocd && -d "$expanded" ]] && return 0
    return 1
  fi

  whence -w -- "$unquoted" >/dev/null 2>&1 && return 0
  [[ -o autocd && -d "$expanded" ]] && return 0
  return 1
}

__nlsh_local_request() {
  local query="$1"
  local cwd_b64 os_b64 user_b64 host_b64 git_b64 hist_b64 entries_b64
  cwd_b64="$(__nlsh_b64 "$PWD")"
  os_b64="$(__nlsh_b64 "$(/usr/bin/uname -srm 2>/dev/null) $(/usr/bin/sw_vers -productVersion 2>/dev/null)")"
  user_b64="$(__nlsh_b64 "${USER:-$(/usr/bin/id -un)}")"
  host_b64="$(__nlsh_b64 "$(/bin/hostname 2>/dev/null)")"
  git_b64="$(__nlsh_b64 "$(/usr/bin/git rev-parse --abbrev-ref HEAD 2>/dev/null || true)")"
  hist_b64="$(__nlsh_b64 "$(fc -ln -8 2>/dev/null)")"
  entries_b64="$(__nlsh_b64 "$(/bin/ls -1A 2>/dev/null | /usr/bin/head -n 40)")"

  /usr/bin/curl -sS -N --max-time 65 \
    --unix-socket "${__NLSH_SOCKET}" \
    -X POST \
    -H "X-NLSH-Cwd-B64: ${cwd_b64}" \
    -H "X-NLSH-Os-B64: ${os_b64}" \
    -H "X-NLSH-Shell: zsh" \
    -H "X-NLSH-User-B64: ${user_b64}" \
    -H "X-NLSH-Host-B64: ${host_b64}" \
    -H "X-NLSH-Git-B64: ${git_b64}" \
    -H "X-NLSH-Last-Exit: ${__NLSH_LAST_EXIT:-0}" \
    -H "X-NLSH-History-B64: ${hist_b64}" \
    -H "X-NLSH-Entries-B64: ${entries_b64}" \
    --data-binary "$query" \
    "http://localhost/translate?format=line" 2>/dev/null
}

if [[ "${widgets[accept-line]:-}" == user:* && "${widgets[accept-line]}" != "user:__nlsh_accept_line" ]]; then
  zle -A accept-line __nlsh_orig_accept_line
else
  zle -A .accept-line __nlsh_orig_accept_line
fi

__nlsh_accept_line() {
  if [[ -n "$PREBUFFER" || -n "${NLSH_DISABLE:-}" ]] || __nlsh_is_valid_cmd "$BUFFER"; then
    zle __nlsh_orig_accept_line
    return
  fi

  if ! __nlsh_ensure_daemon; then
    zle -M "[nlsh] 守护进程启动失败，请检查 ${__NLSH_RUNTIME_DIR}/daemon.log"
    return
  fi

  local query="$BUFFER"
  local cmd="" err="" line=""
  local orig_postdisplay="$POSTDISPLAY"

  POSTDISPLAY=$'\n  … nlsh 只读排查中'
  zle -R

  local fd=0
  {
    exec {fd}< <(__nlsh_local_request "$query")
    while IFS= read -r -u "$fd" line; do
      case "$line" in
        S:*)
          POSTDISPLAY=$'\n  … '"${line#S:}"
          zle -R
          ;;
        C:*)
          cmd="${line#C:}"
          ;;
        E:*)
          err="${line#E:}"
          ;;
      esac
    done
  } always {
    (( fd )) && exec {fd}<&- 2>/dev/null
    POSTDISPLAY="$orig_postdisplay"
    zle -R
  }

  if [[ -n "$cmd" ]]; then
    BUFFER="$cmd"
    CURSOR=${#BUFFER}
  elif [[ -n "$err" ]]; then
    zle -M "[nlsh] $err"
  fi
  zle -R
}

zle -N accept-line __nlsh_accept_line

# ============================================================================
# 100% LOCAL PTY ssh() wrapper — ZERO remote modification, ZERO remote injection.
# For interactive TTY logins with no remote command:
#   Runs local src/ssh-pty.py wrapping vanilla `/usr/bin/ssh` with local-only
#   ControlMaster multiplexing. Remote host sees an untouched standard SSH login.
# ============================================================================
ssh() {
  if [[ -n "${NLSH_SSH_DISABLE:-}" || ! -t 0 || ! -t 1 ]]; then
    command ssh "$@"
    return $?
  fi

  local i=1 argc=$# arg opt
  local dest="" has_cmd=0 skip=0
  local takes_arg="BbcDEeFIiJLlmOoPpQRSWw"
  local no_inject_flags="NfGVOWTsM"

  while (( i <= argc )); do
    arg="${argv[i]}"
    if [[ "$arg" == "--" ]]; then
      (( i++ ))
      break
    elif [[ "$arg" == -* && "$arg" != "-" ]]; then
      local flags="${arg#-}"
      local j=1 flen=${#flags}
      while (( j <= flen )); do
        opt="${flags[j]}"
        if [[ "$no_inject_flags" == *"$opt"* ]]; then
          skip=1
        fi
        if [[ "$takes_arg" == *"$opt"* ]]; then
          if (( j == flen )); then
            (( i++ ))
          fi
          break
        fi
        (( j++ ))
      done
    else
      if [[ -z "$dest" ]]; then
        dest="$arg"
      else
        has_cmd=1
        break
      fi
    fi
    (( i++ ))
  done

  if [[ -z "$dest" ]] && (( i <= argc )); then
    dest="${argv[i]}"
    (( i++ ))
    if (( i <= argc )); then
      has_cmd=1
    fi
  fi

  if (( skip || has_cmd )) || [[ -z "$dest" ]]; then
    command ssh "$@"
    return $?
  fi

  if ! __nlsh_ensure_daemon; then
    command ssh "$@"
    return $?
  fi

  NLSH_SOCKET="${__NLSH_SOCKET}" \
    /usr/bin/python3 "${__NLSH_ROOT}/src/ssh-pty.py" "$@"
}
