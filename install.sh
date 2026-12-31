#!/usr/bin/env bash
set -euo pipefail

# nlsh installer / uninstaller (adds ZERO commands to PATH)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ZSHRC="${ZDOTDIR:-$HOME}/.zshrc"
MARKER_BEGIN="# >>> nlsh >>>"
MARKER_END="# <<< nlsh <<<"
SOURCE_LINE="[ -f \"${ROOT_DIR}/shell/init.zsh\" ] && source \"${ROOT_DIR}/shell/init.zsh\""

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "uninstall" ]]; then
  if [[ -f "$ZSHRC" ]]; then
    tmp="$(mktemp)"
    awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" -v s="$ROOT_DIR/shell/init.zsh" '
      $0 == b { skip = 1; next }
      $0 == e { skip = 0; next }
      !skip && index($0, s) == 0 && index($0, "# nlsh (read-only natural-language command helper") == 0 { print }
    ' "$ZSHRC" > "$tmp"
    mv "$tmp" "$ZSHRC"
    echo "Removed nlsh hook from $ZSHRC"
  fi
  echo "Done. Open a new terminal tab (or restart zsh) to take effect."
  exit 0
fi

# 1. Create local config.json from template if missing
if [[ ! -f "${ROOT_DIR}/config.json" && -f "${ROOT_DIR}/config.example.json" ]]; then
  cp "${ROOT_DIR}/config.example.json" "${ROOT_DIR}/config.json"
  echo "Created ${ROOT_DIR}/config.json from config.example.json"
fi

# 2. Ensure executable bits on entrypoints
chmod +x "${ROOT_DIR}/src/daemon.mjs" "${ROOT_DIR}/src/mcp-server.mjs" "${ROOT_DIR}/src/ssh-pty.py"

# 3. Wire single source line into ~/.zshrc idempotently (zero PATH pollution)
touch "$ZSHRC"
if grep -Fq "${ROOT_DIR}/shell/init.zsh" "$ZSHRC"; then
  echo "nlsh is already wired in $ZSHRC"
else
  {
    printf '\n%s\n' "$MARKER_BEGIN"
    printf '%s\n' "$SOURCE_LINE"
    printf '%s\n' "$MARKER_END"
  } >> "$ZSHRC"
  echo "Added nlsh source line to $ZSHRC"
fi

echo ""
echo "Installation complete!"
echo "  Config : ${ROOT_DIR}/config.json"
echo "  Reload : source ${ZSHRC}  (or open a new Terminal.app tab)"
echo "  Remove : ${ROOT_DIR}/install.sh --uninstall"
