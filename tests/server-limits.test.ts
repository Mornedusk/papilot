import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Library } from '../src/server/library.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { revision } from '../src/server/manuscript-source.ts';
import type { ReviewSnapshot } from '../src/server/ai-review.ts';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS, type Task } from '../src/shared.ts';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

class FakeAgent extends EventEmitter {
  ready = false;
  async request() { return {}; }
  respond() {}
  reject() {}
  close() {}
}

const snapshots = {
  async run(file: string, key = 'key'): Promise<ReviewSnapshot> {
    const lines: ReviewSnapshot['lines'] = [];
    fs.readFileSync(file, 'latin1').split('\n').slice(1).reduce((page, text) => {
      if (text === '\f') return page + 1;
      if (text.trim()) lines.push({ id: `p${page + 1}-l${lines.filter(line => line.page === page).length + 1}`, page, text, rect: [0, 0, 1, 1] });
      return page;
    }, 0);
    if (!lines.length) throw new Error('This PDF has no selectable text to review.');
    return { key, lines };
  },
};

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-server-limits-'));
  const repo = path.join(dir, 'paper');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\cite{wadler}\n\\bibliography{refs}\n\\end{document}\n');
  fs.writeFileSync(path.join(repo, 'refs.bib'), '@article{wadler, title = {Linear types can change the world!}, doi = {10.1000/open}, year = 1990}\n');
  execFileSync('git', ['add', '--all'], { cwd: repo });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: repo });

  let receivedTaskSourceLength = 0;
  const reviewServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { file?: string; text?: string };
      receivedTaskSourceLength = typeof body.text === 'string' ? body.text.length : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        task: 'p-limits',
        csrf: 'review-token',
        closed: false,
        decisions: {},
        job: { id: 'source-job', status: 'done' },
        source: {
          round: 2,
          file: body.file ?? 'main.tex',
          revision: 'b'.repeat(64),
          text: 'saved\n',
          base: 'before\n',
          before: 'before\n',
          reviewed: false,
          reverted: [],
        },
      }));
    });
  });
  await new Promise<void>(resolve => reviewServer.listen(0, '127.0.0.1', resolve));
  const reviewPort = (reviewServer.address() as { port: number }).port;
  const review: ReviewClient = {
    url: `http://127.0.0.1:${reviewPort}`,
    token: 'review-token',
    get: async route => (route.includes('/jobs/') ? { status: 'done' } : {}) as any,
    post: async () => ({}) as any,
  };

  const store = new Store(':memory:');
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
  store.saveProject({ id: 'paper', name: 'Paper', path: repo, createdAt: 1 });
  const task: Task = {
    id: 'task-limits-1',
    projectId: 'paper',
    name: 'p-limits',
    title: 'Task',
    titleSource: 'manual',
    instructions: 'Edit.',
    worktree: repo,
    threadId: null,
    turnId: null,
    model: null,
    status: 'reviewing',
    createdAt: 1,
    updatedAt: 1,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  store.saveTask(task);

  const manuscripts = new Manuscripts();
  manuscripts.written = async () => 'tree-written';
  const libraryDir = path.join(dir, 'library');
  const library = new Library(libraryDir, { snapshots, findZotero: () => null });
  const listener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  const app = await buildApp({
    store,
    workspace,
    manuscripts,
    library,
    csrf: 'csrf-token',
    serialGit: gitQueue(),
    dist: null,
    version: 'test',
    connectReview: async () => review,
    listener,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  listener.port = Number(new URL(url).port);
  const headers = { origin: url, 'x-papilot-token': 'csrf-token' };

  return {
    dir,
    repo,
    libraryDir,
    app,
    url,
    headers,
    receivedTaskSourceLength: () => receivedTaskSourceLength,
    async close() {
      await app.close();
      await manuscripts.stop();
      workspace.close();
      store.close();
      library.stop();
      reviewServer.closeAllConnections();
      await new Promise<void>(resolve => reviewServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

test('standard JSON routes enforce global 4 MiB bodyLimit and reject application/octet-stream', async () => {
  const f = await setup();
  try {
    const injectHeaders = { host: new URL(f.url).host, ...f.headers, 'content-type': 'application/json' };
    const oversizedJson = JSON.stringify({ name: 'x'.repeat(5 * 1024 * 1024) });

    const renameRes = await f.app.inject({ method: 'POST', url: '/api/projects/paper/rename', headers: injectHeaders, payload: oversizedJson });
    assert.equal(renameRes.statusCode, 413);
    assert.match(renameRes.json().error, /too large/i);

    const folderRes = await f.app.inject({ method: 'POST', url: '/api/projects/paper/files/folder', headers: injectHeaders, payload: JSON.stringify({ path: 'a'.repeat(5 * 1024 * 1024) }) });
    assert.equal(folderRes.statusCode, 413);
    assert.match(folderRes.json().error, /too large/i);

    // Root buffered application/octet-stream parser is removed; non-binary routes return 415.
    const binaryToJsonRoute = await fetch(`${f.url}/api/projects/paper/rename`, {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(1024, 1),
    });
    assert.equal(binaryToJsonRoute.status, 415);
  } finally {
    await f.close();
  }
});

test('large buffered routes honor explicit per-route bodyLimit above the 4 MiB default', async () => {
  const f = await setup();
  try {
    const jsonHeaders = { ...f.headers, 'content-type': 'application/json' };
    const largeText = '% ' + 'a'.repeat(5 * 1024 * 1024) + '\n';

    // Manuscript source save (> 4 MiB) succeeds under its 64 MiB limit.
    const currentRevision = revision(fs.readFileSync(path.join(f.repo, 'main.tex')));
    const manuscriptSave = await fetch(`${f.url}/api/projects/paper/manuscript/source`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ id: 'large-manuscript-edit', file: 'main.tex', revision: currentRevision, text: largeText }),
    });
    assert.equal(manuscriptSave.status, 200, await manuscriptSave.clone().text());
    assert.equal(fs.readFileSync(path.join(f.repo, 'main.tex'), 'utf8'), largeText);

    // Task source save (> 4 MiB) succeeds under its 64 MiB limit.
    const taskSave = await fetch(`${f.url}/api/tasks/task-limits-1/source`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ id: 'large-task-edit', round: 1, file: 'main.tex', revision: 'a'.repeat(64), text: largeText }),
    });
    assert.equal(taskSave.status, 200, await taskSave.clone().text());
    assert.equal(f.receivedTaskSourceLength(), largeText.length);

    // Legacy base64 POST /api/imports accepts > 4 MiB JSON under its 90 MiB limit
    // (reaching path validation 400 rather than Fastify's 413).
    const legacyImport = await fetch(`${f.url}/api/imports`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'Big', files: [{ path: '../outside.tex', data: Buffer.alloc(4 * 1024 * 1024, 0x41).toString('base64') }] }),
    });
    assert.equal(legacyImport.status, 400);
    assert.match((await legacyImport.json() as { error: string }).error, /Invalid file path/);

    // Typst preview route allows > 4 MiB JSON (8 MiB cap) so MAX_TEXT_BYTES validation runs cleanly,
    // while payloads beyond 8 MiB are rejected by Fastify with 413.
    const injectHeaders = { host: new URL(f.url).host, ...jsonHeaders };
    const typstOverTextCap = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/typst-preview',
      headers: injectHeaders,
      payload: JSON.stringify({ document: 'main.typ', file: 'main.typ', text: 'a'.repeat(5 * 1024 * 1024) }),
    });
    assert.equal(typstOverTextCap.statusCode, 400);
    assert.match(typstOverTextCap.json().error, /too large for live preview/);

    const typstOverRouteCap = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/typst-preview',
      headers: injectHeaders,
      payload: JSON.stringify({ document: 'main.typ', file: 'main.typ', text: 'a'.repeat(9 * 1024 * 1024) }),
    });
    assert.equal(typstOverRouteCap.statusCode, 413);
  } finally {
    await f.close();
  }
});

