#!/usr/bin/env python3
"""
100% local PTY proxy for SSH sessions.

Guarantees ZERO modification and ZERO injection on the remote SSH host:
  - Runs vanilla `/usr/bin/ssh` with client-side ControlMaster multiplexing only.
  - Tracks rendered prompt & edit line locally using an in-memory VT100/UTF-8/CJK screen.
  - Guards against alternate-screen TUIs (vim/less/htop/tmux), REPLs, and no-echo password prompts.
  - Checks unknown command words read-only before forwarding Enter (preventing accidental > or | execution).
  - Streams read-only agent exploration via local nlshd Unix socket and backfills a single line.
"""

import codecs
import errno
import fcntl
import http.client
import json
import os
import posixpath
import pty
import re
import select
import shlex
import signal
import socket
import struct
import subprocess
import sys
import termios
import time
import tty
import unicodedata
import urllib.parse


# Common POSIX/Linux/macOS commands, shell builtins, keywords, and standard aliases
# that pass through in 0ms without any remote RTT.
FAST_VALID_CMDS = frozenset({
    # shell keywords & builtins
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
    'case', 'esac', 'select', 'function', 'time', 'coproc', 'cd', 'pwd', 'pushd', 'popd',
    'dirs', 'echo', 'printf', 'export', 'unset', 'set', 'shopt', 'setopt', 'unsetopt',
    'alias', 'unalias', 'source', '.', 'eval', 'exec', 'exit', 'logout', 'return', 'break',
    'continue', 'shift', 'read', 'local', 'declare', 'typeset', 'readonly', 'let', 'test',
    'true', 'false', 'trap', 'wait', 'jobs', 'fg', 'bg', 'kill', 'ulimit', 'umask', 'hash',
    'type', 'command', 'builtin', 'enable', 'help', 'history', 'fc', 'bind', 'bindkey',
    'compgen', 'complete', 'autoload', 'emulate', 'whence', 'which', 'where', 'whereis',
    # standard coreutils & admin commands
    'ls', 'll', 'la', 'l', 'cls', 'clear', 'reset', 'cat', 'tac', 'nl', 'head', 'tail',
    'less', 'more', 'bat', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'xargs', 'awk', 'gawk',
    'sed', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find', 'fd', 'locate', 'tree',
    'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'ln', 'chmod', 'chown', 'chgrp', 'stat',
    'file', 'du', 'df', 'free', 'lsblk', 'blkid', 'mount', 'umount', 'fdisk', 'parted',
    'tar', 'gzip', 'gunzip', 'zcat', 'bzip2', 'xz', 'zip', 'unzip', '7z', 'rsync', 'scp',
    'sftp', 'ssh', 'ssh-keygen', 'ssh-copy-id', 'ssh-add', 'mosh', 'curl', 'wget', 'http',
    'ping', 'traceroute', 'mtr', 'dig', 'nslookup', 'host', 'whois', 'nc', 'ncat', 'socat',
    'telnet', 'ip', 'ifconfig', 'route', 'ss', 'netstat', 'lsof', 'iptables', 'nft', 'ufw',
    'firewall-cmd', 'tcpdump', 'nmap', 'ps', 'pgrep', 'pkill', 'killall', 'top', 'htop',
    'btop', 'atop', 'iotop', 'vmstat', 'iostat', 'mpstat', 'sar', 'uptime', 'w', 'who',
    'whoami', 'id', 'groups', 'last', 'uname', 'hostname', 'hostnamectl', 'timedatectl',
    'date', 'cal', 'sleep', 'watch', 'timeout', 'nohup', 'nice', 'renice', 'ionice', 'env',
    'printenv', 'sudo', 'su', 'doas', 'passwd', 'useradd', 'usermod', 'userdel', 'groupadd',
    'visudo', 'crontab', 'at', 'systemctl', 'journalctl', 'service', 'chkconfig', 'rc-service',
    'dmesg', 'sysctl', 'lsmod', 'modprobe', 'lspci', 'lsusb', 'lscpu', 'dmidecode', 'reboot',
    'shutdown', 'poweroff', 'halt', 'tmux', 'screen', 'byobu', 'vim', 'vi', 'nvim', 'nano',
    'emacs', 'ed', 'diff', 'patch', 'cmp', 'comm', 'jq', 'yq', 'yq', 'base64', 'md5sum',
    'sha256sum', 'shasum', 'openssl', 'gpg', 'xxd', 'hexdump', 'od', 'strings', 'bc', 'expr',
    'seq', 'yes', 'dirname', 'basename', 'realpath', 'readlink', 'mktemp', 'install', 'split',
    'join', 'paste', 'column', 'fmt', 'fold', 'rev', 'shuf', 'iconv', 'dos2unix', 'man',
    # dev & ops tools
    'git', 'gh', 'svn', 'hg', 'docker', 'docker-compose', 'podman', 'nerdctl', 'kubectl',
    'helm', 'k9s', 'crictl', 'ctr', 'terraform', 'ansible', 'ansible-playbook', 'vagrant',
    'nginx', 'apachectl', 'httpd', 'caddy', 'haproxy', 'redis-cli', 'mysql', 'mariadb',
    'psql', 'sqlite3', 'mongosh', 'mongo', 'python', 'python3', 'pip', 'pip3', 'uv', 'poetry',
    'conda', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'go', 'cargo', 'rustc',
    'gcc', 'g++', 'clang', 'make', 'cmake', 'ninja', 'java', 'javac', 'mvn', 'gradle', 'ruby',
    'gem', 'bundle', 'php', 'composer', 'perl', 'lua', 'R', 'apt', 'apt-get', 'apt-cache',
    'dpkg', 'yum', 'dnf', 'rpm', 'pacman', 'apk', 'zypper', 'brew', 'snap', 'flatpak', 'nix',
    'certbot', 'supervisorctl', 'pm2', 'celery', 'gunicorn', 'uvicorn', 'ffmpeg', 'magick',
    'convert', 'open', 'pbcopy', 'pbpaste', 'launchctl', 'defaults', 'sw_vers', 'mdfind',
})

