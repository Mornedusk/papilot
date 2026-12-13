import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readEnvironment, saveEnvironment, validSshHost } from '../desktop/environment.ts';
import { environmentError } from '../desktop/environment-text.ts';
import { sshHosts } from '../desktop/ssh-config.ts';
import { reconnectExistingSsh, sshArgs, sshBootstrap, startSsh } from '../desktop/ssh.ts';
import { sshAskpass, SshAuthenticationCancelled } from '../desktop/ssh-auth.ts';
import { pruneSshRuntimes } from '../bin/desktop-ssh-runtime.mjs';
import { DESKTOP_TOKEN, listenLoopback, sshProxy, SSH_TOKEN, verifySshTarget, type SshTarget } from '../desktop/ssh-proxy.ts';
import { cleanupSshDescriptor, finishRuntimeShutdown } from '../src/server/runtime.ts';

test('papilot translates its SSH summary and preserves the OpenSSH diagnostic verbatim', () => {
  const diagnostic = 'ssh: connect to host lab port 22: Connection reset\nConnection cancelled by remote server';
  const message = `The SSH connection to lab closed.\n${diagnostic}`;
  assert.equal(environmentError(message, 'zh-Hans'), `与 lab 的 SSH 连接已关闭。\n${diagnostic}`);
  assert.equal(environmentError(message, 'en'), message);
  assert.equal(environmentError(diagnostic, 'zh-Hans'), diagnostic);
});

test('SSH destinations, saved environments and config suggestions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ssh = path.join(home, '.ssh');
  fs.mkdirSync(path.join(ssh, 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(ssh, 'config'), 'Host lab backup # comment\nHost * !excluded\nInclude "conf.d/*.conf"\nMatch host lab\n');
  fs.writeFileSync(path.join(ssh, 'conf.d/one.conf'), 'HOST=jump\nInclude config\n');
  assert.deepEqual(sshHosts(home, ''), ['lab', 'backup', 'jump']);
  saveEnvironment(home, { kind: 'ssh', host: 'alice@lab' });
  assert.deepEqual(readEnvironment(home), { kind: 'ssh', host: 'alice@lab' });
  for (const invalid of ['-G', 'lab\nother', 'lab;hostname', 'alice@', 'lab host']) assert.equal(validSshHost(invalid), false);
  assert.throws(() => sshArgs('-J', 'exit', []));
  const forwarding = '127.0.0.1:40351:/tmp/papilot-test/http.sock';
  const args = sshArgs('lab', 'printf "%s" "$1"', ["one'two"], forwarding, 'config with spaces');
  assert.deepEqual(args.slice(0, 2), ['-F', 'config with spaces']);
  assert.deepEqual(args.slice(-5, -1), ['-L', forwarding, '--', 'lab']);
  assert.doesNotMatch(sshArgs('lab', sshBootstrap, []).at(-1)!, /[\r\n!]/);
  assert.match(args.at(-1)!, /'one'"'"'two'$/);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('ForwardAgent=no'));
  const interactive = sshArgs('lab', 'exit', [], undefined, undefined, true);
  assert.ok(interactive.includes('BatchMode=no'));
  assert.ok(interactive.every(option => !option.startsWith('StrictHostKeyChecking=')));
});

test('SSH removes older installed runtimes and keeps active and pending setups', async t => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-runtime-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const old = 'a'.repeat(64), current = 'b'.repeat(64), newer = 'c'.repeat(64), pending = 'd'.repeat(64);
  for (const [build, second] of [[old, 1], [current, 2], [newer, 3]] as const) {
    const directory = path.join(runtime, build);
    fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
    const ready = path.join(directory, 'ready.json');
    fs.writeFileSync(ready, '');
    fs.utimesSync(ready, second, second);
  }
  for (const directory of [pending, '.install.fixture', 'unknown']) fs.mkdirSync(path.join(runtime, directory));
  const link = 'e'.repeat(64);
  fs.symlinkSync(path.join(runtime, old), path.join(runtime, link), 'junction');
  await pruneSshRuntimes(runtime, current);
  assert.deepEqual(fs.readdirSync(runtime).sort(), ['.install.fixture', current, newer, pending, link, 'unknown']);
});

