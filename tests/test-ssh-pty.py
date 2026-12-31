#!/usr/bin/env python3
"""
Unit + Real PTY End-to-End tests for 100% local src/ssh-pty.py:
  - VTScreen CJK width, line wrapping, bottom scroll, alt-screen, OSC 7 / OSC 0 CWD
  - Password/REPL prompt guard & no-echo empty-slice guard
  - Real PTY test: runs src/ssh-pty.py wrapping an interactive zsh shell against a live nlshd
    + mock CLI, verifying valid command passthrough, natural language interception WITHOUT
    remote execution, single-line backfill, and user Enter execution!
"""

import importlib.util
import json
import os
import pty
import select
import shutil
import subprocess
import sys
import tempfile
import time

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SSH_PTY_PATH = os.path.join(PROJECT_ROOT, 'src', 'ssh-pty.py')

spec = importlib.util.spec_from_file_location('ssh_pty', SSH_PTY_PATH)
ssh_pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ssh_pty)


def test_vt_screen_and_guards():
    scrolls = []
    vt = ssh_pty.VTScreen(rows=6, cols=24, on_scroll=lambda n: scrolls.append(n))
    vt.feed('ubuntu@prod:~$ ')
    start = (vt.row, vt.col)
    assert start == (0, 15), f'Expected (0,15), got {start}'

    # Type Chinese text that wraps across rows
    vt.feed('把当前目录最大的五个文件找出来')
    extracted = vt.extract_from(*start)
    assert extracted == '把当前目录最大的五个文件找出来', f'Got: {extracted!r}'

    # OSC 7 & OSC 0 CWD parsing
    vt.feed('\x1b]7;file://prod/etc/nginx/conf.d\x07')
    assert vt.osc7_cwd == '/etc/nginx/conf.d'
    vt.feed('\x1b]0;ubuntu@prod: /var/log\x07')
    assert ssh_pty.parse_cwd_from_text(vt.window_title) == '/var/log'

    # Alt-screen detection
    vt.feed('\x1b[?1049h')
    assert vt.in_alt_screen is True
    vt.feed('\x1b[?1049l')
    assert vt.in_alt_screen is False

    # Password / REPL prompt guards
    assert ssh_pty.is_non_shell_prompt('[sudo] password for ubuntu: ') is True
    assert ssh_pty.is_non_shell_prompt('Are you sure you want to continue connecting (yes/no/[fingerprint])? ') is True
    assert ssh_pty.is_non_shell_prompt('>>> ') is True
    assert ssh_pty.is_non_shell_prompt('mysql> ') is True
    assert ssh_pty.is_non_shell_prompt('ubuntu@prod:/var/log$ ') is False

    # First command token extraction
    assert ssh_pty.extract_first_command_token('FOO=1 BAR="a b" git status') == (False, 'git')
    assert ssh_pty.extract_first_command_token('FOO=1') == (True, '')
    assert ssh_pty.extract_first_command_token('# comment') == (True, '')
    assert ssh_pty.extract_first_command_token('把日志列出来 > out.txt') == (False, '把日志列出来')

    # Local cd tracking
    assert ssh_pty.update_tracked_cwd('/var/log', 'cd nginx') == '/var/log/nginx'
    assert ssh_pty.update_tracked_cwd('/var/log/nginx', 'cd ..') == '/var/log'
    assert ssh_pty.update_tracked_cwd('~', 'cd projects/app') == '~/projects/app'
    assert ssh_pty.update_tracked_cwd('/etc', 'cd') == '~'

    print('  PASS  VTScreen CJK wrap, OSC 7/0 CWD, alt-screen, password/REPL guards, cd tracker')


def read_until(fd, needle, timeout=6.0):
    deadline = time.monotonic() + timeout
    out = b''
    while time.monotonic() < deadline:
        r, _, _ = select.select([fd], [], [], 0.1)
        if fd in r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
            if needle in out:
                return out, True
    return out, False


