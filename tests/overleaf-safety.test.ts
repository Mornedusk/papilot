import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { insert, setup, until } from './fixtures/overleaf-sync-setup.ts';
import { PaperSync } from '../src/server/overleaf/engine.ts';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('an acknowledgement never uploads a file through a replaced directory', async context => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addDoc('sections/intro.tex', 'Intro\n'); });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  t.server.hold = true;
  t.write('sections/intro.tex', 'Safe local edit\n');
  await until(() => t.server.text('sections/intro.tex') === 'Safe local edit\n', 'the unacknowledged edit');
  const outside = path.join(path.dirname(t.root), 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'intro.tex'), 'PRIVATE SECRET\n');
  fs.renameSync(path.join(t.root, 'sections'), path.join(path.dirname(t.root), 'saved-sections'));
  fs.symlinkSync(outside, path.join(t.root, 'sections'), 'junction');
  t.server.release();
  await pause(2500);
  assert.equal(t.server.text('sections/intro.tex'), 'Safe local edit\n');
  assert.equal(fs.readFileSync(path.join(outside, 'intro.tex'), 'utf8'), 'PRIVATE SECRET\n');
});

test('remote edits pause immediately when Git starts merging', async context => {
  let merging = false;
  const t = await setup(server => server.addDoc('main.tex', 'Main\n'), { busy: () => merging });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  merging = true;
  const conflict = '<<<<<<< HEAD\nMine\n=======\nTheirs\n>>>>>>> branch\n';
  t.write('main.tex', conflict);
  t.server.edit('main.tex', () => [{ p: 0, i: 'Remote ' }]);
  await until(() => sync.state === 'paused', 'the Git pause');
  assert.equal(t.read('main.tex'), conflict);
  assert.equal(t.server.text('main.tex'), 'Remote Main\n');
  t.write('main.tex', 'Main resolved\n');
  merging = false;
  sync.retry();
  await until(() => t.server.text('main.tex') === 'Remote Main resolved\n' && t.read('main.tex') === 'Remote Main resolved\n', 'convergence after Git finishes');
});

test('a remote file arriving while the paper folder is missing cannot recreate it', async context => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addDoc('intro.tex', 'Intro\n'); });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  fs.renameSync(t.root, t.root + '-moved');
  t.server.addDoc('new.tex', 'New\n');
  await pause(2500);
  assert.equal(fs.existsSync(t.root), false);
  assert.deepEqual(t.server.paths(), ['intro.tex', 'main.tex', 'new.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE')));
  fs.renameSync(t.root + '-moved', t.root);
  sync.retry();
  await until(() => t.read('new.tex') === 'New\n' && sync.state === 'synced', 'recovery of the original folder');
});

test('Git starting during a remote edit preserves the pending remote text on resume', async context => {
  let merging = false;
  const t = await setup(server => server.addDoc('main.tex', 'Main text ends.\n'), { busy: () => merging });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  // A fresh save makes readStable wait while the remote edit is processed.
  const readFile = fs.readFileSync;
  let armed = true;
  context.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const data = readFile(...args);
    if (armed && args[0] === path.join(t.root, 'main.tex')) { armed = false; queueMicrotask(() => { merging = true; }); }
    return data;
  });
  t.write('main.tex', 'Main text ends. local\n');
  t.server.edit('main.tex', () => [{ p: 0, i: 'Remote ' }]);
  await until(() => sync.state === 'paused', 'the pause during the read');
  assert.equal(t.read('main.tex'), 'Main text ends. local\n');
  t.write('main.tex', 'Main text ends. resolved\n');
  merging = false;
  sync.retry();
  await until(() => sync.state === 'synced' && t.read('main.tex') === 'Remote Main text ends. resolved\n' && t.server.text('main.tex') === 'Remote Main text ends. resolved\n', 'both edits after resuming');
});

test('an unreadable subfolder is never treated as deleted', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async context => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addDoc('sections/intro.tex', 'Intro\n'); });
  const sync = t.sync().start();
  context.after(async () => { fs.chmodSync(path.join(t.root, 'sections'), 0o755); await t.close(sync); });
  await until(() => sync.state === 'synced', 'the first sync');
  fs.chmodSync(path.join(t.root, 'sections'), 0o000);
  await pause(2500);
  assert.deepEqual(t.server.paths(), ['main.tex', 'sections/intro.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE')));
});