test('SSH reconnect reuses a complete runtime when the requested build was pruned', t => {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? '', 'Git/bin/bash.exe') : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is required for the SSH bootstrap');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-reconnect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ssh = path.join(home, '.local/share/papilot-ssh');
  const pruned = 'a'.repeat(64), older = 'b'.repeat(64), newest = 'c'.repeat(64);
  for (const [build, second] of [[older, 100], [newest, 200]] as const) {
    const runtime = path.join(ssh, 'runtime', build), ready = path.join(runtime, 'ready.json');
    fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'bin/desktop-ssh.mjs'), 'console.log(process.argv.slice(2).join(" "));');
    fs.writeFileSync(ready, ''); fs.utimesSync(ready, second, second);
  }
  const env = { ...process.env, HOME: home.replaceAll('\\', '/') };
  const connect = () => {
    const result = spawnSync(bash, ['-c', sshArgs('lab', sshBootstrap, [pruned, '/tmp/fixture', 'reconnect', '', '0']).at(-1)!], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const [build, , mode] = result.stdout.trim().split(' ');
    assert.equal(mode, 'reconnect');
    return build;
  };
  assert.equal(connect(), newest);
  fs.mkdirSync(path.join(ssh, 'data'));
  fs.writeFileSync(path.join(ssh, 'data/connection.json'), JSON.stringify({ build: older }));
  assert.equal(connect(), older);
});

test('SSH authenticates the expected backend and streams requests to a different port', async t => {
  const token = 'a'.repeat(64), instance = 'test-instance';
  let requests = 0;
  const pdfConnections = new Set<number | undefined>();
  const backend = http.createServer((request, response) => {
    requests++;
    const headers = request.headers;
    if (headers[SSH_TOKEN] !== token || headers.host !== '127.0.0.1:32123') { response.writeHead(403).end(); return; }
    if (request.url === '/api/health') { response.end(JSON.stringify({ name: 'Papilot', desktopInstance: instance })); return; }
    pdfConnections.add(request.socket.remotePort);
    assert.equal(headers[DESKTOP_TOKEN], undefined);
    assert.equal(headers['x-papilot-ssh-control'], undefined);
    assert.equal(headers.origin, 'http://127.0.0.1:32123');
    assert.equal(headers.range, 'bytes=0-3');
    response.writeHead(206, { 'Content-Type': 'application/pdf', 'Content-Range': 'bytes 0-3/8' });
    request.pipe(response);
  });
  const forwardedPort = await listenLoopback(backend, 0);
  t.after(() => { backend.close(); backend.closeAllConnections(); });
  let target: SshTarget | undefined = { forwardedPort, port: 32123, instance, token, workspace: 'fixture' };
  await verifySshTarget(target, AbortSignal.timeout(2000));
  await assert.rejects(verifySshTarget({ ...target, instance: 'anything-else' }, AbortSignal.timeout(2000)), /expected Papilot server/);
  const proxy = await sshProxy(0, () => target);
  t.after(proxy.close);
  const url = proxy.origin + '/paper.pdf';
  assert.equal((await fetch(url)).status, 403);
  const headers = { [DESKTOP_TOKEN]: proxy.key, origin: proxy.origin, range: 'bytes=0-3' };
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal(requests, 2);
  const pdf = await fetch(url, { method: 'POST', headers: { ...headers, [SSH_TOKEN]: 'spoofed', 'x-papilot-ssh-control': 'replace' }, body: 'PDF!' });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get('content-range'), 'bytes 0-3/8');
  assert.equal(await pdf.text(), 'PDF!');
  assert.equal(await (await fetch(url, { method: 'POST', headers, body: 'next' })).text(), 'next');
  assert.equal(pdfConnections.size, 1, 'PDF requests reuse the forwarded connection');
  target = { ...target };
  assert.equal(await (await fetch(url, { method: 'POST', headers, body: 'again' })).text(), 'again');
  assert.equal(pdfConnections.size, 2, 'a new tunnel opens its own connection');
  target = undefined;
  const unavailable = await fetch(url, { headers });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await unavailable.text(), 'Reconnecting to the SSH host…');
});