def test_real_pty_backfill_e2e():
    tmp_root = tempfile.mkdtemp(prefix='nlsh-pty-e2e-')
    rt_dir = os.path.join(tmp_root, 'rt')
    os.makedirs(rt_dir, mode=0o700, exist_ok=True)
    sock_path = os.path.join(rt_dir, 'nlshd.sock')

    mock_agy = os.path.join(tmp_root, 'mock-agy')
    with open(mock_agy, 'w', encoding='utf-8') as f:
        f.write(
            '#!/bin/sh\n'
            'echo \'{"command":"echo NLSH_BACKFILL_SUCCESS","error":""}\'\n'
        )
    os.chmod(mock_agy, 0o755)

    cfg_path = os.path.join(tmp_root, 'config.json')
    with open(cfg_path, 'w', encoding='utf-8') as f:
        json.dump({
            'cli': 'agy',
            'model': 'gemini-helium',
            'effort': 'medium',
            'timeout_sec': 15,
            'cli_paths': {'agy': mock_agy},
        }, f)

    node_bin = '/opt/homebrew/bin/node' if os.path.exists('/opt/homebrew/bin/node') else 'node'
    daemon = subprocess.Popen(
        [node_bin, os.path.join(PROJECT_ROOT, 'src', 'daemon.mjs')],
        env={**os.environ, 'NLSH_RUNTIME_DIR': rt_dir, 'NLSH_CONFIG': cfg_path},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    try:
        # Wait for local Unix socket
        ready = False
        for _ in range(40):
            if os.path.exists(sock_path):
                ready = True
                break
            time.sleep(0.05)
        assert ready, f'Daemon socket not created: {daemon.stderr.read().decode("utf-8", "replace")}'

        # Launch ssh-pty.py inside a real PTY, wrapping an untouched /bin/zsh -f (simulating remote host!)
        master_fd, slave_fd = pty.openpty()
        env = {
            **os.environ,
            'NLSH_SOCKET': sock_path,
            'NLSH_SSH_BIN': '/bin/zsh',
            'NLSH_SSH_NO_CTL_FLAGS': '1',
            'PS1': 'remote-test$ ',
            'TERM': 'xterm-256color',
        }
        proxy = subprocess.Popen(
            [sys.executable, SSH_PTY_PATH, '-f', '-i'],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
        )
        os.close(slave_fd)

        try:
            # 1. Wait for untouched prompt
            out, ok = read_until(master_fd, b'remote-test$ ', timeout=5)
            assert ok, f'Did not see initial prompt. Output: {out!r}'

            # 2. Valid command passes straight through and executes
            os.write(master_fd, b'echo DIRECT_VALID_CMD\r')
            out, ok = read_until(master_fd, b'DIRECT_VALID_CMD\r\n', timeout=5)
            assert ok, f'Valid command did not execute cleanly. Output: {out!r}'
            read_until(master_fd, b'remote-test$ ', timeout=3)

            # 3. Natural language Chinese line: MUST NOT execute or error; MUST backfill single-line command!
            os.write(master_fd, '帮我打印成功标记 > /tmp/nlsh-must-not-create.txt'.encode('utf-8'))
            time.sleep(0.15)
            os.write(master_fd, b'\r')

            out, ok = read_until(master_fd, b'echo NLSH_BACKFILL_SUCCESS', timeout=6)
            assert ok, f'Expected single-line command backfill. Output: {out!r}'
            assert b'command not found' not in out, f'Remote shell should NOT have executed NL! Output: {out!r}'
            assert not os.path.exists('/tmp/nlsh-must-not-create.txt'), 'Redirection must NOT have executed!'

            # Confirm it did NOT auto-execute the backfilled command yet!
            time.sleep(0.25)
            extra = b''
            while True:
                r, _, _ = select.select([master_fd], [], [], 0.05)
                if not r:
                    break
                extra += os.read(master_fd, 4096)
            assert b'NLSH_BACKFILL_SUCCESS\r\n' not in (out + extra), 'Backfilled command MUST NOT auto-execute before user hits Enter!'

            # 4. Now user presses Enter -> backfilled command executes!
            os.write(master_fd, b'\r')
            out2, ok2 = read_until(master_fd, b'NLSH_BACKFILL_SUCCESS\r\n', timeout=5)
            assert ok2, f'Backfilled command did not execute on user Enter. Output: {out2!r}'

            # 4b. Tab trigger on Chinese natural language -> backfills WITHOUT executing!
            read_until(master_fd, b'remote-test$ ', timeout=3)
            os.write(master_fd, '用Tab触发试试看'.encode('utf-8'))
            time.sleep(0.15)
            os.write(master_fd, b'\t')
            out_tab, ok_tab = read_until(master_fd, b'echo NLSH_BACKFILL_SUCCESS', timeout=6)
            assert ok_tab, f'Tab trigger did not backfill command. Output: {out_tab!r}'
            os.write(master_fd, b'\r')
            out_tab2, ok_tab2 = read_until(master_fd, b'NLSH_BACKFILL_SUCCESS\r\n', timeout=5)
            assert ok_tab2, f'Tab-backfilled command did not run on Enter. Output: {out_tab2!r}'

            # 5. Exit cleanly (drain master_fd while waiting so outer PTY never blocks)
            read_until(master_fd, b'remote-test$ ', timeout=1.5)
            os.write(master_fd, b'exit\r')
            exit_out = b''
            deadline = time.monotonic() + 5.0
            while proxy.poll() is None and time.monotonic() < deadline:
                r, _, _ = select.select([master_fd], [], [], 0.1)
                if r:
                    try:
                        chunk = os.read(master_fd, 4096)
                        if chunk:
                            exit_out += chunk
                    except OSError:
                        break
            assert proxy.poll() is not None, f'Proxy did not exit cleanly. Tail output: {exit_out!r}'
            assert proxy.returncode == 0, f'Expected exit 0, got {proxy.returncode}'
            print('  PASS  Real PTY E2E: valid pass-through -> NL intercepted pre-exec -> single-line backfill -> Enter runs!')
        finally:
            os.close(master_fd)
            if proxy.poll() is None:
                proxy.terminate()
                proxy.wait(timeout=3)
    finally:
        daemon.terminate()
        try:
            daemon.wait(timeout=3)
        except Exception:
            daemon.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)
        if os.path.exists('/tmp/nlsh-must-not-create.txt'):
            os.unlink('/tmp/nlsh-must-not-create.txt')


if __name__ == '__main__':
    print('Running nlsh 100% local SSH PTY proxy tests...')
    test_vt_screen_and_guards()
    test_real_pty_backfill_e2e()
    print('\nAll SSH PTY proxy tests passed.')
