import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { validSshHost, type Environment } from './environment.js';
import { findCommand, terminateTree } from './platform.mjs';
import { listenLoopback, sshProxy, verifySshTarget, type SshTarget } from './ssh-proxy.js';
import { sshAskpass, SshAuthenticationCancelled, type AskSsh } from './ssh-auth.js';
import { nodeDiscovery } from './posix-node.js';

const launchPrefix = 'PAPILOT_SSH_READY:';
const uploadRequest = 'PAPILOT_SSH_UPLOAD';
const runtime = '"$HOME/.local/share/papilot-ssh/runtime"';

function sshArchive(assets: string) {
  const file = path.join(assets, 'server.tgz');
  const info = fs.statSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) throw new Error('The SSH server package is missing. Run npm run desktop to build it, or use a packaged Papilot app.');
  const { build, checksum }: { build?: unknown; checksum?: unknown } = JSON.parse(fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8'));
  if (typeof build !== 'string' || !/^[a-f0-9]{64}$/.test(build)) throw new Error('The SSH server package is missing its build identifier. Rebuild Papilot desktop.');
  // Older manifests omit the checksum of the compressed archive.
  const digest = typeof checksum === 'string' && /^[a-f0-9]{64}$/.test(checksum)
    ? checksum : createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { file, id: build, checksum: digest, size: info.size };
}

// OpenSSH sends one command string to the login shell. Quote each argument for
// that shell, and pass every dynamic value positionally to the fixed Bash code.
const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function sshArgs(host: string, script: string, args: string[], forward?: string, config?: string, interactive = false) {
  if (!validSshHost(host)) throw new Error('Enter an SSH host alias or user@hostname.');
  return [...(config ? ['-F', config] : []), '-T', '-o', 'IgnoreUnknown=SessionType,StdinNull,ForkAfterAuthentication',
    '-o', `BatchMode=${interactive ? 'no' : 'yes'}`, ...(!interactive ? ['-o', 'StrictHostKeyChecking=yes'] : []), '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'RemoteCommand=none', '-o', 'PermitLocalCommand=no',
    '-o', 'ControlPath=none', '-o', 'GatewayPorts=no', '-o', 'SessionType=default', '-o', 'StdinNull=no', '-o', 'ForkAfterAuthentication=no',
    ...(forward ? ['-L', forward] : ['-o', 'ClearAllForwardings=yes']),
    '--', host, ['bash', '-c', `exec bash -lc "$(printf %s ${Buffer.from(script).toString('base64')} | base64 -d)" "$0" "$@"`, 'papilot', ...args].map(quote).join(' ')];
}

function openSsh(host: string, script: string, args: string[], forward?: string, askpass?: NodeJS.ProcessEnv) {
  const windowsSsh = process.platform === 'win32' && path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/OpenSSH/ssh.exe');
  const ssh = windowsSsh && fs.existsSync(windowsSsh) ? windowsSsh : findCommand('ssh');
  if (!ssh) throw new Error('Install the OpenSSH client on this computer, then check again.');
  return spawn(ssh, sshArgs(host, script, args, forward, process.env.PAPILOT_SSH_CONFIG, Boolean(askpass)),
    { detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...askpass } });
}