test('Unix askpass starts its interpreter without inherited proxy settings', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-askpass-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'check.mjs');
  const names = ['NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2).filter(name => name in process.env)))');
  const result = spawnSync('/bin/sh', ['desktop/ssh-askpass.sh', ...names], { encoding: 'utf8',
    env: { ...Object.fromEntries(names.map(name => [name, 'http://127.0.0.1:1'])), NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--no-warnings',
      PAPILOT_SSH_ASKPASS_NODE: process.execPath, PAPILOT_SSH_ASKPASS_SCRIPT: script } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test('SSH askpass authenticates its helper, accepts successive prompts, and aborts on cancel', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-askpass-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh'), 'fixture');
  const abort = new AbortController();
  const prompts: string[] = [];
  const broker = await sshAskpass(directory, process.execPath, async ({ kind, message }) => {
    prompts.push(kind + ':' + message);
    return kind === 'confirm' ? 'yes' : message === 'Cancel' || kind === 'notice' ? null : 'fixture-input';
  }, abort, () => '');
  t.after(broker.close);
  const url = `http://127.0.0.1:${broker.env.PAPILOT_SSH_ASKPASS_PORT}/prompt`;
  const request = (body: string, hint = '', key = broker.env.PAPILOT_SSH_ASKPASS_KEY) => fetch(url, {
    method: 'POST', headers: { 'X-Papilot-Askpass-Key': key, 'X-Papilot-Askpass-Hint': hint }, body,
  });
  assert.equal((await request('Invalid', '', 'fake')).status, 403);
  assert.equal(await (await request('Fingerprint SHA256:f/oo', 'confirm')).text(), 'yes');
  assert.equal((await request('Touch your security key.', 'none')).status, 200);
  assert.equal(abort.signal.aborted, false, 'Dismissing a presence notice leaves SSH running');
  assert.equal(await (await request('Password:')).text(), 'fixture-input');
  assert.equal(await (await request('Verification code:')).text(), 'fixture-input');
  assert.equal((await request('Cancel')).status, 409);
  assert.ok(abort.signal.reason instanceof SshAuthenticationCancelled);
  assert.deepEqual(prompts, ['confirm:Fingerprint SHA256:f/oo', 'notice:Touch your security key.', 'secret:Password:', 'secret:Verification code:', 'secret:Cancel']);
});

test('SSH auth cancellation pauses auto-reconnect, manual reconnect recovers, and instance replacement notifies in place', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-recover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets = path.join(dir, 'assets');
  const helperDir = path.join(dir, 'helper');
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(helperDir, { recursive: true });
  const archive = path.join(assets, 'server.tgz');
  fs.writeFileSync(archive, 'fixture-archive');
  const checksum = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.writeFileSync(path.join(assets, 'manifest.json'), JSON.stringify({ build: 'a'.repeat(64), checksum }));
  fs.writeFileSync(path.join(helperDir, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh'), 'fixture');

  const workspace = '11111111-1111-4111-8111-111111111111';
  const instance1 = '22222222-2222-4222-8222-222222222222';
  const instance2 = '33333333-3333-4333-8333-333333333333';
  const token1 = 'b'.repeat(64);
  const token2 = 'c'.repeat(64);

  const makeBackend = async (instance: string, token: string, csrf: string) => {
    const server = http.createServer((req, res) => {
      if (req.headers[SSH_TOKEN] !== token) { res.writeHead(403).end(); return; }
      if (req.url === '/api/health') { res.end(JSON.stringify({ name: 'Papilot', desktopInstance: instance })); return; }
      if (req.url === '/api/state') { res.end(JSON.stringify({ csrf, instance })); return; }
      res.writeHead(404).end();
    });
    const port = await listenLoopback(server, 0);
    t.after(() => { server.close(); server.closeAllConnections(); });
    return port;
  };
  const backend1Port = await makeBackend(instance1, token1, 'csrf-1');
  const backend2Port = await makeBackend(instance2, token2, 'csrf-2');

  const fakeTunnelScript = path.join(dir, 'fake-tunnel.mjs');
  fs.writeFileSync(fakeTunnelScript, `
    import http from 'node:http';
    import net from 'node:net';
    const [forwardPort, targetPort, token, instance, workspace, promptAuth] = process.argv.slice(2);
    if (promptAuth === '1') {
      const response = await fetch('http://127.0.0.1:' + process.env.PAPILOT_SSH_ASKPASS_PORT + '/prompt', {
        method: 'POST',
        headers: { 'X-Papilot-Askpass-Key': process.env.PAPILOT_SSH_ASKPASS_KEY },
        body: 'Password:',
      });
      if (!response.ok) process.exit(1);
    }
    const relay = net.createServer(client => {
      const upstream = net.connect(Number(targetPort), '127.0.0.1');
      client.pipe(upstream).pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    relay.listen(Number(forwardPort), '127.0.0.1', () => {
      process.stdout.write('\\nPAPILOT_SSH_READY:' + JSON.stringify({
        port: Number(targetPort), token, instance, workspace,
      }) + '\\n');
    });
    process.stdin.resume();
    process.on('SIGTERM', () => { relay.close(); process.exit(0); });
  `);

  let attempts = 0;
  let activeTunnel: ReturnType<typeof spawn> | undefined;
  let askCount = 0;
  let allowAuth = false;
  const reconnectedEvents: Array<{ replaced: boolean }> = [];
  const abort = new AbortController();

  const session = await startSsh({
    host: 'lab',
    assets,
    port: 0,
    log: path.join(dir, 'ssh.log'),
    signal: abort.signal,
    reconnectDelayMs: 40,
    reconnected: info => reconnectedEvents.push(info),
    auth: {
      directory: helperDir,
      node: process.execPath,
      ask: async () => {
        askCount++;
        return allowAuth ? 'secret-passphrase' : null;
      },
    },
    open: (_host, _script, _args, forward, askpass) => {
      attempts++;
      const forwardedPort = String(forward?.split(':')[1] || '0');
      const useSecond = attempts >= 3;
      const targetPort = String(useSecond ? backend2Port : backend1Port);
      const token = useSecond ? token2 : token1;
      const instance = useSecond ? instance2 : instance1;
      const promptAuth = attempts >= 2 ? '1' : '0';
      const child = spawn(process.execPath, [fakeTunnelScript, forwardedPort, targetPort, token, instance, workspace, promptAuth], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...askpass },
      });
      activeTunnel = child;
      return child;
    },
  });
  t.after(() => session.stop());

  const headers = { [DESKTOP_TOKEN]: session.key };
  const initial = await fetch(session.origin + '/api/state', { headers });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { csrf: 'csrf-1', instance: instance1 });

  // Drop the first tunnel so automatic reconnect prompts for authentication and gets cancelled.
  activeTunnel!.kill('SIGTERM');
  const waitUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
      await delay(20);
    }
  };
  await waitUntil(() => askCount === 1);
  // Wait several retry intervals to verify automatic retries stay paused after cancellation.
  await delay(220);
  assert.equal(askCount, 1, 'cancelling reconnect auth must suppress further automatic prompts');
  assert.equal(session.connected(), false);
  const whilePaused = await fetch(session.origin + '/api/state', { headers });
  assert.equal(whilePaused.status, 503);

  // Explicit manual recovery (Retry connection) restarts attachment and picks up the replacement instance.
  allowAuth = true;
  assert.equal(await session.reconnect(), true);
  assert.equal(askCount, 2);
  assert.equal(session.connected(), true);
  assert.deepEqual(reconnectedEvents, [{ replaced: true }]);

  const recovered = await fetch(session.origin + '/api/state', { headers });
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { csrf: 'csrf-2', instance: instance2 });
});