test('a binary edited during a download is saved before the remote version replaces it', async context => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addFile('fig.png', Buffer.from('original')); });
  let sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  t.server.addFile('fig.png', Buffer.from('remote replacement'));
  let changed = false;
  t.server.before = (method, route) => {
    if (!changed && method === 'GET' && route.includes('/file/')) { changed = true; t.write('fig.png', 'local edit during download'); }
  };
  sync = t.sync().start();
  await until(() => changed && sync.state === 'synced', 'the downloaded file');
  assert.equal(t.read('fig.png'), 'remote replacement');
  const conflict = sync.status('paper').conflicts.find(item => item.path === 'fig.png');
  assert.ok(conflict, 'the competing local edit is saved');
  await sync.useMine(conflict.id);
  assert.equal(t.read('fig.png'), 'local edit during download');
});

test('an unreadable binary stays on Overleaf when reconnecting', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async context => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addFile('fig.png', Buffer.from([1, 2, 3])); });
  let sync = t.sync().start();
  context.after(async () => { fs.chmodSync(path.join(t.root, 'fig.png'), 0o644); await t.close(sync); });
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  fs.chmodSync(path.join(t.root, 'fig.png'), 0o000);
  sync = t.sync().start();
  await until(() => sync.state === 'synced' && sync.status('paper').skipped.includes('fig.png'), 'the unreadable file set aside');
  assert.deepEqual(t.server.paths(), ['fig.png', 'main.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE')));
});

test('Use mine restores a text conflict after Overleaf clears the whole file', async context => {
  const t = await setup(server => server.addDoc('main.tex', 'original text'));
  let sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  t.write('main.tex', 'local rewrite');
  t.server.edit('main.tex', text => [{ p: 0, d: text }]);
  sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the conflict');
  assert.equal(t.read('main.tex'), '');
  const [conflict] = sync.status('paper').conflicts;
  assert.ok(conflict);
  await sync.useMine(conflict.id);
  await until(() => t.server.text('main.tex') === 'local rewrite', 'the restored text');
});

test('a folder left with only build output deletes nothing on Overleaf when Papilot starts', async () => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addDoc('sections/intro.tex', 'Intro\n'); server.addFile('fig.png', Buffer.from([1, 2, 3])); });
  let sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  // A branch without the sources, with the last build's output left over.
  for (const file of ['main.tex', 'sections/intro.tex', 'fig.png']) fs.rmSync(path.join(t.root, file));
  t.write('main.pdf', '%PDF'); t.write('main.log', 'log'); t.write('main.aux', 'aux');
  sync = t.sync().start();
  await until(() => sync.state === 'paused', 'the pause');
  await pause(2000);
  assert.deepEqual(t.server.paths(), ['fig.png', 'main.tex', 'sections/intro.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE')));
  await t.close(sync);
});

test('renaming the folder that holds the paper moves the files on Overleaf, keeping their history', async () => {
  const t = await setup(server => { server.addDoc('paper/main.tex', 'Main\n'); server.addDoc('paper/intro.tex', 'Intro\n'); server.addFile('paper/fig.png', Buffer.from([1, 2, 3])); });
  const sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the first sync');
  const ids = ['paper/main.tex', 'paper/intro.tex', 'paper/fig.png'].map(file => t.server.byPath(file)!.entity.id);
  fs.renameSync(path.join(t.root, 'paper'), path.join(t.root, 'manuscript'));
  await until(() => t.server.paths().join() === 'manuscript/fig.png,manuscript/intro.tex,manuscript/main.tex', 'the moves');
  assert.deepEqual(['manuscript/main.tex', 'manuscript/intro.tex', 'manuscript/fig.png'].map(file => t.server.byPath(file)!.entity.id), ids);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
  await t.close(sync);
});

