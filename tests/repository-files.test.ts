import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Updates } from '../src/server/updates.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import { safeProjectPath } from '../src/server/repository-files.ts';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS } from '../src/shared.ts';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n');
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

function gitRepo(dir: string) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-dir/\n*.log\n');
  execFileSync('git', ['add', '--all'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-repo-files-'));
  const repo = path.join(dir, 'paper'), dist = path.join(dir, 'dist');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
  gitRepo(repo);

  const store = new Store(':memory:');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
  store.saveProject({ id: 'paper', name: 'Paper', path: repo, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '9.9.9', install: async () => '' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const manuscripts = new Manuscripts();
  const listener = { kind: 'local' as const, port: 0, publicOrigin: 'https://remote.example.ts.net', owner: 'owner@example' };
  const app = await buildApp({
    store, workspace, updates, diagnostics,
    systemRequirements: async () => ({ platform: 'linux', checks: [] }),
    latexInstallation: async () => null,
    phitexVersion: async () => null,
    manuscripts,
    csrf: 'csrf-token',
    serialGit: gitQueue(),
    dist,
    version: '9.9.9',
    connectReview: async () => review,
    listener,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  listener.port = Number(new URL(url).port);
  const state = await (await fetch(url + '/api/state')).json() as { csrf: string };
  const headers = { origin: url, 'x-papilot-token': state.csrf };
  return {
    dir, repo, app, url, headers,
    async close() {
      updates.close();
      await app.close();
      await manuscripts.stop();
      workspace.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

test('project files support streaming multipart uploads (single, folder, large, overwrite) and guard .git/traversal', async () => {
  const f = await setup();
  try {
    // Upload multiple files + nested paths into figures/
    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'arch.png');
    form.append('file', new Blob([PDF], { type: 'application/pdf' }), 'plots/curve.pdf');
    form.append('file', new Blob(['ignored mac junk']), '.DS_Store');
    const uploaded = await fetch(`${f.url}/api/projects/paper/files/upload?dir=figures`, { method: 'POST', headers: f.headers, body: form });
    assert.equal(uploaded.status, 200);
    const body = await uploaded.json() as { uploaded: string[]; files: { path: string }[]; folders: string[] };
    assert.deepEqual(body.uploaded, ['figures/arch.png', 'figures/plots/curve.pdf']);
    assert.ok(body.files.some(file => file.path === 'figures/arch.png'));
    assert.ok(body.files.some(file => file.path === 'figures/plots/curve.pdf'));
    assert.ok(!body.files.some(file => file.path.includes('.DS_Store')));
    assert.ok(body.folders.includes('figures'));
    assert.ok(body.folders.includes('figures/plots'));
    assert.deepEqual(fs.readFileSync(path.join(f.repo, 'figures/arch.png')), PNG);
    assert.deepEqual(fs.readFileSync(path.join(f.repo, 'figures/plots/curve.pdf')), PDF);

    // Overwrite an existing file atomically and upload a >5 MB file with no size cap.
    const big = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 7)]);
    const bigForm = new FormData();
    bigForm.append('file', new Blob([big], { type: 'image/png' }), 'arch.png');
    const bigRes = await fetch(`${f.url}/api/projects/paper/files/upload?dir=figures`, { method: 'POST', headers: f.headers, body: bigForm });
    assert.equal(bigRes.status, 200);
    assert.equal(fs.statSync(path.join(f.repo, 'figures/arch.png')).size, big.length);

    // Guardrails: reject writes into .git (directly or via an in-repo symlink) or outside the project folder.
    for (const bad of ['../escape.tex', '.git/config', 'sub/../../escape.tex']) {
      assert.throws(() => safeProjectPath(f.repo, bad), /paper folder|\.git|valid file path/);
    }
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(f.repo, '.git'), path.join(f.repo, 'git-link'));
      assert.throws(() => safeProjectPath(f.repo, 'git-link/config'), /\.git/);
      fs.unlinkSync(path.join(f.repo, 'git-link'));

      // Replacing an existing executable script preserves its mode bits on POSIX.
      const scriptPath = path.join(f.repo, 'build.sh');
      fs.writeFileSync(scriptPath, '#!/bin/sh\necho old\n', { mode: 0o755 });
      const scriptForm = new FormData();
      scriptForm.append('file', new Blob(['#!/bin/sh\necho new\n']), 'build.sh');
      const scriptRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: scriptForm });
      assert.equal(scriptRes.status, 200);
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755);
      fs.unlinkSync(scriptPath);
    }
    const badDir = new FormData();
    badDir.append('file', new Blob(['x']), 'a.txt');
    const badDirRes = await fetch(`${f.url}/api/projects/paper/files/upload?dir=.git`, { method: 'POST', headers: f.headers, body: badDir });
    assert.equal(badDirRes.status, 400);
    assert.equal(fs.existsSync(path.join(f.repo, '.git/a.txt')), false);

    // Multipart text fields are rejected (fields: 0), while streaming file uploads above the JSON limit succeed.
    const fieldOnly = new FormData();
    fieldOnly.append('dir', 'figures');
    const fieldOnlyRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: fieldOnly });
    assert.equal(fieldOnlyRes.status, 413);

    const mixedForm = new FormData();
    mixedForm.append('note', 'unexpected text field');
    mixedForm.append('file', new Blob(['x']), 'mixed.txt');
    const mixedRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: mixedForm });
    assert.equal(mixedRes.status, 413);
    fs.rmSync(path.join(f.repo, 'mixed.txt'), { force: true });

    // Missing CSRF token is still rejected on mutating upload requests.
    const noCsrf = new FormData();
    noCsrf.append('file', new Blob(['x']), 'x.txt');
    const noCsrfRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: { origin: f.url }, body: noCsrf });
    assert.equal(noCsrfRes.status, 403);
  } finally { await f.close(); }
});

