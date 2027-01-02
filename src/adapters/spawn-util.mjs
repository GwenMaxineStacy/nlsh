import { spawn } from 'node:child_process';

/**
 * Spawns a CLI subprocess with timeout, AbortSignal cancellation (e.g. Ctrl+C),
 * optional real-time line callbacks for streaming progress, and full stdout/stderr capture.
 */
export function runCliSubprocess(
  bin,
  args,
  { cwd, env, stdinText, timeoutMs = 45000, signal, onStdoutLine, onStderrLine } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let settled = false;
    let timedOut = false;

    const flushLineBuf = (buf, cb) => {
      if (!cb || !buf) return;
      const trimmed = buf.replace(/\r$/, '');
      if (trimmed) {
        try { cb(trimmed); } catch { /* ignore callback error */ }
      }
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref();
    };

    const onAbort = () => {
      killChild();
      finish(new Error('已取消'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (onStdoutLine) {
        stdoutLineBuf += chunk;
        let nl;
        while ((nl = stdoutLineBuf.indexOf('\n')) !== -1) {
          const line = stdoutLineBuf.slice(0, nl).replace(/\r$/, '');
          stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
          try { onStdoutLine(line); } catch { /* ignore */ }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (onStderrLine) {
        stderrLineBuf += chunk;
        let nl;
        while ((nl = stderrLineBuf.indexOf('\n')) !== -1) {
          const line = stderrLineBuf.slice(0, nl).replace(/\r$/, '');
          stderrLineBuf = stderrLineBuf.slice(nl + 1);
          try { onStderrLine(line); } catch { /* ignore */ }
        }
      }
    });

    child.on('error', (err) => {
      finish(err);
    });

    child.on('close', (code) => {
      flushLineBuf(stdoutLineBuf, onStdoutLine);
      flushLineBuf(stderrLineBuf, onStderrLine);
      if (timedOut) {
        finish(new Error(`后端超时 (${Math.round(timeoutMs / 1000)}s)`));
        return;
      }
      finish(null, { code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}