test('forced shutdown cleans up owned connection.json and preserves a replacement descriptor', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-shutdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const descriptor = path.join(dir, 'connection.json');
  const ownedToken = 'd'.repeat(64);
  const replacementToken = 'e'.repeat(64);

  // Forced-exit deadline path removes owned descriptor and releases lock once.
  fs.writeFileSync(descriptor, JSON.stringify({ token: ownedToken, port: 12345 }));
  let releases = 0;
  let closedCalls = 0;
  const exits: number[] = [];
  await new Promise<void>(resolve => {
    finishRuntimeShutdown({
      close: new Promise(() => {}),
      onClosed: () => { closedCalls++; },
      cleanup: () => cleanupSshDescriptor(descriptor, ownedToken, () => { releases++; }),
      exit: code => { exits.push(code); resolve(); },
      timeoutMs: 30,
    });
  });
  assert.equal(fs.existsSync(descriptor), false, 'forced shutdown must remove owned connection.json');
  assert.equal(releases, 1);
  assert.equal(closedCalls, 0);
  assert.deepEqual(exits, [0]);

  // Ownership check preserves a replacement server's descriptor while still releasing the old lease.
  fs.writeFileSync(descriptor, JSON.stringify({ token: replacementToken, port: 23456 }));
  let secondReleases = 0;
  cleanupSshDescriptor(descriptor, ownedToken, () => { secondReleases++; });
  assert.equal(fs.existsSync(descriptor), true, 'must not remove a replacement server descriptor');
  assert.equal(JSON.parse(fs.readFileSync(descriptor, 'utf8')).token, replacementToken);
  assert.equal(secondReleases, 1);

  // Graceful shutdown clears the forced-exit timer and runs onClosed before cleanup/exit.
  fs.writeFileSync(descriptor, JSON.stringify({ token: ownedToken, port: 34567 }));
  const order: string[] = [];
  await new Promise<void>(resolve => {
    finishRuntimeShutdown({
      close: Promise.resolve(),
      onClosed: () => order.push('closed'),
      cleanup: () => {
        order.push('cleanup');
        cleanupSshDescriptor(descriptor, ownedToken, () => order.push('release'));
      },
      exit: code => { order.push(`exit:${code}`); resolve(); },
      timeoutMs: 60_000,
    });
  });
  assert.equal(fs.existsSync(descriptor), false);
  assert.deepEqual(order, ['closed', 'cleanup', 'release', 'exit:0']);
});