test('a coauthor renaming a file onto a local file Papilot does not sync never uploads that file', async () => {
  const t = await setup(server => { server.addDoc('main.tex', 'Main\n'); server.addDoc('draft.tex', 'Coauthor draft\n'); }, { ignored: ['notes.tex'] });
  const sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the first sync');
  t.write('notes.tex', 'PRIVATE: my reviewer notes\n');
  await pause(1500);
  t.server.rename('draft.tex', 'notes.tex');
  await until(() => t.read('notes.tex') === 'Coauthor draft\n', 'the coauthor’s file under its new name');
  await pause(2500);
  assert.equal(t.server.text('notes.tex'), 'Coauthor draft\n');
  assert.deepEqual(t.server.paths(), ['main.tex', 'notes.tex']);
  assert.ok(sync.status('paper').conflicts.some(conflict => conflict.path === 'notes.tex'), 'the private file is kept to put back');
  await t.close(sync);
});

test('a file whose merge cannot be written is set aside without undoing the coauthor’s edit', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const t = await setup(server => { server.addDoc('main.tex', 'one\ntwo\nthree\n'); });
  let sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  t.server.forgetUpdates();
  t.server.edit('main.tex', doc => [{ p: doc.length, i: 'coauthor four\n' }]);
  t.write('main.tex', 'ONE\ntwo\nthree\n');
  fs.chmodSync(t.root, 0o555);
  try {
    sync = t.sync().start();
    await until(() => sync.state === 'synced' && sync.status('paper').skipped.includes('main.tex'), 'the file set aside');
    await pause(2500);
    assert.equal(t.server.text('main.tex'), 'one\ntwo\nthree\ncoauthor four\n');
  } finally { fs.chmodSync(t.root, 0o755); }
  await t.close(sync);
});

test('a burst of coauthor edits reaches the file at once', async () => {
  const t = await setup(server => { server.addDoc('main.tex', 'start\n'); });
  const sync = t.sync().start();
  await until(() => sync.state === 'synced', 'the first sync');
  for (let i = 0; i < 60; i++) t.server.edit('main.tex', insert('start', ` ${i}`));
  const sent = Date.now();
  await until(() => t.read('main.tex') === t.server.text('main.tex'), 'the burst in the file', 8000);
  assert.ok(Date.now() - sent < 3000, `the burst took ${Date.now() - sent} ms`);
  await t.close(sync);
});