NON_SHELL_PROMPT_RE = re.compile(
    r'(?:'
    r'\bpassword\b[^:\n]{0,40}:|\bpassphrase\b[^:\n]{0,40}:|enter\s+pin|verification\s+code|otp\s*:|'
    r'continue\s+connecting|\(yes/no|\[y/n\]|\[yes/no\]|'
    r'^\s*(?:>>>|\.\.\.|In\s*\[\d+\]:|sqlite>|mysql>|mariadb>|postgres[=#-]>|'
    r'redis[^>]*>|irb\([^)]*\)|pry\([^)]*\)|node>|lua>|\(gdb\)|\(pdb\)|s?ftp>)\s*$|'
    r'^\s*(?:>|dquote>|quote>|bquote>|cmdsubst>|pipe>|heredoc>|for>|if>|while>|then>|else>)\s*$'
    r')',
    re.IGNORECASE,
)


def char_width(ch):
    if not ch:
        return 0
    if ord(ch) < 32 or ord(ch) == 127:
        return 0
    if unicodedata.combining(ch):
        return 0
    eaw = unicodedata.east_asian_width(ch)
    return 2 if eaw in ('W', 'F') else 1


class VTScreen:
    """Lightweight in-memory VT100/ANSI/UTF-8/CJK screen tracker."""

    def __init__(self, rows=24, cols=80, on_scroll=None):
        self.rows = max(4, rows)
        self.cols = max(10, cols)
        self.on_scroll = on_scroll
        self.grid = [[' '] * self.cols for _ in range(self.rows)]
        self.wrapped = [False] * self.rows
        self.row = 0
        self.col = 0
        self.saved = (0, 0)
        self.in_alt_screen = False
        self.app_cursor = False
        self.mouse_tracking = False
        self.window_title = ''
        self.osc7_cwd = ''
        self.decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
        self._state = 'normal'  # normal | esc | csi | osc | osc_esc | charset
        self._csi_buf = ''
        self._osc_buf = ''

    def resize(self, rows, cols):
        rows = max(4, rows)
        cols = max(10, cols)
        if rows == self.rows and cols == self.cols:
            return
        new_grid = [[' '] * cols for _ in range(rows)]
        new_wrap = [False] * rows
        copy_rows = min(self.rows, rows)
        copy_cols = min(self.cols, cols)
        for r in range(copy_rows):
            new_grid[r][:copy_cols] = self.grid[r][:copy_cols]
            new_wrap[r] = self.wrapped[r]
        self.grid = new_grid
        self.wrapped = new_wrap
        self.rows = rows
        self.cols = cols
        self.row = min(self.row, self.rows - 1)
        self.col = min(self.col, self.cols - 1)

    def _scroll_up(self, count=1):
        for _ in range(count):
            self.grid.pop(0)
            self.grid.append([' '] * self.cols)
            self.wrapped.pop(0)
            self.wrapped.append(False)
            if self.on_scroll:
                self.on_scroll(1)

    def _scroll_down(self, count=1):
        for _ in range(count):
            self.grid.pop()
            self.grid.insert(0, [' '] * self.cols)
            self.wrapped.pop()
            self.wrapped.insert(0, False)

    def _newline(self, soft_wrap=False):
        self.wrapped[self.row] = soft_wrap
        if self.row >= self.rows - 1:
            self._scroll_up(1)
        else:
            self.row += 1

    def _put_char(self, ch):
        w = char_width(ch)
        if w == 0:
            return
        if w == 2 and self.col == self.cols - 1:
            # Wide char doesn't fit on last column -> mark pad cell empty (not space) and wrap
            self.grid[self.row][self.col] = ''
            self.col = 0
            self._newline(soft_wrap=True)
        elif self.col >= self.cols:
            self.col = 0
            self._newline(soft_wrap=True)

        # Clean up split wide char if overwriting its trailing cell
        if self.grid[self.row][self.col] == '' and self.col > 0:
            self.grid[self.row][self.col - 1] = ' '

        self.grid[self.row][self.col] = ch
        if w == 2:
            if self.col + 1 < self.cols:
                self.grid[self.row][self.col + 1] = ''
            self.col += 2
        else:
            if self.col + 1 < self.cols and self.grid[self.row][self.col + 1] == '':
                self.grid[self.row][self.col + 1] = ' '
            self.col += 1

    def _handle_osc(self, content):
        if ';' not in content:
            return
        code, payload = content.split(';', 1)
        if code in ('0', '2'):
            self.window_title = payload.strip()
        elif code == '7':
            # file://hostname/path/to/dir
            try:
                parsed = urllib.parse.urlparse(payload.strip())
                if parsed.scheme == 'file' and parsed.path:
                    self.osc7_cwd = urllib.parse.unquote(parsed.path)
            except Exception:
                pass

    def _handle_csi(self, seq, final):
        private = seq.startswith('?')
        body = seq[1:] if private else seq
        # Strip intermediate characters like '>' or '!'
        body = re.sub(r'[^0-9;]', '', body)
        raw_params = body.split(';') if body else []
        params = [int(p) if p.isdigit() else 0 for p in raw_params]

        def p1(default=1):
            return params[0] if params and params[0] > 0 else default

        def p0(default=0):
            return params[0] if params else default

        if private:
            if final in ('h', 'l'):
                enabled = (final == 'h')
                for p in params:
                    if p in (1049, 47, 1047):
                        self.in_alt_screen = enabled
                        if not enabled:
                            # Reset soft wrap flags when returning from alt screen
                            self.wrapped = [False] * self.rows
                    elif p == 1:
                        self.app_cursor = enabled
                    elif p in (1000, 1002, 1003, 1006):
                        self.mouse_tracking = enabled
            return

        if final == 'A':
            self.row = max(0, self.row - p1(1))
        elif final == 'B':
            self.row = min(self.rows - 1, self.row + p1(1))
        elif final == 'C':
            self.col = min(self.cols - 1, self.col + p1(1))
        elif final == 'D':
            self.col = max(0, self.col - p1(1))
        elif final == 'E':
            self.row = min(self.rows - 1, self.row + p1(1))
            self.col = 0
        elif final == 'F':
            self.row = max(0, self.row - p1(1))
            self.col = 0
        elif final == 'G':
            self.col = max(0, min(self.cols - 1, p1(1) - 1))
        elif final in ('H', 'f'):
            r = (params[0] if len(params) >= 1 and params[0] > 0 else 1) - 1
            c = (params[1] if len(params) >= 2 and params[1] > 0 else 1) - 1
            self.row = max(0, min(self.rows - 1, r))
            self.col = max(0, min(self.cols - 1, c))
        elif final == 'J':
            mode = p0(0)
            if mode == 0:
                for c in range(self.col, self.cols):
                    self.grid[self.row][c] = ' '
                for r in range(self.row + 1, self.rows):
                    self.grid[r] = [' '] * self.cols
                    self.wrapped[r] = False
            elif mode == 1:
                for r in range(0, self.row):
                    self.grid[r] = [' '] * self.cols
                    self.wrapped[r] = False
                for c in range(0, min(self.col + 1, self.cols)):
                    self.grid[self.row][c] = ' '
            elif mode in (2, 3):
                self.grid = [[' '] * self.cols for _ in range(self.rows)]
                self.wrapped = [False] * self.rows
        elif final == 'K':
            mode = p0(0)
            if mode == 0:
                for c in range(min(self.col, self.cols), self.cols):
                    self.grid[self.row][c] = ' '
                self.wrapped[self.row] = False
            elif mode == 1:
                for c in range(0, min(self.col + 1, self.cols)):
                    self.grid[self.row][c] = ' '
            elif mode == 2:
                self.grid[self.row] = [' '] * self.cols
                self.wrapped[self.row] = False
        elif final == 'P':
            n = p1(1)
            row = self.grid[self.row]
            c = min(self.col, self.cols)
            self.grid[self.row] = row[:c] + row[c + n:] + [' '] * min(n, self.cols - c)
            self.grid[self.row] = self.grid[self.row][:self.cols]
        elif final == '@':
            n = p1(1)
            row = self.grid[self.row]
            c = min(self.col, self.cols)
            self.grid[self.row] = (row[:c] + [' '] * n + row[c:])[:self.cols]
        elif final == 'X':
            n = p1(1)
            for c in range(self.col, min(self.cols, self.col + n)):
                self.grid[self.row][c] = ' '
        elif final == 'S':
            self._scroll_up(p1(1))
        elif final == 'T':
            self._scroll_down(p1(1))
        elif final == 's':
            self.saved = (self.row, self.col)
        elif final == 'u':
            self.row, self.col = self.saved

    def feed(self, data):
        text = self.decoder.decode(data, final=False) if isinstance(data, (bytes, bytearray)) else str(data)
        for ch in text:
            if self._state == 'normal':
                if ch == '\x1b':
                    self._state = 'esc'
                elif ch == '\r':
                    self.col = 0
                elif ch == '\n':
                    self._newline(soft_wrap=False)
                elif ch == '\b':
                    if self.col > 0:
                        self.col -= 1
                elif ch == '\t':
                    nxt = ((self.col // 8) + 1) * 8
                    self.col = min(self.cols - 1, nxt)
                elif ch == '\x07':
                    pass
                else:
                    self._put_char(ch)
            elif self._state == 'esc':
                if ch == '[':
                    self._state = 'csi'
                    self._csi_buf = ''
                elif ch == ']':
                    self._state = 'osc'
                    self._osc_buf = ''
                elif ch in ('(', ')', '*', '+'):
                    self._state = 'charset'
                elif ch == '7':
                    self.saved = (self.row, self.col)
                    self._state = 'normal'
                elif ch == '8':
                    self.row, self.col = self.saved
                    self._state = 'normal'
                elif ch == 'M':
                    if self.row == 0:
                        self._scroll_down(1)
                    else:
                        self.row -= 1
                    self._state = 'normal'
                elif ch == 'c':
                    self.grid = [[' '] * self.cols for _ in range(self.rows)]
                    self.wrapped = [False] * self.rows
                    self.row = 0
                    self.col = 0
                    self._state = 'normal'
                else:
                    self._state = 'normal'
            elif self._state == 'charset':
                self._state = 'normal'
            elif self._state == 'csi':
                if '@' <= ch <= '~':
                    self._handle_csi(self._csi_buf, ch)
                    self._state = 'normal'
                else:
                    if len(self._csi_buf) < 64:
                        self._csi_buf += ch
            elif self._state == 'osc':
                if ch == '\x07':
                    self._handle_osc(self._osc_buf)
                    self._state = 'normal'
                elif ch == '\x1b':
                    self._state = 'osc_esc'
                else:
                    if len(self._osc_buf) < 512:
                        self._osc_buf += ch
            elif self._state == 'osc_esc':
                if ch == '\\':
                    self._handle_osc(self._osc_buf)
                self._state = 'normal'

    def row_text(self, r):
        if r < 0 or r >= self.rows:
            return ''
        return ''.join(c for c in self.grid[r] if c != '').rstrip()

    def line_prefix(self, r, c):
        if r < 0 or r >= self.rows:
            return ''
        limit = max(0, min(c, self.cols))
        return ''.join(ch for ch in self.grid[r][:limit] if ch != '')

    def extract_from(self, start_row, start_col):
        if start_row < 0 or start_row >= self.rows:
            return ''
        end_row = max(start_row, self.row)
        # Also include soft-wrapped continuation rows below cursor (if user moved cursor left!)
        while end_row + 1 < self.rows and self.wrapped[end_row]:
            end_row += 1

        parts = []
        for r in range(start_row, end_row + 1):
            c0 = start_col if r == start_row else 0
            seg = ''.join(ch for ch in self.grid[r][c0:] if ch != '')
            if r < end_row:
                parts.append(seg)
            else:
                parts.append(seg.rstrip())
        return ''.join(parts).strip()

    def screen_tail(self, max_lines=24):
        lines = []
        for r in range(self.rows):
            txt = self.row_text(r)
            if txt:
                lines.append(txt)
        return '\n'.join(lines[-max_lines:])


def is_non_shell_prompt(prompt_prefix):
    if not prompt_prefix:
        return False
    return bool(NON_SHELL_PROMPT_RE.search(prompt_prefix))


def extract_first_command_token(line):
    """
    Returns (should_passthrough, token).
    should_passthrough=True means empty, comment, syntax starter, or VAR=val only.
    """
    s = (line or '').strip()
    if not s or '\n' in s:
        return True, ''
    if s[0] in '#!({[:;':
        return True, ''

    try:
        tokens = shlex.split(s, comments=False, posix=True)
    except ValueError:
        tokens = s.split()

    for tok in tokens:
        if re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', tok):
            continue
        return False, tok

    return True, ''


def parse_cwd_from_text(text):
    """Best-effort extraction of an absolute or ~ path from window title or shell prompt."""
    if not text:
        return ''
    # e.g. "ubuntu@prod: /etc/nginx" or "root@host:/var/log# " or "user@host:~/app$ "
    m = re.search(r':\s*((?:/|~(?:/[^\s#$%>]*)?)[^\s#$%>]*)', text)
    if m:
        return m.group(1).rstrip(']:')
    # e.g. "~/projects/app $ "
    m2 = re.search(r'(?:^|\s)((?:/|~/)[A-Za-z0-9_./@-]+)\s*[#$%>»➜]\s*$', text)
    if m2:
        return m2.group(1)
    return ''


def update_tracked_cwd(current_cwd, cmd_line):
    """Tracks simple `cd <target>` commands locally without querying remote."""
    s = (cmd_line or '').strip()
    if not s:
        return current_cwd
    # Only handle straightforward cd at start (no && / ; chaining complexity)
    if any(op in s for op in ('&&', '||', ';', '|', '`', '$(')):
        return current_cwd
    try:
        parts = shlex.split(s)
    except ValueError:
        return current_cwd
    if not parts or parts[0] != 'cd':
        return current_cwd
    if len(parts) == 1:
        return '~'
    target = parts[1]
    if target == '-':
        return current_cwd
    if target == '~' or target.startswith('~/') or target.startswith('/'):
        return posixpath.normpath(target) if target.startswith('/') else target
    base = current_cwd or '~'
    if base.startswith('/'):
        return posixpath.normpath(posixpath.join(base, target))
    if base == '~':
        joined = posixpath.normpath(target)
        return '~' if joined == '.' else f'~/{joined}'
    if base.startswith('~/'):
        sub = posixpath.normpath(posixpath.join(base[2:], target))
        if sub == '.':
            return '~'
        if not sub.startswith('..'):
            return f'~/{sub}'
    return current_cwd


def parse_ssh_destination(ssh_args):
    takes_arg = set('BbcDEeFIiJLlmOoPpQRSWw')
    i = 0
    n = len(ssh_args)
    while i < n:
        arg = ssh_args[i]
        if arg == '--':
            i += 1
            if i < n:
                return ssh_args[i]
            return ''
        if arg.startswith('-') and arg != '-':
            flags = arg[1:]
            for idx, ch in enumerate(flags):
                if ch in takes_arg:
                    if idx == len(flags) - 1:
                        i += 1
                    break
        else:
            return arg
        i += 1
    return ''


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, timeout=65):
        super().__init__('localhost', timeout=timeout)
        self.socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self.socket_path)
        self.sock = sock