test('chooser reconnect for the same disconnected SSH host preserves the session on cancel and reconnects in place on success', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-chooser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets = path.join(dir, 'assets');
  const helperDir = path.join(dir, 'helper');
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(helperDir, { recursive: true });
  const archive = path.join(assets, 'server.tgz');
  fs.writeFileSync(archive, 'fixture-archive');
  const checksum = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.writeFileSync(path.join(assets, 'manifest.json'), JSON.stringify({ build: 'a'.repeat(64), checksum }));
  fs.writeFileSync(path.join(helperDir, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh'), 'fixture');

  const workspace = '11111111-1111-4111-8111-111111111111';
  const instance1 = '22222222-2222-4222-8222-222222222222';
  const instance2 = '33333333-3333-4333-8333-333333333333';
  const token1 = 'b'.repeat(64);
  const token2 = 'c'.repeat(64);

  const makeBackend = async (instance: string, token: string, csrf: string) => {
    const server = http.createServer((req, res) => {
      if (req.headers[SSH_TOKEN] !== token) { res.writeHead(403).end(); return; }
      if (req.url === '/api/health') { res.end(JSON.stringify({ name: 'Papilot', desktopInstance: instance })); return; }
      if (req.url === '/api/state') { res.end(JSON.stringify({ csrf, instance })); return; }
      res.writeHead(404).end();
    });
    const port = await listenLoopback(server, 0);
    t.after(() => { server.close(); server.closeAllConnections(); });
    return port;
  };
  const backend1Port = await makeBackend(instance1, token1, 'csrf-1');
  const backend2Port = await makeBackend(instance2, token2, 'csrf-2');

  const fakeTunnelScript = path.join(dir, 'fake-tunnel.mjs');
  fs.writeFileSync(fakeTunnelScript, `
    import net from 'node:net';
    const [forwardPort, targetPort, token, instance, workspace, promptAuth] = process.argv.slice(2);
    if (promptAuth === '1') {
      const response = await fetch('http://127.0.0.1:' + process.env.PAPILOT_SSH_ASKPASS_PORT + '/prompt', {
        method: 'POST',
        headers: { 'X-Papilot-Askpass-Key': process.env.PAPILOT_SSH_ASKPASS_KEY },
        body: 'Password:',
      });
      if (!response.ok) process.exit(1);
    }
    const relay = net.createServer(client => {
      const upstream = net.connect(Number(targetPort), '127.0.0.1');
      client.pipe(upstream).pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    relay.listen(Number(forwardPort), '127.0.0.1', () => {
      process.stdout.write('\\nPAPILOT_SSH_READY:' + JSON.stringify({
        port: Number(targetPort), token, instance, workspace,
      }) + '\\n');
    });
    process.stdin.resume();
    process.on('SIGTERM', () => { relay.close(); process.exit(0); });
  `);

  let attempts = 0;
  let activeTunnel: ReturnType<typeof spawn> | undefined;
  let askCount = 0;
  let askMode: 'cancel' | 'wait-abort' | 'allow' = 'cancel';
  let promptAborted = false;
  let onPromptShown: (() => void) | undefined;
  const reconnectedEvents: Array<{ replaced: boolean }> = [];
  const abort = new AbortController();

  const session = await startSsh({
    host: 'lab',
    assets,
    port: 0,
    log: path.join(dir, 'ssh.log'),
    signal: abort.signal,
    reconnectDelayMs: 40,
    reconnected: info => reconnectedEvents.push(info),
    auth: {
      directory: helperDir,
      node: process.execPath,
      ask: async (_prompt, promptSignal) => {
        askCount++;
        onPromptShown?.();
        if (askMode === 'allow') return 'secret-passphrase';
        if (askMode === 'wait-abort') {
          return await new Promise<string | null>(resolve => {
            if (promptSignal.aborted) { promptAborted = true; resolve(null); return; }
            promptSignal.addEventListener('abort', () => { promptAborted = true; resolve(null); }, { once: true });
          });
        }
        return null;
      },
    },
    open: (_host, _script, _args, forward, askpass) => {
      attempts++;
      const forwardedPort = String(forward?.split(':')[1] || '0');
      const useSecond = attempts >= 4;
      const targetPort = String(useSecond ? backend2Port : backend1Port);
      const token = useSecond ? token2 : token1;
      const instance = useSecond ? instance2 : instance1;
      const promptAuth = attempts >= 2 ? '1' : '0';
      const child = spawn(process.execPath, [fakeTunnelScript, forwardedPort, targetPort, token, instance, workspace, promptAuth], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...askpass },
      });
      activeTunnel = child;
      return child;
    },
  });
  t.after(() => session.stop());

  const headers = { [DESKTOP_TOKEN]: session.key };
  const initialOrigin = session.origin;
  const env = { kind: 'ssh' as const, host: 'lab' };

  // Already connected same host reuses the window immediately; other hosts/origins do not.
  assert.equal(await reconnectExistingSsh({ currentEnvironment: env, currentOrigin: initialOrigin, remote: session, target: env, signal: new AbortController().signal }), 'connected');
  assert.equal(await reconnectExistingSsh({ currentEnvironment: env, currentOrigin: initialOrigin, remote: session, target: { kind: 'ssh', host: 'other' }, signal: new AbortController().signal }), 'not-applicable');
  assert.equal(await reconnectExistingSsh({ currentEnvironment: env, currentOrigin: 'http://127.0.0.1:1', remote: session, target: env, signal: new AbortController().signal }), 'not-applicable');

  // Drop the tunnel and pause automatic retries via auth cancellation.
  activeTunnel!.kill('SIGTERM');
  const waitUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
      await delay(20);
    }
  };
  await waitUntil(() => askCount === 1);
  assert.equal(session.connected(), false);

  // Cancelling a same-host chooser reconnect aborts only the attempt and keeps the session alive.
  askMode = 'wait-abort';
  const chooserCancel = new AbortController();
  const promptShown = new Promise<void>(resolve => { onPromptShown = resolve; });
  const cancelledAttempt = reconnectExistingSsh({
    currentEnvironment: env,
    currentOrigin: initialOrigin,
    remote: session,
    target: env,
    signal: chooserCancel.signal,
  });
  await promptShown;
  onPromptShown = undefined;
  chooserCancel.abort(new Error('Connection or setup cancelled.'));
  await assert.rejects(cancelledAttempt, /Connection or setup cancelled\./);
  assert.equal(promptAborted, true, 'chooser cancel must close the active auth prompt');
  assert.equal(session.connected(), false);
  assert.equal((await fetch(initialOrigin + '/api/state', { headers })).status, 503, 'existing proxy stays alive after chooser cancel');
  await delay(160);
  assert.equal(askCount, 2, 'paused auto-reconnect stays paused after chooser cancel');

  // Cancelling the SSH auth dialog inside the chooser also rejects without tearing down the session.
  askMode = 'cancel';
  await assert.rejects(
    reconnectExistingSsh({ currentEnvironment: env, currentOrigin: initialOrigin, remote: session, target: env, signal: new AbortController().signal }),
    SshAuthenticationCancelled,
  );
  assert.equal((await fetch(initialOrigin + '/api/state', { headers })).status, 503, 'existing proxy stays alive after auth cancel');
  assert.deepEqual(reconnectedEvents, []);

  // Reconnecting to the same host via chooser succeeds in place on the existing session/proxy.
  askMode = 'allow';
  assert.equal(
    await reconnectExistingSsh({ currentEnvironment: env, currentOrigin: initialOrigin, remote: session, target: env, signal: new AbortController().signal }),
    'reconnected',
  );
  assert.equal(session.origin, initialOrigin);
  assert.equal(session.connected(), true);
  assert.deepEqual(reconnectedEvents, [{ replaced: true }]);
  const recovered = await fetch(initialOrigin + '/api/state', { headers });
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { csrf: 'csrf-2', instance: instance2 });

  // After a subsequent disconnect + chooser cancel, Retry connection (session.reconnect) still works.
  askMode = 'cancel';
  activeTunnel!.kill('SIGTERM');
  await waitUntil(() => !session.connected() && askCount >= 5);
  await assert.rejects(
    reconnectExistingSsh({ currentEnvironment: env, currentOrigin: initialOrigin, remote: session, target: env, signal: new AbortController().signal }),
    SshAuthenticationCancelled,
  );
  askMode = 'allow';
  assert.equal(await session.reconnect(), true);
  assert.equal(session.connected(), true);
  assert.equal(reconnectedEvents.length, 2);
});