test('streaming upload routes exceed global bodyLimit while rejecting multipart text fields and non-PDFs', async () => {
  const f = await setup();
  try {
    // /files/upload rejects text fields (fields: 0) with 413.
    const fieldOnlyForm = new FormData();
    fieldOnlyForm.append('extra', 'text-field');
    const rejectedFieldOnly = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: fieldOnlyForm });
    assert.equal(rejectedFieldOnly.status, 413);

    const textFieldForm = new FormData();
    textFieldForm.append('extra', 'text-field');
    textFieldForm.append('file', new Blob(['hello']), 'hello.txt');
    const rejectedField = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: textFieldForm });
    assert.equal(rejectedField.status, 413);

    // /files/upload streams files larger than global 4 MiB bodyLimit.
    const largeRepoFile = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 3)]);
    const fileForm = new FormData();
    fileForm.append('file', new Blob([largeRepoFile], { type: 'image/png' }), 'big.png');
    const uploadedFile = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: fileForm });
    assert.equal(uploadedFile.status, 200, await uploadedFile.clone().text());
    assert.equal(fs.statSync(path.join(f.repo, 'big.png')).size, largeRepoFile.length);

    // /attachments streams binary payloads larger than global 4 MiB bodyLimit.
    const largeAttachment = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 5)]);
    const uploadedAttachment = await fetch(`${f.url}/api/projects/paper/attachments`, {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/octet-stream', 'x-papilot-filename': 'large.png' },
      body: largeAttachment,
    });
    assert.equal(uploadedAttachment.status, 200, await uploadedAttachment.clone().text());
    assert.equal((await uploadedAttachment.json() as { size: number }).size, largeAttachment.length);

    // /library/pdf streams valid PDFs larger than global 4 MiB bodyLimit over real HTTP.
    const largePdf = Buffer.concat([Buffer.from('%PDF-1.4\nLinear types can change the world!\nPhilip Wadler\n'), Buffer.alloc(6 * 1024 * 1024, 0x20)]);
    const uploadedPdf = await fetch(`${f.url}/api/projects/paper/library/pdf`, {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/octet-stream', 'x-papilot-filename': 'wadler.pdf' },
      body: largePdf,
    });
    assert.equal(uploadedPdf.status, 200, await uploadedPdf.clone().text());
    assert.equal((await uploadedPdf.json() as { entry: string }).entry, 'refs.bib#wadler');

    // /library/pdf rejects non-PDF binary data cleanly over real HTTP without leaving temp files.
    const badPdf = await fetch(`${f.url}/api/projects/paper/library/pdf`, {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/octet-stream' },
      body: Buffer.from('<html>not a pdf</html>'),
    });
    assert.equal(badPdf.status, 400);
    assert.match((await badPdf.json() as { error: string }).error, /not a PDF/);
    assert.ok(!fs.readdirSync(path.join(f.libraryDir, 'files')).some(name => name.endsWith('.tmp')));
  } finally {
    await f.close();
  }
});