function sshError(host: string, detail: string) {
  const message = detail.trim();
  if (/host key verification failed|remote host identification has changed/i.test(message)) {
    return new Error(`OpenSSH could not verify ${host}. Verify the server fingerprint in your terminal with ssh ${host}, then retry.\n${message}`);
  }
  if (/permission denied \(|no supported authentication methods/i.test(message)) {
    return new Error(`OpenSSH could not sign in to ${host}. Check the identity in ~/.ssh/config or load the key into ssh-agent, then retry.\n${message}`);
  }
  if (/^(Install Node\.js|Reconnect from the environment chooser|The Papilot server upload|(?:Error: )?(?:Papilot could not start|The previous Papilot server|The Papilot SSH backend stopped))/.test(message)) {
    return new Error(message.replace(/^Error: /, ''));
  }
  return new Error(`The SSH connection to ${host} closed.${message ? '\n' + message : ''}`);
}

export const sshBootstrap = nodeDiscovery() + `
set -eu
umask 077
if ! supported_node node || ! command -v npm >/dev/null 2>&1; then
  echo "Install Node.js 22.22+ and npm on this SSH host, then connect again." >&2; exit 1
fi
base=${runtime}
target="$base/$1"
if [ "$3" = reconnect ] && [ ! -f "$target/ready.json" ]; then
  active=$(node -e '
    const fs = require("node:fs"), path = require("node:path");
    const [base] = process.argv.slice(1);
    const valid = name => typeof name === "string" && /^[a-f0-9]{64}$/.test(name);
    const ready = name => valid(name) && fs.statSync(path.join(base, name, "ready.json"), { throwIfNoEntry: false })?.mtimeMs;
    try {
      const { build } = JSON.parse(fs.readFileSync(path.join(base, "../data/connection.json"), "utf8"));
      if (ready(build)) { process.stdout.write(build); process.exit(0); }
    } catch {}
    let newest, installed = -Infinity;
    if (fs.existsSync(base)) for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const time = ready(entry.name);
      if (typeof time === "number" && time > installed) { newest = entry.name; installed = time; }
    }
    if (newest) process.stdout.write(newest);
  ' "$base")
  if [ -n "$active" ]; then
    target="$base/$active"
    set -- "$active" "$2" "$3" "$4" "$5"
  fi
fi
if [ ! -f "$target/ready.json" ]; then
  [ "$3" = open ] || { echo "Reconnect from the environment chooser to prepare this SSH host again." >&2; exit 1; }
  (
    mkdir -p "$base"
    stage=$(mktemp -d "$base/.install.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    trap 'exit 130' HUP INT TERM
    printf '\n${uploadRequest}\n'
    if ! node -e '
      const fs = require("node:fs"), hash = require("node:crypto").createHash("sha256");
      const [archive, checksum, size] = process.argv.slice(1);
      const fd = fs.openSync(archive, "wx"), buffer = Buffer.alloc(65536);
      let remaining = Number(size);
      while (remaining > 0) {
        const count = fs.readSync(0, buffer, 0, Math.min(remaining, buffer.length));
        if (!count) process.exit(1);
        const chunk = buffer.subarray(0, count);
        hash.update(chunk);
        fs.writeFileSync(fd, chunk);
        remaining -= count;
      }
      fs.closeSync(fd);
      if (hash.digest("hex") !== checksum) process.exit(1);
    ' "$stage/server.tgz" "$4" "$5"; then
      echo "The Papilot server upload did not match its checksum. Try connecting again." >&2; exit 1
    fi
    tar -xzf "$stage/server.tgz" -C "$stage"
    rm -- "$stage/server.tgz"
    cd "$stage"
    npm ci --omit=dev --no-audit --no-fund
    npm --prefix engine ci --omit=dev --no-audit --no-fund
    touch "$stage/ready.json"
    node -e '
      const fs = require("node:fs"), path = require("node:path");
      const [stage, target] = process.argv.slice(1);
      try { fs.renameSync(stage, target); }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !fs.existsSync(path.join(target, "ready.json"))) throw error;
      }
    ' "$stage" "$target"
  )
fi
exec node "$target/bin/desktop-ssh.mjs" "$1" "$2" "$3"
`;

async function forwardedPort() {
  const holder = http.createServer();
  const port = await listenLoopback(holder, 0);
  await new Promise<void>((resolve, reject) => holder.close(error => error ? reject(error) : resolve()));
  return port;
}

function readReady(child: ChildProcessWithoutNullStreams, host: string, port: number, signal: AbortSignal, file: string | undefined,
  log: (text: string) => void, report: (text: string) => void, whenUploading?: () => void) {
  const input = createInterface({ input: child.stdout });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (line: string) => {
    errors = (errors + line).slice(-8000);
    report(errors);
    log(line);
  });
  child.stdin.on('error', () => { /* the process exit reports the cause */ });
  return new Promise<SshTarget>((resolve, reject) => {
    let archive: fs.ReadStream | undefined;
    const aborted = () => { archive?.destroy(); terminateTree(child); reject(signal.reason); };
    const finished = () => signal.removeEventListener('abort', aborted);
    signal.addEventListener('abort', aborted, { once: true });
    child.once('error', error => { finished(); reject(error); });
    child.once('close', () => { archive?.destroy(); finished(); reject(sshError(host, errors)); });
    input.on('line', line => {
      if (line === uploadRequest) {
        if (!file || archive) { finished(); reject(new Error('Unexpected SSH server upload request.')); return; }
        whenUploading?.();
        archive = fs.createReadStream(file);
        archive.once('error', error => { finished(); reject(error); });
        archive.pipe(child.stdin, { end: false });
        return;
      }
      if (!line.startsWith(launchPrefix)) { log(line + '\n'); return; }
      try {
        const value = JSON.parse(line.slice(launchPrefix.length));
        if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token)
          || !/^[a-f0-9-]{36}$/.test(value.instance) || !/^[a-f0-9-]{36}$/.test(value.workspace)) throw new Error('Invalid SSH backend handshake.');
        finished(); resolve({ forwardedPort: port, port: value.port, token: value.token, instance: value.instance, workspace: value.workspace });
      } catch { finished(); reject(new Error('Invalid SSH backend handshake.')); }
    });
  });
}