def daemon_json(socket_path, method, req_path, payload=None, timeout=3):
    conn = UnixHTTPConnection(socket_path, timeout=timeout)
    try:
        body = json.dumps(payload).encode('utf-8') if payload is not None else b''
        headers = {'Content-Type': 'application/json'} if payload is not None else {}
        conn.request(method, req_path, body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read().decode('utf-8', errors='replace')
        return resp.status, json.loads(data) if data.strip() else {}
    finally:
        conn.close()


class LocalSshPtyProxy:
    def __init__(self, socket_path, ssh_args, ssh_bin='/usr/bin/ssh'):
        self.socket_path = socket_path
        self.ssh_args = ssh_args
        self.ssh_bin = ssh_bin
        self.ssh_target = parse_ssh_destination(ssh_args)
        self.sid = ''
        self.ctl_path = ''
        self.master_fd = -1
        self.child_pid = -1
        self.editing = False
        self.edit_start = (0, 0)
        self.prompt_prefix = ''
        self.tracked_cwd = '~'
        self.recent_history = []
        self.valid_cmd_cache = set()
        self.aliases_loaded = False
        self.status_visible = False

        rows, cols = self._get_tty_size()
        self.vt = VTScreen(rows=rows, cols=cols, on_scroll=self._on_vt_scroll)

    def _get_tty_size(self):
        try:
            packed = fcntl.ioctl(sys.stdin.fileno(), termios.TIOCGWINSZ, b'\x00' * 8)
            rows, cols, _, _ = struct.unpack('HHHH', packed)
            return (rows or 24, cols or 80)
        except Exception:
            return (24, 80)

    def _sync_winsize(self):
        try:
            packed = fcntl.ioctl(sys.stdin.fileno(), termios.TIOCGWINSZ, b'\x00' * 8)
            rows, cols, _, _ = struct.unpack('HHHH', packed)
            if self.master_fd >= 0:
                fcntl.ioctl(self.master_fd, termios.TIOCSWINSZ, packed)
            self.vt.resize(rows or 24, cols or 80)
        except Exception:
            pass

    def _on_vt_scroll(self, lines):
        if self.editing:
            r, c = self.edit_start
            self.edit_start = (max(0, r - lines), c)

    def _write_local(self, data):
        if isinstance(data, str):
            data = data.encode('utf-8')
        view = memoryview(data)
        total = 0
        while total < len(view):
            try:
                written = os.write(sys.stdout.fileno(), view[total:])
                total += written
            except OSError as e:
                if e.errno in (errno.EAGAIN, errno.EINTR):
                    continue
                break

    def _write_master(self, data):
        if isinstance(data, str):
            data = data.encode('utf-8')
        view = memoryview(data)
        total = 0
        while total < len(view):
            try:
                written = os.write(self.master_fd, view[total:])
                total += written
            except OSError as e:
                if e.errno in (errno.EAGAIN, errno.EINTR):
                    continue
                break

    def _show_dim_status(self, text):
        clean = str(text or '').replace('\r', ' ').replace('\n', ' ')
        # Keep status line concise so it never wraps
        max_len = max(20, self.vt.cols - 8)
        if len(clean) > max_len:
            clean = clean[:max_len - 1] + '…'
        # If cursor is on the very last row, scroll once in sync with VT so the
        # dim status sits on the bottom row without desyncing cursor coordinates.
        if self.vt.row >= self.vt.rows - 1:
            col1 = self.vt.col + 1
            seq = f'\n\r\x1b[2K\x1b[2m  … {clean}\x1b[0m\x1b[1A\x1b[{col1}G'
            self._write_local(seq)
            self.vt._scroll_up(1)
            self.vt.row = max(0, self.vt.rows - 2)
        else:
            seq = f'\x1b7\n\r\x1b[2K\x1b[2m  … {clean}\x1b[0m\x1b8'
            self._write_local(seq)
        self.status_visible = True

    def _clear_dim_status(self):
        if not self.status_visible:
            return
        self._write_local('\x1b7\n\r\x1b[2K\x1b8')
        self.status_visible = False

    def _control_socket_ready(self):
        return bool(self.ctl_path and os.path.exists(self.ctl_path))

    def _run_ro_ctl(self, remote_sh, timeout=1.8):
        if not self._control_socket_ready():
            return None
        try:
            proc = subprocess.run(
                [
                    self.ssh_bin,
                    '-S', self.ctl_path,
                    '-o', 'ControlMaster=no',
                    '-o', 'BatchMode=yes',
                    '-o', 'ConnectTimeout=2',
                    '-T',
                    self.ssh_target or 'nlsh-ctl',
                    remote_sh,
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
                check=False,
            )
            return proc.returncode, proc.stdout.decode('utf-8', errors='replace')
        except Exception:
            return None

    def _load_remote_aliases_once(self):
        if self.aliases_loaded or not self._control_socket_ready():
            return
        self.aliases_loaded = True
        # Strictly read-only scan of common remote rc files for alias/function names
        sh = (
            "for f in ~/.bashrc ~/.bash_aliases ~/.zshrc ~/.profile; do "
            "[ -r \"$f\" ] && grep -E '^[[:space:]]*(alias[[:space:]]+[A-Za-z0-9_.-]+=|[A-Za-z_][A-Za-z0-9_]*[[:space:]]*\\(\\))' \"$f\" 2>/dev/null; "
            "done | head -n 200"
        )
        res = self._run_ro_ctl(sh, timeout=1.8)
        if not res:
            return
        _, out = res
        for line in out.splitlines():
            m_alias = re.match(r'^\s*alias\s+([A-Za-z0-9_.-]+)=', line)
            if m_alias:
                self.valid_cmd_cache.add(m_alias.group(1))
                continue
            m_fn = re.match(r'^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\)', line)
            if m_fn:
                self.valid_cmd_cache.add(m_fn.group(1))

    def _is_remote_command_valid(self, cmd_line):
        passthrough, tok = extract_first_command_token(cmd_line)
        if passthrough or not tok:
            return True

        # Non-ASCII first token without path separator (e.g. Chinese natural language): 0ms intercept!
        if any(ord(ch) > 127 for ch in tok) and '/' not in tok:
            return False

        if tok in FAST_VALID_CMDS or tok in self.valid_cmd_cache:
            return True

        # If ControlMaster isn't up yet (e.g. still logging in), never intercept!
        if not self._control_socket_ready():
            return True

        self._load_remote_aliases_once()
        if tok in self.valid_cmd_cache:
            return True

        quoted = shlex.quote(tok)
        if '/' in tok:
            if tok.startswith('~/'):
                sub = shlex.quote(tok[2:])
                check = f'[ -x "$HOME/"{sub} ] && [ ! -d "$HOME/"{sub} ]'
            elif tok.startswith('/'):
                check = f'[ -x {quoted} ] && [ ! -d {quoted} ]'
            else:
                cwd_now = self._current_remote_cwd()
                if cwd_now.startswith('/'):
                    check = f'cd {shlex.quote(cwd_now)} 2>/dev/null && [ -x {quoted} ] && [ ! -d {quoted} ]'
                else:
                    check = f'[ -x {quoted} ] && [ ! -d {quoted} ]'
        else:
            check = f'command -v -- {quoted} >/dev/null 2>&1'

        res = self._run_ro_ctl(check, timeout=1.5)
        if res is None:
            # Fail-open if probe failed/timed out
            return True
        rc, _ = res
        if rc == 0:
            if '/' not in tok:
                self.valid_cmd_cache.add(tok)
            return True
        return False

    def _current_remote_cwd(self):
        if self.vt.osc7_cwd:
            return self.vt.osc7_cwd
        from_prompt = parse_cwd_from_text(self.prompt_prefix)
        if from_prompt:
            return from_prompt
        from_title = parse_cwd_from_text(self.vt.window_title)
        if from_title:
            return from_title
        return self.tracked_cwd or '~'

    def _drain_master(self, total_ms=120, idle_ms=25):
        deadline = time.monotonic() + (total_ms / 1000.0)
        last_data = time.monotonic()
        while True:
            now = time.monotonic()
            if now >= deadline:
                break
            wait = min(idle_ms / 1000.0, deadline - now)
            rlist, _, _ = select.select([self.master_fd], [], [], max(0.005, wait))
            if not rlist:
                if (time.monotonic() - last_data) * 1000.0 >= idle_ms:
                    break
                continue
            try:
                chunk = os.read(self.master_fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            self.vt.feed(chunk)
            self._write_local(chunk)
            last_data = time.monotonic()

    def _translate_and_backfill(self, query):
        cwd = self._current_remote_cwd()
        payload = {
            'mode': 'ssh',
            'session_id': self.sid,
            'ctl_path': self.ctl_path,
            'ssh_target': self.ssh_target,
            'host': self.ssh_target,
            'query': query,
            'cwd': cwd,
            'recent_history': self.recent_history[-8:],
            'screen_tail': self.vt.screen_tail(24),
        }

        self._show_dim_status('nlsh SSH 只读排查中')

        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(65)
        cmd = ''
        err = ''
        cancelled = False

        try:
            sock.connect(self.socket_path)
            body = json.dumps(payload).encode('utf-8')
            req = (
                b'POST /translate?format=line HTTP/1.1\r\n'
                b'Host: localhost\r\n'
                b'Content-Type: application/json\r\n'
                b'Connection: close\r\n'
                + f'Content-Length: {len(body)}\r\n\r\n'.encode('ascii')
                + body
            )
            sock.sendall(req)

            buf = b''
            in_body = False
            stdin_fd = sys.stdin.fileno()

            while True:
                rlist, _, _ = select.select([sock, stdin_fd], [], [], 0.25)
                if stdin_fd in rlist:
                    try:
                        k = os.read(stdin_fd, 64)
                    except OSError:
                        k = b''
                    if b'\x03' in k:
                        cancelled = True
                        break
                if sock in rlist:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                    if not in_body:
                        sep = buf.find(b'\r\n\r\n')
                        if sep == -1:
                            continue
                        buf = buf[sep + 4:]
                        in_body = True
                    while b'\n' in buf:
                        raw_line, buf = buf.split(b'\n', 1)
                        line = raw_line.decode('utf-8', errors='replace').rstrip('\r')
                        if line.startswith('S:'):
                            self._show_dim_status(line[2:])
                        elif line.startswith('C:'):
                            cmd = line[2:]
                        elif line.startswith('E:'):
                            err = line[2:]
        except Exception as exc:
            err = f'本机守护进程通信失败: {exc}'
        finally:
            try:
                sock.close()
            except Exception:
                pass

        self._clear_dim_status()

        if cancelled:
            return

        if cmd:
            # Erase remote shell's current input line (Ctrl-E then Ctrl-U works in Bash & Zsh)
            self._write_master(b'\x05\x15')
            self._drain_master(total_ms=150, idle_ms=25)
            # Re-anchor edit start at clean prompt, then type single-line command (NO Enter!)
            self.edit_start = (self.vt.row, self.vt.col)
            self.prompt_prefix = self.vt.line_prefix(self.vt.row, self.vt.col)
            self.editing = True
            self._write_master(cmd.encode('utf-8'))
            self._drain_master(total_ms=120, idle_ms=20)
        elif err:
            self._show_dim_status(f'[nlsh] {err}')

    def _handle_enter(self):
        # Never intercept inside alt-screen TUIs, interactive apps, or when not actively editing
        if (
            self.vt.in_alt_screen
            or self.vt.app_cursor
            or self.vt.mouse_tracking
            or not self.editing
            or is_non_shell_prompt(self.prompt_prefix)
        ):
            self.editing = False
            self._write_master(b'\r')
            return

        cmd_text = self.vt.extract_from(*self.edit_start)
        # Empty text when user typed keys => remote has ECHO off (password prompt!)
        if not cmd_text or len(cmd_text) > 1000:
            self.editing = False
            self._write_master(b'\r')
            return

        if self._is_remote_command_valid(cmd_text):
            self.recent_history.append(cmd_text)
            if len(self.recent_history) > 20:
                self.recent_history = self.recent_history[-20:]
            self.tracked_cwd = update_tracked_cwd(self._current_remote_cwd(), cmd_text)
            self.editing = False
            self._write_master(b'\r')
            return

        # Natural language detected! Intercept BEFORE remote shell executes anything.
        self._translate_and_backfill(cmd_text)

    def _handle_tab(self):
        if (
            self.vt.in_alt_screen
            or self.vt.app_cursor
            or self.vt.mouse_tracking
            or not self.editing
            or is_non_shell_prompt(self.prompt_prefix)
        ):
            self._write_master(b'\t')
            return

        cmd_text = self.vt.extract_from(*self.edit_start)
        if not cmd_text or len(cmd_text) > 1000:
            self._write_master(b'\t')
            return

        passthrough, tok = extract_first_command_token(cmd_text)
        if passthrough or not tok:
            self._write_master(b'\t')
            return

        # Single ASCII token or path prefix (e.g. "dock", "sys", "./dep") -> let remote Tab complete it
        stripped = cmd_text.strip()
        is_single_token = not any(ch.isspace() for ch in stripped)
        is_ascii = all(ord(ch) <= 127 for ch in tok)
        if is_single_token and (is_ascii or '/' in tok):
            self._write_master(b'\t')
            return

        # Valid command (e.g. "cd /etc/ng", "git ch") -> let remote Tab complete arguments/paths
        if self._is_remote_command_valid(cmd_text):
            self._write_master(b'\t')
            return

        # Natural language detected on Tab -> translate & backfill single-line command!
        self._translate_and_backfill(cmd_text)

    def _handle_user_input(self, data):
        if self.status_visible:
            self._clear_dim_status()

        # Pass straight through inside full-screen TUIs
        if self.vt.in_alt_screen or self.vt.app_cursor or self.vt.mouse_tracking:
            self._write_master(data)
            return

        # Enter or Tab: smart interception for natural language
        if data in (b'\r', b'\n'):
            self._handle_enter()
            return

        if data == b'\t':
            self._handle_tab()
            return

        # Ctrl-C, Ctrl-D, or Ctrl-L cancels/resets current edit tracking
        if b'\x03' in data or b'\x04' in data or b'\x0c' in data:
            self.editing = False
            self._write_master(data)
            return

        # If chunk contains embedded Enter (e.g. multi-line paste), don't intercept
        if b'\r' in data or b'\n' in data:
            self.editing = False
            self._write_master(data)
            return

        # First keystroke at a resting prompt: anchor edit_start right after prompt
        if not self.editing:
            self.edit_start = (self.vt.row, self.vt.col)
            self.prompt_prefix = self.vt.line_prefix(self.vt.row, self.vt.col)
            self.editing = True

        self._write_master(data)

    def run(self):
        # Register local ControlMaster session with nlshd (purely local metadata)
        try:
            status, reg = daemon_json(
                self.socket_path,
                'POST',
                '/ssh/register',
                {'ssh_target': self.ssh_target},
                timeout=3,
            )
            if status == 200 and reg.get('passthrough'):
                os.execv(self.ssh_bin, [self.ssh_bin, *self.ssh_args])
            if status == 200 and reg.get('sid') and reg.get('ctl_path'):
                self.sid = reg['sid']
                self.ctl_path = reg['ctl_path']
        except Exception:
            # Daemon unavailable: fall back seamlessly to plain ssh
            os.execv(self.ssh_bin, [self.ssh_bin, *self.ssh_args])

        ssh_cmd = [self.ssh_bin]
        if self.ctl_path and not os.environ.get('NLSH_SSH_NO_CTL_FLAGS'):
            ssh_cmd.extend([
                '-o', 'ControlMaster=auto',
                '-o', f'ControlPath={self.ctl_path}',
                '-o', 'ControlPersist=10',
            ])
        ssh_cmd.extend(self.ssh_args)

        stdin_fd = sys.stdin.fileno()
        old_tty = termios.tcgetattr(stdin_fd)
        exit_code = 0

        try:
            pid, master_fd = pty.fork()
            if pid == 0:
                os.execv(self.ssh_bin, ssh_cmd)

            self.child_pid = pid
            self.master_fd = master_fd
            self._sync_winsize()

            def on_winch(_signum, _frame):
                self._sync_winsize()

            signal.signal(signal.SIGWINCH, on_winch)
            tty.setraw(stdin_fd)

            reaped_status = None
            while True:
                try:
                    rlist, _, _ = select.select([stdin_fd, master_fd], [], [], 0.15)
                except InterruptedError:
                    continue

                if master_fd in rlist:
                    try:
                        out = os.read(master_fd, 8192)
                    except OSError:
                        break
                    if not out:
                        break
                    if self.status_visible:
                        self._clear_dim_status()
                    self.vt.feed(out)
                    self._write_local(out)

                if stdin_fd in rlist:
                    try:
                        inp = os.read(stdin_fd, 4096)
                    except OSError:
                        break
                    if not inp:
                        break
                    self._handle_user_input(inp)

                # On macOS (BSD PTYs), select() may not mark master_fd readable on slave EOF
                # after the child exits; reap non-blockingly and drain any remaining bytes.
                if master_fd not in rlist:
                    try:
                        wpid, wstatus = os.waitpid(pid, os.WNOHANG)
                    except ChildProcessError:
                        break
                    if wpid == pid:
                        reaped_status = wstatus
                        self._drain_master(total_ms=80, idle_ms=20)
                        break

            if reaped_status is None:
                _, reaped_status = os.waitpid(pid, 0)
            if os.WIFEXITED(reaped_status):
                exit_code = os.WEXITSTATUS(reaped_status)
            elif os.WIFSIGNALED(reaped_status):
                exit_code = 128 + os.WTERMSIG(reaped_status)
        finally:
            try:
                termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_tty)
            except Exception:
                pass
            if self.master_fd >= 0:
                try:
                    os.close(self.master_fd)
                except Exception:
                    pass
            if self.sid:
                try:
                    daemon_json(self.socket_path, 'DELETE', f'/ssh/unregister?sid={self.sid}', timeout=2)
                except Exception:
                    pass
            if self.ctl_path and os.path.exists(self.ctl_path) and not os.environ.get('NLSH_SSH_NO_CTL_FLAGS'):
                try:
                    subprocess.run(
                        [self.ssh_bin, '-O', 'exit', '-S', self.ctl_path, self.ssh_target or '_'],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=2,
                        check=False,
                    )
                except Exception:
                    pass
                try:
                    os.unlink(self.ctl_path)
                except OSError:
                    pass

        return exit_code


def main():
    socket_path = os.environ.get('NLSH_SOCKET', '')
    ssh_bin = os.environ.get('NLSH_SSH_BIN', '/usr/bin/ssh')
    ssh_args = sys.argv[1:]
    if not socket_path:
        os.execv(ssh_bin, [ssh_bin, *ssh_args])
    proxy = LocalSshPtyProxy(socket_path=socket_path, ssh_args=ssh_args, ssh_bin=ssh_bin)
    sys.exit(proxy.run())


if __name__ == '__main__':
    main()