test('a live file or document differing only in case stays on Overleaf without disturbing the synced copy', async context => {
  const t = await setup(server => {
    server.addDoc('Main.tex', 'Upper main\n');
    server.addFile('Fig.png', Buffer.from([1, 2, 3, 4]));
  });
  let statuses = 0;
  const sync = t.sync(new PaperSync(t.link, t.root, t.store, { changed: () => {}, busy: () => false, ignored: async () => new Set(), status: () => { statuses++; } })).start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  const before = statuses;
  t.server.addDoc('main.tex', 'Lower main\n');
  t.server.addFile('fig.png', Buffer.from([9, 8, 7, 6]));
  await until(() => sync.status('paper').skipped.includes('main.tex') && sync.status('paper').skipped.includes('fig.png'), 'the colliding entries skipped');
  assert.ok(statuses >= before + 2, 'status updates when live entries are skipped');
  await pause(2500);
  assert.deepEqual(fs.readdirSync(t.root).sort(), ['Fig.png', 'Main.tex']);
  assert.equal(t.read('Main.tex'), 'Upper main\n');
  assert.deepEqual(fs.readFileSync(path.join(t.root, 'Fig.png')), Buffer.from([1, 2, 3, 4]));
  assert.equal(t.server.text('Main.tex'), 'Upper main\n');
  assert.equal(t.server.text('main.tex'), 'Lower main\n');
  assert.deepEqual((t.server.byPath('Fig.png')!.entity as { data: Buffer }).data, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual((t.server.byPath('fig.png')!.entity as { data: Buffer }).data, Buffer.from([9, 8, 7, 6]));
  assert.deepEqual(t.server.paths(), ['Fig.png', 'Main.tex', 'fig.png', 'main.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
  t.write('Main.tex', 'Upper main edited\n');
  await until(() => t.server.text('Main.tex') === 'Upper main edited\n', 'edits to the synced copy still reach Overleaf');
  assert.equal(t.server.text('main.tex'), 'Lower main\n');
});

test('a coauthor renaming or moving a file onto a synced path in another case leaves the synced copy intact', async context => {
  const t = await setup(server => {
    server.addDoc('Main.tex', 'Upper main\n');
    server.addDoc('other.tex', 'Other doc\n');
    server.addDoc('Sections/Intro.tex', 'Upper intro\n');
    server.addDoc('drafts/intro.tex', 'Lower intro\n');
  });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  t.server.rename('other.tex', 'main.tex');
  t.server.move('drafts/intro.tex', 'Sections');
  await until(() => sync.status('paper').skipped.includes('main.tex') && sync.status('paper').skipped.includes('Sections/intro.tex') && !fs.existsSync(path.join(t.root, 'other.tex')) && !fs.existsSync(path.join(t.root, 'drafts/intro.tex')), 'the colliding entities leaving sync');
  await pause(2500);
  assert.deepEqual(fs.readdirSync(t.root).sort(), ['Main.tex', 'Sections']);
  assert.deepEqual(fs.readdirSync(path.join(t.root, 'Sections')), ['Intro.tex']);
  assert.equal(t.read('Main.tex'), 'Upper main\n');
  assert.equal(t.read('Sections/Intro.tex'), 'Upper intro\n');
  assert.equal(t.server.text('Main.tex'), 'Upper main\n');
  assert.equal(t.server.text('main.tex'), 'Other doc\n');
  assert.equal(t.server.text('Sections/Intro.tex'), 'Upper intro\n');
  assert.equal(t.server.text('Sections/intro.tex'), 'Lower intro\n');
  assert.deepEqual(t.server.paths(), ['Main.tex', 'Sections/Intro.tex', 'Sections/intro.tex', 'main.tex']);
  assert.deepEqual(sync.status('paper').conflicts.map(conflict => conflict.path).sort(), ['drafts/intro.tex', 'other.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
});

test('a live folder colliding in case with a synced folder stays on Overleaf without disturbing the synced copy', async context => {
  const t = await setup(server => {
    server.addDoc('Sections/intro.tex', 'Intro\n');
    server.addDoc('Drafts/part.tex', 'Part\n');
    server.addDoc('loose.tex', 'Loose\n');
    server.addDoc('second.tex', 'Second\n');
  });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  t.server.addDoc('sections/other.tex', 'Other\n');
  await until(() => sync.status('paper').skipped.includes('sections'), 'the colliding folder skipped');
  t.server.move('loose.tex', 'sections');
  t.server.rename('Drafts', 'SECTIONS');
  t.server.move('second.tex', 'SECTIONS');
  await until(() => sync.status('paper').skipped.includes('SECTIONS')
    && sync.status('paper').skipped.includes('sections/loose.tex')
    && sync.status('paper').skipped.includes('SECTIONS/second.tex')
    && !fs.existsSync(path.join(t.root, 'Drafts'))
    && !fs.existsSync(path.join(t.root, 'loose.tex'))
    && !fs.existsSync(path.join(t.root, 'second.tex')), 'the colliding folder and moved files leaving sync');
  await pause(2500);
  assert.deepEqual(fs.readdirSync(t.root), ['Sections']);
  assert.deepEqual(fs.readdirSync(path.join(t.root, 'Sections')), ['intro.tex']);
  assert.equal(t.read('Sections/intro.tex'), 'Intro\n');
  assert.equal(t.server.text('Sections/intro.tex'), 'Intro\n');
  assert.equal(t.server.text('sections/other.tex'), 'Other\n');
  assert.equal(t.server.text('sections/loose.tex'), 'Loose\n');
  assert.equal(t.server.text('SECTIONS/part.tex'), 'Part\n');
  assert.equal(t.server.text('SECTIONS/second.tex'), 'Second\n');
  assert.deepEqual(t.server.paths(), ['SECTIONS/part.tex', 'SECTIONS/second.tex', 'Sections/intro.tex', 'sections/loose.tex', 'sections/other.tex']);
  assert.deepEqual(sync.status('paper').conflicts.map(conflict => conflict.path).sort(), ['Drafts/part.tex', 'loose.tex', 'second.tex']);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
});

test('a case-only rename of a synced document or folder still renames it in place', async context => {
  const t = await setup(server => {
    server.addDoc('Main.tex', 'Main text\n');
    server.addDoc('Sections/intro.tex', 'Intro\n');
  });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  t.server.rename('Main.tex', 'main.tex');
  t.server.rename('Sections', 'sections');
  await until(() => fs.readdirSync(t.root).includes('main.tex') && fs.readdirSync(t.root).includes('sections'), 'the case-only renames');
  await pause(2500);
  assert.deepEqual(fs.readdirSync(t.root).sort(), ['main.tex', 'sections']);
  assert.equal(t.read('main.tex'), 'Main text\n');
  assert.equal(t.read('sections/intro.tex'), 'Intro\n');
  assert.deepEqual(t.server.paths(), ['main.tex', 'sections/intro.tex']);
  assert.deepEqual(sync.status('paper').skipped, []);
  assert.deepEqual(sync.status('paper').conflicts, []);
  t.write('main.tex', 'Main text updated\n');
  t.write('sections/intro.tex', 'Intro updated\n');
  await until(() => t.server.text('main.tex') === 'Main text updated\n' && t.server.text('sections/intro.tex') === 'Intro updated\n', 'edits after the case-only renames');
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
});

test('reconnecting when a synced folder collides in case keeps its local files and base intact', async context => {
  const t = await setup(server => {
    server.addDoc('main.tex', 'Main\n');
    server.addDoc('Sections/methods.tex', 'Methods v1\n');
    server.addDoc('Sections/results.tex', 'Results v1\n');
  });
  let sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  await sync.stop();
  t.write('Sections/results.tex', 'Results local edit\n');
  t.write('Sections/extra.tex', 'Extra local\n');
  // A document named `sections` collides with folder `Sections` during flatten().
  t.server.addDoc('sections', 'Doc named sections\n');
  sync = t.sync().start();
  await until(() => sync.state === 'synced' && sync.status('paper').skipped.includes('Sections'), 'reconnect with the colliding folder skipped');
  // Live ticks must also keep files under the skipped folder local.
  t.write('Sections/extra.tex', 'Extra live edit\n');
  await pause(2500);
  assert.equal(t.read('Sections/methods.tex'), 'Methods v1\n');
  assert.equal(t.read('Sections/results.tex'), 'Results local edit\n');
  assert.equal(t.read('Sections/extra.tex'), 'Extra live edit\n');
  assert.equal(t.server.text('Sections/methods.tex'), 'Methods v1\n');
  assert.equal(t.server.text('Sections/results.tex'), 'Results v1\n');
  assert.equal(t.server.byPath('Sections/extra.tex'), null);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload') || request.endsWith('/folder')));
  const base = t.store.base(t.link.id);
  assert.ok(base['Sections/methods.tex'], 'unchanged file inside skipped folder keeps its base');
  assert.ok(base['Sections/results.tex'], 'edited file inside skipped folder keeps its base');
  assert.equal(t.store.baseText(t.link.id, base['Sections/methods.tex'].hash), 'Methods v1\n');
  assert.equal(t.store.baseText(t.link.id, base['Sections/results.tex'].hash), 'Results v1\n');
});

test('a live move into an unknown folder reconnects instead of dropping the synced file', async context => {
  const t = await setup(server => {
    server.addDoc('main.tex', 'Main\n');
    server.addDoc('draft.tex', 'Draft content\n');
  });
  const sync = t.sync().start();
  context.after(() => t.close(sync));
  await until(() => sync.state === 'synced', 'the first sync');
  const draft = t.server.byPath('draft.tex')!;
  const archive = { kind: 'folder' as const, id: 'a'.repeat(24), name: 'archive', children: [draft.entity] };
  draft.parent.children.splice(draft.parent.children.indexOf(draft.entity), 1);
  t.server.root.children.push(archive);
  // Broadcast only the move without reciveNewFolder, simulating a missed/raced folder creation.
  t.server.broadcast('reciveEntityMove', [draft.entity.id, archive.id]);
  await until(() => sync.state === 'offline', 'reconnect triggered by unknown destination folder');
  await until(() => sync.state === 'synced' && t.read('archive/draft.tex') === 'Draft content\n', 'recovery after reconnect', 15000);
  assert.equal(t.read('draft.tex'), undefined);
  assert.equal(t.server.text('archive/draft.tex'), 'Draft content\n');
  assert.deepEqual(t.server.paths(), ['archive/draft.tex', 'main.tex']);
  assert.deepEqual(sync.status('paper').conflicts, []);
  assert.deepEqual(sync.status('paper').skipped, []);
  assert.ok(!t.server.requests.some(request => request.startsWith('DELETE') || request.includes('/upload')));
});