export type SshReconnectOptions = {
  signal?: AbortSignal;
  progress?: (text: string) => void;
  whenUploading?: () => void;
  throwOnError?: boolean;
  allowInstall?: boolean;
};

export async function startSsh(options: { host: string; assets: string; port: number; log: string; signal: AbortSignal;
  reconnected?: (info: { replaced: boolean }) => void;
  auth?: { directory: string; node: string; ask: AskSsh }; progress?: (text: string) => void; whenUploading?: () => void;
  reconnectDelayMs?: number; open?: typeof openSsh }) {
  const archive = sshArchive(options.assets);
  fs.mkdirSync(path.dirname(options.log), { recursive: true });
  const log = fs.createWriteStream(options.log, { flags: 'a' });
  log.on('error', error => console.warn('Could not write SSH log:', error.message));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, options.signal]);
  const spawnSsh = options.open ?? openSsh;
  const retryDelayMs = options.reconnectDelayMs ?? 3000;
  const failureBackoffMs = options.reconnectDelayMs ?? 7000;
  let child: ChildProcessWithoutNullStreams | undefined;
  let target: SshTarget | undefined;
  let workspace = '';
  async function attach(initial = false, callerSignal?: AbortSignal, progress?: (text: string) => void, whenUploading?: () => void) {
    const pipe = '/tmp/papilot-' + randomBytes(16).toString('hex');
    const port = await forwardedPort();
    const outerSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
    outerSignal.throwIfAborted();
    const attempt = new AbortController();
    const abortAttempt = () => attempt.abort(outerSignal.reason);
    outerSignal.addEventListener('abort', abortAttempt, { once: true });
    const attemptSignal = AbortSignal.any([outerSignal, attempt.signal, AbortSignal.timeout(initial ? 900000 : 300000)]);
    let tail = '';
    let auth: Awaited<ReturnType<typeof sshAskpass>> | undefined;
    let tunnel: ChildProcessWithoutNullStreams | undefined;
    try {
      auth = options.auth && await sshAskpass(options.auth.directory, options.auth.node, options.auth.ask, attempt, () => tail.slice(-1400).trim());
      attemptSignal.throwIfAborted();
      tunnel = child = spawnSsh(options.host, sshBootstrap, [archive.id, pipe, initial ? 'open' : 'reconnect', archive.checksum, String(archive.size)],
        `127.0.0.1:${port}:${pipe}/http.sock`, auth?.env);
      const closed = new Promise<void>(resolve => tunnel!.once('close', () => resolve()));
      const pending = await readReady(tunnel, options.host, port, attemptSignal, initial ? archive.file : undefined, text => {
        if (!log.writableEnded) log.write(text);
        if (progress) progress(text);
        else if (initial) options.progress?.(text);
      }, text => { tail = text; }, whenUploading ?? (initial ? options.whenUploading : undefined));
      try { await verifySshTarget(pending, AbortSignal.any([outerSignal, AbortSignal.timeout(5000)])); }
      catch (error) {
        outerSignal.throwIfAborted();
        throw new Error(`Papilot started on ${options.host}, but SSH could not reach it. Check that the SSH server permits local TCP and Unix socket forwarding.`, { cause: error });
      }
      if (workspace && pending.workspace !== workspace) throw new Error('This SSH alias now points to a different workspace. Reopen Papilot to connect to it.');
      workspace = pending.workspace;
      target = pending;
      return { closed, instance: pending.instance };
    } catch (error) { if (tunnel) terminateTree(tunnel); throw error; }
    finally {
      outerSignal.removeEventListener('abort', abortAttempt);
      auth?.close();
    }
  }

  const proxy = await sshProxy(options.port, () => target).catch(error => { log.end(); throw error; });
  const stop = async () => {
    if (controller.signal.aborted) return;
    controller.abort(); proxy.close();
    // Closing the SSH channel detaches the desktop. The remote process can
    // complete work while the tunnel is gone, and owns its own idle timeout.
    if (child) terminateTree(child);
    log.end();
  };
  signal.addEventListener('abort', () => void stop(), { once: true });
  let connection: Awaited<ReturnType<typeof attach>> | undefined;
  let instance = '';
  let paused = false;
  let attaching: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
  let attachingAllowInstall = false;
  let activeAttempt: AbortController | undefined;
  const progressListeners = new Set<(text: string) => void>();
  const uploadListeners = new Set<() => void>();
  let sleepAbort: AbortController | undefined;
  let wakePaused: (() => void) | undefined;
  async function attemptAttach(allowInstall = false): Promise<{ ok: true } | { ok: false; error: unknown }> {
    if (signal.aborted) return { ok: false, error: signal.reason ?? new Error(`The SSH connection to ${options.host} closed.`) };
    if (target) return { ok: true };
    if (attaching) return attaching;
    const attempt = activeAttempt = new AbortController();
    attachingAllowInstall = allowInstall;
    attaching = (async () => {
      try {
        const next = await attach(allowInstall, attempt.signal, text => {
          for (const listener of progressListeners) listener(text);
        }, () => {
          for (const listener of uploadListeners) listener();
        });
        connection = next;
        const replaced = next.instance !== instance;
        if (replaced) instance = next.instance;
        options.reconnected?.({ replaced });
        return { ok: true as const };
      } catch (error) {
        if (error instanceof SshAuthenticationCancelled) {
          paused = true;
          return { ok: false as const, error };
        }
        if (!signal.aborted && !log.writableEnded) log.write(`SSH reconnect: ${error instanceof Error ? error.message : error}\n`);
        return { ok: false as const, error };
      } finally {
        if (activeAttempt === attempt) activeAttempt = undefined;
        attaching = undefined;
        attachingAllowInstall = false;
      }
    })();
    return attaching;
  }
  async function reconnect(reconnectOptions?: SshReconnectOptions): Promise<boolean> {
    if (signal.aborted) {
      if (reconnectOptions?.throwOnError) throw signal.reason ?? new Error(`The SSH connection to ${options.host} closed.`);
      return false;
    }
    if (target) return true;
    const callerSignal = reconnectOptions?.signal;
    if (callerSignal?.aborted) {
      if (reconnectOptions?.throwOnError) throw callerSignal.reason;
      return false;
    }
    const allowInstall = Boolean(reconnectOptions?.allowInstall);
    const wasPaused = paused;
    const onAbort = () => activeAttempt?.abort(callerSignal!.reason);
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    if (reconnectOptions?.progress) progressListeners.add(reconnectOptions.progress);
    if (reconnectOptions?.whenUploading) uploadListeners.add(reconnectOptions.whenUploading);
    let result: { ok: true } | { ok: false; error: unknown };
    try {
      const coalescedWithoutInstall = allowInstall && Boolean(attaching) && !attachingAllowInstall;
      result = await attemptAttach(allowInstall);
      if (!result.ok && coalescedWithoutInstall && !signal.aborted && !callerSignal?.aborted && !(result.error instanceof SshAuthenticationCancelled)) {
        result = await attemptAttach(true);
      }
    } finally {
      callerSignal?.removeEventListener('abort', onAbort);
      if (reconnectOptions?.progress) progressListeners.delete(reconnectOptions.progress);
      if (reconnectOptions?.whenUploading) uploadListeners.delete(reconnectOptions.whenUploading);
    }
    if (result.ok) {
      paused = false;
      wakePaused?.();
      sleepAbort?.abort();
      return true;
    }
    if (callerSignal?.aborted) {
      paused = wasPaused;
      if (reconnectOptions?.throwOnError) throw callerSignal.reason;
      return false;
    }
    if (!(result.error instanceof SshAuthenticationCancelled)) {
      paused = false;
      wakePaused?.();
      sleepAbort?.abort();
    }
    if (reconnectOptions?.throwOnError) {
      throw result.error instanceof Error ? result.error : new Error(String(result.error));
    }
    return false;
  }
  try {
    connection = await attach(true);
    instance = connection.instance;
    void (async () => {
      while (!signal.aborted) {
        if (connection) { await connection.closed; target = undefined; connection = undefined; }
        if (paused) {
          await new Promise<void>(resolve => {
            if (signal.aborted || !paused) { resolve(); return; }
            const done = () => { wakePaused = undefined; signal.removeEventListener('abort', done); resolve(); };
            wakePaused = done;
            signal.addEventListener('abort', done, { once: true });
          });
          continue;
        }
        sleepAbort = new AbortController();
        try { await delay(retryDelayMs, undefined, { signal: AbortSignal.any([signal, sleepAbort.signal]) }); }
        catch { if (signal.aborted) return; }
        finally { sleepAbort = undefined; }
        if (signal.aborted || target || paused) continue;
        const { ok } = await attemptAttach();
        if (!ok && !paused && !signal.aborted) {
          sleepAbort = new AbortController();
          try { await delay(failureBackoffMs, undefined, { signal: AbortSignal.any([signal, sleepAbort.signal]) }); }
          catch { /* aborted by stop() or manual reconnect() */ }
          finally { sleepAbort = undefined; }
        }
      }
    })();
  } catch (error) { await stop(); throw error; }
  return { origin: proxy.origin, workspace, key: proxy.key, connected: () => Boolean(target) && !signal.aborted, reconnect, stop };
}

export type SshConnection = Awaited<ReturnType<typeof startSsh>>;

/** Reuses the existing SSH session in place when the chooser targets the same host whose proxy is already loaded. */
export async function reconnectExistingSsh(options: {
  currentEnvironment: Environment;
  currentOrigin: string;
  remote: Pick<SshConnection, 'origin' | 'connected' | 'reconnect'> | undefined;
  target: Extract<Environment, { kind: 'ssh' }>;
  signal: AbortSignal;
  progress?: (text: string) => void;
  whenUploading?: () => void;
  allowInstall?: boolean;
}): Promise<'not-applicable' | 'connected' | 'reconnected'> {
  const { currentEnvironment, currentOrigin, remote, target, signal, progress, whenUploading, allowInstall = true } = options;
  if (!remote || currentEnvironment.kind !== 'ssh' || currentEnvironment.host !== target.host || currentOrigin !== remote.origin) {
    return 'not-applicable';
  }
  if (remote.connected()) return 'connected';
  await remote.reconnect({ signal, progress, whenUploading, throwOnError: true, allowInstall });
  return 'reconnected';
}