test('project files support folder creation, rename, delete, raw preview/download, symlinks and remote reveal guard', async () => {
  const f = await setup();
  try {
    const json = { ...f.headers, 'content-type': 'application/json' };

    // Create empty folder and verify it appears in folders while ignored folders stay hidden.
    fs.mkdirSync(path.join(f.repo, 'ignored-dir'), { recursive: true });
    const created = await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets/raw' }) });
    assert.equal(created.status, 200);
    const createdBody = await created.json() as { path: string; folders: string[] };
    assert.equal(createdBody.path, 'assets/raw');
    assert.ok(createdBody.folders.includes('assets'));
    assert.ok(createdBody.folders.includes('assets/raw'));
    assert.ok(!createdBody.folders.includes('ignored-dir'));

    // Reject creating a folder on top of an existing file or inside .git.
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'main.tex' }) })).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: '.git/sub' }) })).status, 400);

    // Add files, test raw preview (inline PNG/PDF, attachment binary, explicit download=1, symlink inside repo).
    fs.writeFileSync(path.join(f.repo, 'assets/fig.png'), PNG);
    fs.writeFileSync(path.join(f.repo, 'assets/plot.pdf'), PDF);
    fs.writeFileSync(path.join(f.repo, 'assets/data.bin'), Buffer.from([1, 2, 3, 4]));
    const external = path.join(f.dir, 'external.png');
    fs.writeFileSync(external, PNG);
    fs.symlinkSync(external, path.join(f.repo, 'assets/linked.png'));

    const rawPng = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/fig.png')}`);
    assert.equal(rawPng.status, 200);
    assert.equal(rawPng.headers.get('content-type'), 'image/png');
    assert.match(rawPng.headers.get('content-disposition') || '', /^inline;/);

    const rawDownload = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/fig.png')}&download=1`);
    assert.equal(rawDownload.status, 200);
    assert.match(rawDownload.headers.get('content-disposition') || '', /^attachment;/);

    const rawPdf = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/plot.pdf')}`);
    assert.equal(rawPdf.status, 200);
    assert.equal(rawPdf.headers.get('content-type'), 'application/pdf');
    assert.match(rawPdf.headers.get('content-disposition') || '', /^inline;/);

    const rawBin = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/data.bin')}`);
    assert.equal(rawBin.status, 200);
    assert.match(rawBin.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(rawBin.headers.get('x-content-type-options'), 'nosniff');
    assert.match(rawBin.headers.get('content-security-policy') || '', /sandbox/);

    const rawSymlink = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/linked.png')}`);
    assert.equal(rawSymlink.status, 200);
    assert.deepEqual(Buffer.from(await rawSymlink.arrayBuffer()), PNG);

    assert.equal((await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('../external.png')}`)).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('.git/config')}`)).status, 400);

    // Rename file, case-only rename, and rename/delete an external-target symlink entry safely (without deleting its external target).
    const renamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets/fig.png', to: 'figures/fig1.png' }) });
    assert.equal(renamed.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'assets/fig.png')), false);
    assert.equal(fs.existsSync(path.join(f.repo, 'figures/fig1.png')), true);
    const caseRenamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/fig1.png', to: 'figures/FIG1.png' }) });
    assert.equal(caseRenamed.status, 200);
    const caseRenamedBack = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/FIG1.png', to: 'figures/fig1.png' }) });
    assert.equal(caseRenamedBack.status, 200);
    const symlinkRenamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets/linked.png', to: 'assets/linked-renamed.png' }) });
    assert.equal(symlinkRenamed.status, 200);
    const symlinkDeleted = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets/linked-renamed.png' }) });
    assert.equal(symlinkDeleted.status, 200);
    assert.equal(fs.existsSync(external), true, 'deleting a symlink entry inside the repo must not remove its external target');
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets', to: 'assets/nested' }) })).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/fig1.png', to: 'main.tex' }) })).status, 400);

    // Delete file and non-empty folder; reject deleting .git.
    const delFile = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'figures/fig1.png' }) });
    assert.equal(delFile.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'figures/fig1.png')), false);
    const delFolder = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets' }) });
    assert.equal(delFolder.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'assets')), false);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: '.git' }) })).status, 400);

    // Leading-space filename must not collide with the trimmed sibling on POSIX.
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(f.repo, ' notes.tex'), 'spaced');
      fs.writeFileSync(path.join(f.repo, 'notes.tex'), 'plain');
      const delSpaced = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: ' notes.tex' }) });
      assert.equal(delSpaced.status, 200);
      assert.equal(fs.existsSync(path.join(f.repo, ' notes.tex')), false);
      assert.equal(fs.existsSync(path.join(f.repo, 'notes.tex')), true);
      fs.unlinkSync(path.join(f.repo, 'notes.tex'));
    }

    // Oversized JSON payloads (> 4 MiB global bodyLimit) are rejected on standard routes with 413.
    const oversized = JSON.stringify({ path: 'a'.repeat(5 * 1024 * 1024) });
    const tooLargeFolder = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/files/folder',
      headers: { host: new URL(f.url).host, ...json },
      payload: oversized,
    });
    assert.equal(tooLargeFolder.statusCode, 413);

    // Non-local reveal (e.g. forwarded by Tailscale) returns unavailable instead of executing an OS opener.
    const remoteReveal = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/files/reveal',
      headers: { host: 'remote.example.ts.net', origin: 'https://remote.example.ts.net', 'tailscale-user-login': 'owner@example', 'x-papilot-token': f.headers['x-papilot-token'], 'content-type': 'application/json' },
      payload: { path: 'main.tex' },
    });
    assert.equal(remoteReveal.statusCode, 200);
    assert.deepEqual(remoteReveal.json(), { unavailable: true });
  } finally { await f.close(); }
});