test('same-host chooser reconnect allows runtime reinstall while automatic and Retry reconnect do not', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-reinstall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const archive = path.join(assets, 'server.tgz');
  const archiveBody = 'fixture-reinstall-archive';
  fs.writeFileSync(archive, archiveBody);
  const checksum = createHash('sha256').update(archiveBody).digest('hex');
  fs.writeFileSync(path.join(assets, 'manifest.json'), JSON.stringify({ build: 'a'.repeat(64), checksum }));

  const workspace = '11111111-1111-4111-8111-111111111111';
  const instance1 = '22222222-2222-4222-8222-222222222222';
  const instance2 = '33333333-3333-4333-8333-333333333333';
  const token1 = 'b'.repeat(64);
  const token2 = 'c'.repeat(64);

  const makeBackend = async (instance: string, token: string, csrf: string) => {
    const server = http.createServer((req, res) => {
      if (req.headers[SSH_TOKEN] !== token) { res.writeHead(403).end(); return; }
      if (req.url === '/api/health') { res.end(JSON.stringify({ name: 'Papilot', desktopInstance: instance })); return; }
      if (req.url === '/api/state') { res.end(JSON.stringify({ csrf, instance })); return; }
      res.writeHead(404).end();
    });
    const port = await listenLoopback(server, 0);
    t.after(() => { server.close(); server.closeAllConnections(); });
    return port;
  };
  const backend1Port = await makeBackend(instance1, token1, 'csrf-1');
  const backend2Port = await makeBackend(instance2, token2, 'csrf-2');

  const fakeTunnelScript = path.join(dir, 'fake-tunnel.mjs');
  fs.writeFileSync(fakeTunnelScript, `
    import net from 'node:net';
    const [forwardPort, targetPort, token, instance, workspace, mode, runtimeRemoved, expectedSize, delayFailMs] = process.argv.slice(2);
    if (runtimeRemoved === '1') {
      if (mode !== 'open') {
        if (Number(delayFailMs) > 0) await new Promise(resolve => setTimeout(resolve, Number(delayFailMs)));
        process.stderr.write('Reconnect from the environment chooser to prepare this SSH host again.\\n');
        process.exit(1);
      }
      process.stdout.write('\\nPAPILOT_SSH_UPLOAD\\n');
      const chunks = [];
      let received = 0;
      const needed = Number(expectedSize);
      await new Promise((resolve, reject) => {
        process.stdin.on('data', chunk => {
          chunks.push(chunk);
          received += chunk.length;
          if (received >= needed) resolve();
        });
        process.stdin.once('error', reject);
      });
      const uploaded = Buffer.concat(chunks).subarray(0, needed).toString('utf8');
      if (uploaded !== ${JSON.stringify(archiveBody)}) {
        process.stderr.write('The Papilot server upload did not match its checksum. Try connecting again.\\n');
        process.exit(1);
      }
      process.stderr.write('Reinstalled remote runtime.\\n');
    }
    const relay = net.createServer(client => {
      const upstream = net.connect(Number(targetPort), '127.0.0.1');
      client.pipe(upstream).pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    relay.listen(Number(forwardPort), '127.0.0.1', () => {
      process.stdout.write('\\nPAPILOT_SSH_READY:' + JSON.stringify({
        port: Number(targetPort), token, instance, workspace,
      }) + '\\n');
    });
    process.stdin.resume();
    process.on('SIGTERM', () => { relay.close(); process.exit(0); });
  `);

  let activeTunnel: ReturnType<typeof spawn> | undefined;
  let runtimeRemoved = false;
  let delayNextReconnectFailMs = 0;
  let initialUploadCount = 0;
  const initialProgress: string[] = [];
  const modes: string[] = [];
  const reconnectedEvents: Array<{ replaced: boolean }> = [];
  const abort = new AbortController();

  const session = await startSsh({
    host: 'lab',
    assets,
    port: 0,
    log: path.join(dir, 'ssh.log'),
    signal: abort.signal,
    reconnectDelayMs: 60,
    progress: text => initialProgress.push(text),
    whenUploading: () => { initialUploadCount++; },
    reconnected: info => reconnectedEvents.push(info),
    open: (_host, _script, args, forward) => {
      const mode = args[2] ?? '';
      modes.push(mode);
      const forwardedPort = String(forward?.split(':')[1] || '0');
      const useSecond = runtimeRemoved && mode === 'open';
      const targetPort = String(useSecond ? backend2Port : backend1Port);
      const token = useSecond ? token2 : token1;
      const instance = useSecond ? instance2 : instance1;
      const failDelay = runtimeRemoved && mode !== 'open' ? delayNextReconnectFailMs : 0;
      delayNextReconnectFailMs = 0;
      const child = spawn(process.execPath, [
        fakeTunnelScript,
        forwardedPort,
        targetPort,
        token,
        instance,
        workspace,
        mode,
        runtimeRemoved ? '1' : '0',
        String(Buffer.byteLength(archiveBody)),
        String(failDelay),
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      activeTunnel = child;
      return child;
    },
  });
  t.after(() => session.stop());

  const headers = { [DESKTOP_TOKEN]: session.key };
  const initialOrigin = session.origin;
  const env = { kind: 'ssh' as const, host: 'lab' };
  assert.deepEqual(modes, ['open']);
  initialProgress.length = 0;

  // Drop the tunnel and simulate removal of the remote runtime folder.
  runtimeRemoved = true;
  activeTunnel!.kill('SIGTERM');
  const waitUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
      await delay(20);
    }
  };

  // Automatic reconnect runs with allowInstall: false ('reconnect') and stays disconnected.
  await waitUntil(() => modes.length >= 2);
  assert.equal(modes[1], 'reconnect');
  assert.equal(session.connected(), false);

  // Manual Retry connection (session.reconnect() without allowInstall) also keeps allowInstall: false.
  assert.equal(await session.reconnect(), false);
  assert.ok(modes.slice(1).every(mode => mode === 'reconnect'), 'automatic and Retry reconnect must never run open/install');
  assert.equal(session.connected(), false);
  assert.equal(initialUploadCount, 0);

  // Same-host chooser reconnect passes allowInstall: true ('open'), uploads and reinstalls in place.
  const chooserProgress: string[] = [];
  let chooserUploads = 0;
  assert.equal(
    await reconnectExistingSsh({
      currentEnvironment: env,
      currentOrigin: initialOrigin,
      remote: session,
      target: env,
      signal: new AbortController().signal,
      progress: text => chooserProgress.push(text),
      whenUploading: () => { chooserUploads++; },
      allowInstall: true,
    }),
    'reconnected',
  );
  assert.equal(modes.at(-1), 'open');
  assert.equal(chooserUploads, 1, 'chooser reconnect must notify whenUploading for reinstall');
  assert.equal(initialUploadCount, 0, 'chooser reconnect must not notify stale initial whenUploading');
  assert.ok(chooserProgress.some(text => text.includes('Reinstalled remote runtime.')), 'chooser reconnect must stream progress to the chooser');
  assert.equal(initialProgress.length, 0, 'chooser reconnect must not stream progress to stale initial progress listener');
  assert.equal(session.origin, initialOrigin);
  assert.equal(session.connected(), true);
  assert.deepEqual(reconnectedEvents, [{ replaced: true }]);
  const recovered = await fetch(initialOrigin + '/api/state', { headers });
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { csrf: 'csrf-2', instance: instance2 });

  // Even when a background allowInstall: false reconnect is already in flight, chooser reconnect upgrades to allowInstall: true.
  const countBeforeCoalesce = modes.length;
  delayNextReconnectFailMs = 120;
  activeTunnel!.kill('SIGTERM');
  await waitUntil(() => modes.length > countBeforeCoalesce);
  assert.equal(modes.at(-1), 'reconnect');
  let coalescedUploads = 0;
  assert.equal(
    await reconnectExistingSsh({
      currentEnvironment: env,
      currentOrigin: initialOrigin,
      remote: session,
      target: env,
      signal: new AbortController().signal,
      whenUploading: () => { coalescedUploads++; },
      allowInstall: true,
    }),
    'reconnected',
  );
  assert.equal(modes.at(-1), 'open');
  assert.equal(coalescedUploads, 1);
  assert.equal(session.connected(), true);
});
