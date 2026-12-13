import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PaperImports, inspectPaper, openFolder, prepareRepository, documentFiles } from '../src/server/imports.ts';
import { Manuscripts } from '../src/server/manuscript.ts';

const source = '\\documentclass{article}\n\\begin{document}\nHello paper.\n\\end{document}\n';
const data = (text: string) => Buffer.from(text).toString('base64');
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture() {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-import-'))), root = path.join(directory, 'original'); fs.mkdirSync(root);
  const manuscripts = new Manuscripts(); let result: 'ready' | 'failed' = 'failed', calls = 0;
  manuscripts.state = async () => { calls++; return { git: {} as any, build: { status: result, current: result === 'ready', error: result === 'failed' ? 'Missing package.sty' : undefined } }; };
  const imports = new PaperImports(manuscripts, path.join(directory, 'data'));
  const instances = new Set([imports]);
  const builders = new Set([manuscripts]);
  const track = (value: PaperImports) => { instances.add(value); return value; };
  const trackManuscripts = (value: Manuscripts) => { builders.add(value); return value; };
  // Register with t.after so a cleanup error cannot hide the original assertion.
  const close = async () => {
    // A timed-out assertion must not delete a running Git/TeX process's files.
    const started = performance.now();
    while ([...instances].some(value => value.busy) || [...builders].some(value => value.busyForUpdate)) {
      if (performance.now() - started >= 60000) throw new Error(`Import cleanup timed out; retained ${directory}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { directory, root, imports, manuscripts, track, trackManuscripts, close, calls: () => calls, ready: () => { result = 'ready'; } };
}
async function settled(imports: PaperImports, id: string, timeout = 30000) {
  // Several Git commands can exceed six seconds on a busy Windows CI host.
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) { const value = imports.get(id); if (!['building', 'repairing'].includes(value.phase)) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Import did not settle within ${timeout}ms (phase: ${imports.get(id).phase})`);
}
// Construct a stored ZIP so malicious names can be tested without trusting an archiver.
function archive(name: string, text = source, mode = 0o100644, size?: number) {
  const filename = Buffer.from(name), body = Buffer.from(text), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(size ?? body.length, 22); local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(size ?? body.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE((mode << 16) >>> 0, 38);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + body.length, 16);
  return Buffer.concat([local, filename, body, central, filename, end]);
}

test('folder upload preserves binary assets, unwraps export folder, and detects nested mains', async t => {
  const f = fixture();
  try {
    const binary = Buffer.from([0, 255, 4, 0, 128]);
    const value = await f.imports.create({ name: 'My paper', files: [{ path: 'export/docs/main.tex', data: data(source) }, { path: 'export/figures/image.png', data: binary.toString('base64') }, { path: 'export/.git/config', data: data('never import git config') }, { path: 'export/.GIT/hooks/post-checkout', data: data('never import hooks') }] });
    assert.equal(value.main, 'docs/main.tex'); assert.equal(value.name, 'My paper'); assert.equal(value.copied, true);
    assert.deepEqual(fs.readFileSync(path.join(value.path, 'figures/image.png')), binary);
    assert.equal(fs.existsSync(path.join(value.path, '.git')), false);
    assert.equal((await f.imports.build(value.id, {})).phase, 'building');
    const failed = await settled(f.imports, value.id); assert.equal(failed.phase, 'failed'); assert.equal(failed.versioned, true);
    assert.ok(git(value.path, 'rev-parse', 'HEAD')); assert.equal(f.calls(), 1);
    const recovered = f.track(new PaperImports(f.manuscripts, path.join(f.directory, 'data'))); assert.equal(recovered.get(value.id).error, 'Missing package.sty');
    f.ready(); await recovered.build(value.id, {}); assert.equal((await settled(recovered, value.id)).phase, 'ready');
    const project = { id: 'paper', path: value.path, name: value.name, createdAt: 1 };
    assert.deepEqual(await recovered.finish(value.id, async () => project), project);
    assert.deepEqual(await recovered.finish(value.id, async () => project), project, 'Finalization is retryable');
  } finally { t.after(f.close); }
});

test('ZIP import unwraps source and rejects traversal, symlinks, size mismatches and invalid archives', async t => {
  const f = fixture();
  try {
    const value = await f.imports.create({ zip: archive('export/main.tex').toString('base64') }); assert.equal(value.main, 'main.tex');
    for (const zip of [archive('../outside.tex'), archive('/absolute.tex'), archive('link.tex', 'outside', 0o120777), archive('large.tex', '', 0o100644, 70 * 1024 * 1024), Buffer.from('not a zip')]) {
      await assert.rejects(f.imports.create({ zip: zip.toString('base64') }));
    }
    assert.equal(fs.readdirSync(path.join(f.directory, 'data/papers')).length, 1, 'Failed uploads leave no partial copies');
    assert.equal(fs.existsSync(path.join(f.directory, 'outside.tex')), false);
    await assert.rejects(f.imports.create({ files: [{ path: '../outside.tex', data: data(source) }] }));
    await assert.rejects(f.imports.create({ files: [{ path: 'a.tex', data: '%%%=' }] }));
  } finally { t.after(f.close); }
});

test('ambiguous mains need a choice; engine hints and existing configuration are honored', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'a.tex'), source); fs.writeFileSync(path.join(f.root, 'b.tex'), source);
    let value = await inspectPaper(f.root); assert.equal(value.main, ''); assert.equal(value.candidates.length, 2);
    git(f.root, 'init', '-q');
    fs.mkdirSync(path.join(f.root, '.git/papilot'), { recursive: true }); fs.writeFileSync(path.join(f.root, '.git/papilot/settings.json'), JSON.stringify({ main: 'b.tex', engine: 'lualatex', partial_builds: false }));
    value = await inspectPaper(f.root); assert.equal(value.main, 'b.tex'); assert.equal(value.engine, 'lualatex');
    const imported = await f.imports.create({ path: f.root });
    await assert.rejects(f.imports.build(imported.id, { main: '../outside.tex' }), /existing/);
    await f.imports.build(imported.id, {}); await settled(f.imports, imported.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8')).partial_builds, false);
  } finally { t.after(f.close); }
});

test('commented Unicode engine hints do not change the engine selected for import', async t => {
  const f = fixture();
  try {
    for (const hint of ['\\usepackage{fontspec}', '\\usepackage{xeCJK}', '\\usepackage{unicode-math}', '\\usepackage{polyglossia}', '\\documentclass{ctexart}']) {
      for (const comment of [`% ${hint}\n`, `\\newcommand{\\example}{example} % ${hint}\n`]) {
        fs.writeFileSync(path.join(f.root, 'main.tex'), comment + source);
        assert.equal((await inspectPaper(f.root)).engine, 'pdflatex', comment);
      }
    }
    fs.writeFileSync(path.join(f.root, 'main.tex'), '% \\usepackage{fontspec}\n' + source);
    const value = await f.imports.create({ path: f.root });
    f.ready(); await f.imports.build(value.id, {});
    assert.equal((await settled(f.imports, value.id)).phase, 'ready');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8')).engine, 'pdflatex');
  } finally { t.after(f.close); }
});

test('active Unicode engine hints and magic comments still select XeLaTeX on import', async t => {
  const f = fixture();
  try {
    for (const hint of ['\\usepackage{fontspec}', '\\usepackage[UTF8]{xeCJK}', '\\usepackage{amsmath,unicode-math}', '\\usepackage{polyglossia}', '% !TEX program = xelatex']) {
      fs.writeFileSync(path.join(f.root, 'main.tex'), hint + '\n' + source);
      assert.equal((await inspectPaper(f.root)).engine, 'xelatex', hint);
    }
    fs.writeFileSync(path.join(f.root, 'main.tex'), source.replace('{article}', '{ctexart}'));
    assert.equal((await inspectPaper(f.root)).engine, 'xelatex');
  } finally { t.after(f.close); }
});

test('engine hints respect escaped percent signs and comments within package lists', async t => {
  const f = fixture();
  try {
    for (const [hint, engine] of [
      ['\\newcommand{\\percent}{\\%}\\usepackage{fontspec}', 'xelatex'],
      ['\\newcommand{\\percent}{\\%}\\documentclass{ctexart}', 'xelatex'],
      ['\\newcommand{\\percent}{\\%} % \\usepackage{fontspec}', 'pdflatex'],
      ['\\newcommand{\\linebreak}{\\\\% \\usepackage{fontspec}\n}', 'pdflatex'],
      ['\\usepackage{amsmath% fontspec\n}', 'pdflatex'],
      ['\\usepackage{amsmath,% an active package follows\nfontspec}', 'xelatex'],
      ['\\usepackage[% \\usepackage{fontspec}\n]{amsmath}', 'pdflatex'],
      ['\\usepackage[\n]{fontspec}', 'xelatex'],
    ]) {
      fs.writeFileSync(path.join(f.root, 'main.tex'), hint + '\n' + source);
      assert.equal((await inspectPaper(f.root)).engine, engine, hint);
    }
  } finally { t.after(f.close); }
});

test('explicit engine settings, magic comments and latexmk modes precede package hints', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), '\\usepackage{fontspec}\n' + source);
    fs.writeFileSync(path.join(f.root, '.latexmkrc'), '$pdf_mode = 4;\n');
    assert.equal((await inspectPaper(f.root)).engine, 'lualatex');
    fs.writeFileSync(path.join(f.root, 'main.tex'), '% !TEX program = pdflatex\n\\usepackage{fontspec}\n' + source);
    assert.equal((await inspectPaper(f.root)).engine, 'pdflatex');
    fs.writeFileSync(path.join(f.root, '.latex-review.json'), JSON.stringify({ engine: 'xelatex' }));
    assert.equal((await inspectPaper(f.root)).engine, 'xelatex');
  } finally { t.after(f.close); }
});

test('local folders can exceed upload limits and inspection leaves their files untouched', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), source);
    const assets = path.join(f.root, 'assets'); fs.mkdirSync(assets);
    for (let index = 0; index < 5001; index++) fs.writeFileSync(path.join(assets, `${index}.dat`), '');
    // A large sparse asset must not be read into an upload buffer.
    const large = path.join(assets, 'large.dat'); fs.writeFileSync(large, ''); fs.truncateSync(large, 65 * 1024 * 1024);
    const value = await f.imports.create({ path: f.root });
    assert.equal(value.path, f.root); assert.equal(value.copied, false); assert.equal(value.main, 'main.tex');
    assert.equal(value.phase, 'choose'); assert.equal(value.error, undefined); assert.equal(f.calls(), 0);
    assert.deepEqual(fs.readdirSync(f.root).sort(), ['assets', 'main.tex']);
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), source);
    assert.equal(fs.statSync(large).size, 65 * 1024 * 1024);
    // Compilation validates the same folder without reintroducing the scan cap.
    // Its first commit holds 5,001 files, which takes longer on a busy machine.
    f.ready(); await f.imports.build(value.id, {});
    const complete = await settled(f.imports, value.id, 90000);
    assert.equal(complete.phase, 'ready', complete.error);
  } finally { t.after(f.close); }
});

test('main files deeper than twenty folders are discoverable without following symlinks', { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async t => {
  const f = fixture();
  try {
    const main = [...Array(22).fill('chapter'), 'main.tex'].join('/');
    fs.mkdirSync(path.dirname(path.join(f.root, main)), { recursive: true });
    fs.writeFileSync(path.join(f.root, main), source);
    fs.symlinkSync(f.root, path.join(f.root, 'loop'), 'dir');
    fs.symlinkSync(path.join(f.root, main), path.join(f.root, 'linked.tex'));
    assert.deepEqual(documentFiles(f.root), [main]);
    assert.equal((await f.imports.create({ path: f.root })).main, main);
  } finally { t.after(f.close); }
});

test('configured and nearby main files open without scanning unrelated subtrees', async t => {
  const f = fixture();
  try {
    git(f.root, 'init', '-q');
    const main = 'main/Thesis.tex'; fs.mkdirSync(path.join(f.root, 'main'));
    fs.writeFileSync(path.join(f.root, main), '% !TEX program = xelatex\n' + source);
    const unrelated = path.join(f.root, 'materials/archive'); fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(unrelated, 'other.tex'), source);
    const readdir = fs.readdirSync;
    const reads: string[] = [];
    t.mock.method(fs, 'readdirSync', (folder: any, ...args: any[]) => {
      reads.push(String(folder));
      assert.notEqual(String(folder), unrelated, 'Detection must not walk unrelated material');
      return (readdir as any)(folder, ...args);
    });
    const detected = await inspectPaper(f.root);
    assert.equal(detected.main, main); assert.equal(detected.engine, 'xelatex'); assert.deepEqual(detected.candidates, [main]);
    fs.mkdirSync(path.join(f.root, '.git/papilot'), { recursive: true }); fs.writeFileSync(path.join(f.root, '.git/papilot/settings.json'), JSON.stringify({ main, engine: 'lualatex' }));
    reads.length = 0;
    const configured = await inspectPaper(f.root);
    assert.equal(configured.main, main); assert.equal(configured.engine, 'lualatex'); assert.deepEqual(reads, []);
  } finally { t.mock.restoreAll(); t.after(f.close); }
});

test('an alternative main file can be chosen without scanning or following links outside the paper', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), source);
    fs.mkdirSync(path.join(f.root, 'supplement'));
    fs.writeFileSync(path.join(f.root, 'supplement/appendix.tex'), source);
    const value = await f.imports.create({ path: f.root });
    assert.deepEqual(value.candidates, ['main.tex']);
    const outside = path.join(f.directory, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'main.tex'), source);
    fs.symlinkSync(outside, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const main of ['../outside/main.tex', 'linked/main.tex', path.join(outside, 'main.tex')]) await assert.rejects(f.imports.build(value.id, { main }), /existing TeX/);
    f.ready(); await f.imports.build(value.id, { main: 'supplement/appendix.tex' });
    const result = await settled(f.imports, value.id);
    assert.equal(result.phase, 'ready'); assert.equal(result.main, 'supplement/appendix.tex');
  } finally { t.after(f.close); }
});

test('settings an earlier version kept in .latex-review.json are honored and move into the Git directory', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'a.tex'), source); fs.writeFileSync(path.join(f.root, 'b.tex'), source);
    const legacy = JSON.stringify({ main: 'b.tex', engine: 'lualatex', partial_builds: false });
    fs.writeFileSync(path.join(f.root, '.latex-review.json'), legacy);
    const value = await f.imports.create({ path: f.root });
    assert.equal(value.main, 'b.tex'); assert.equal(value.engine, 'lualatex');
    f.ready(); await f.imports.build(value.id, {}); assert.equal((await settled(f.imports, value.id)).phase, 'ready');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8')), { main: 'b.tex', engine: 'lualatex', partial_builds: false, source_dir: '' });
    assert.equal(fs.readFileSync(path.join(f.root, '.latex-review.json'), 'utf8'), legacy, 'The author\'s file is left as it is');
  } finally { t.after(f.close); }
});

test('an existing configuration stays byte-for-byte unchanged, keeps its source folder, and is updated only for a new main file', async t => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, 'paper')); fs.writeFileSync(path.join(f.root, 'paper/main.tex'), source); fs.writeFileSync(path.join(f.root, 'other.tex'), source);
    // The author's own formatting and key order.
    git(f.root, 'init', '-q');
    const original = '{\n  "main": "paper/main.tex",\n  "engine": "pdflatex",\n  "source_dir": "paper"\n}\n';
    fs.mkdirSync(path.join(f.root, '.git/papilot'), { recursive: true }); fs.writeFileSync(path.join(f.root, '.git/papilot/settings.json'), original);
    let value = await f.imports.create({ path: f.root }); f.ready(); await f.imports.build(value.id, {}); await settled(f.imports, value.id);
    assert.equal(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8'), original);
    // A main file outside the configured source folder compiles from the whole folder.
    value = await f.imports.create({ path: f.root }); await f.imports.build(value.id, { main: 'other.tex' }); await settled(f.imports, value.id);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8')), { main: 'other.tex', engine: 'pdflatex', source_dir: '' });
  } finally { t.after(f.close); }
});

test('existing repositories retain commits, staged edits and Git identity during import', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), source); await prepareRepository(f.root);
    const head = git(f.root, 'rev-parse', 'HEAD'); fs.writeFileSync(path.join(f.root, 'main.tex'), source + '% staged\n'); git(f.root, 'add', 'main.tex');
    const index = git(f.root, 'write-tree'); fs.appendFileSync(path.join(f.root, 'main.tex'), '% unstaged\n');
    const original = fs.readFileSync(path.join(f.root, 'main.tex'));
    const value = await f.imports.create({ path: f.root }); await f.imports.build(value.id, {}); await settled(f.imports, value.id);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), head); assert.equal(git(f.root, 'write-tree'), index); assert.deepEqual(fs.readFileSync(path.join(f.root, 'main.tex')), original);
    assert.throws(() => git(f.root, 'config', '--local', 'user.name'));
  } finally { t.after(f.close); }
});

test('parent repositories are refused before changing source and empty Git repositories are prepared', async t => {
  const f = fixture();
  try {
    git(f.root, 'init'); const nested = path.join(f.root, 'nested'); fs.mkdirSync(nested); fs.writeFileSync(path.join(nested, 'main.tex'), source);
    const value = await f.imports.create({ path: nested }); await f.imports.build(value.id, {});
    assert.match((await settled(f.imports, value.id)).error!, /parent Git/); assert.deepEqual(fs.readdirSync(nested), ['main.tex']);
    fs.writeFileSync(path.join(f.root, 'main.tex'), source); await prepareRepository(f.root); assert.ok(git(f.root, 'rev-parse', 'HEAD'));
  } finally { t.after(f.close); }
});

test('Windows imports accept alternate root casing while still refusing nested repositories', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), source); await prepareRepository(f.root);
    const head = git(f.root, 'rev-parse', 'HEAD'), alias = f.root[0].toLowerCase() + f.root.slice(1);
    await prepareRepository(alias); await prepareRepository(f.root.toUpperCase());
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), head);
    f.ready(); const value = await f.imports.create({ path: alias });
    assert.equal(value.path, fs.realpathSync.native(f.root));
    await f.imports.build(value.id, {}); const ready = await settled(f.imports, value.id);
    assert.equal(ready.phase, 'ready', ready.error);
    const nested = path.join(alias, 'nested'); fs.mkdirSync(nested);
    await assert.rejects(prepareRepository(nested), /parent Git/);
    assert.deepEqual(fs.readdirSync(nested), []);
  } finally { t.after(f.close); }
});

test('the desktop opens a folder as a paper at once and asks only which of several main files to compile', async t => {
  const f = fixture();
  try {
    const projects = new Map<string, { id: string; name: string; path: string; createdAt: number }>();
    const known = (root: string) => projects.get(root);
    const register = async (root: string, name: string) => { await prepareRepository(root); const project = { id: String(projects.size + 1), name, path: root, createdAt: 0 }; projects.set(root, project); return project; };
    await assert.rejects(openFolder({ path: f.root }, known, register), /Select a folder containing the paper/);
    fs.writeFileSync(path.join(f.root, 'notes.txt'), 'not a paper');
    await assert.rejects(openFolder({ path: path.join(f.root, 'notes.txt') }, known, register), /Select a folder containing the paper/);
    // A clear main file opens directly, with its engine detected and remembered.
    const clear = path.join(f.directory, 'thesis'); fs.mkdirSync(clear);
    fs.writeFileSync(path.join(clear, 'main.tex'), source.replace('\\begin{document}', '\\usepackage{fontspec}\n\\begin{document}'));
    const opened = await openFolder({ path: clear }, known, register);
    assert.ok('project' in opened); assert.equal(opened.project.name, 'thesis'); assert.equal(opened.project.path, clear);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(clear, '.git/papilot/settings.json'), 'utf8')), { main: 'main.tex', engine: 'xelatex', source_dir: '' });
    assert.ok(git(clear, 'rev-parse', 'HEAD'));
    const again = await openFolder({ path: clear + '/' }, known, register);
    assert.ok('project' in again); assert.equal(again.project, opened.project, 'A paper already in Papilot opens again');
    // Several possible main files are offered without changing the folder.
    fs.writeFileSync(path.join(f.root, 'a.tex'), source); fs.writeFileSync(path.join(f.root, 'b.tex'), source.replace('\\documentclass', '% !TEX program = lualatex\n\\documentclass'));
    assert.deepEqual(await openFolder({ path: f.root }, known, register), { name: 'original', candidates: ['a.tex', 'b.tex'] });
    assert.deepEqual(fs.readdirSync(f.root).sort(), ['a.tex', 'b.tex', 'notes.txt']);
    await assert.rejects(openFolder({ path: f.root, main: '../thesis/main.tex' }, known, register), /existing TeX or Typst main file/);
    const chosen = await openFolder({ path: f.root, main: 'b.tex' }, known, register);
    assert.ok('project' in chosen);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, '.git/papilot/settings.json'), 'utf8')), { main: 'b.tex', engine: 'lualatex', source_dir: '' });
    // A folder inside another repository is refused before anything is written.
    const nested = path.join(f.root, 'chapter'); fs.mkdirSync(nested); fs.writeFileSync(path.join(nested, 'main.tex'), source);
    await assert.rejects(openFolder({ path: nested }, known, register), /parent Git/);
    assert.deepEqual(fs.readdirSync(nested), ['main.tex']);
  } finally { t.after(f.close); }
});

test('repair runs once, preserves baseline and retries compilation; unavailable helpers leave a recoverable import', async t => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), source);
    const value = await f.imports.create({ path: f.root }); await f.imports.build(value.id, {}); await settled(f.imports, value.id);
    const head = git(f.root, 'rev-parse', 'HEAD'); let repairs = 0;
    const repair = async (root: string, error: string) => { repairs++; assert.equal(error, 'Missing package.sty'); fs.appendFileSync(path.join(root, 'main.tex'), '% fixed\n'); f.ready(); return 'Restored the missing package.'; };
    await Promise.all([f.imports.build(value.id, {}, repair), f.imports.build(value.id, {}, repair)]);
    const ready = await settled(f.imports, value.id); assert.equal(repairs, 1); assert.equal(ready.phase, 'ready'); assert.match(ready.summary!, /Restored/); assert.equal(git(f.root, 'rev-parse', 'HEAD'), head); assert.match(git(f.root, 'status', '--porcelain'), /main.tex/);
    await f.imports.build(value.id, {}, async () => { throw new Error('Sign in to an assistant.'); });
    assert.match((await settled(f.imports, value.id)).error!, /Sign in/);
    assert.equal((await f.imports.finish(value.id, async (root, name) => ({ id: 'p', path: root, name, createdAt: 1 }))).path, f.root);
  } finally { t.after(f.close); }
});

test('a real imported paper compiles with the manuscript builder', { timeout: 60000 }, async t => {
  try { execFileSync('latexmk', ['--version']); execFileSync('pdflatex', ['--version']); } catch { t.skip('needs TeX Live'); return; }
  const f = fixture();
  try {
    const imports = f.track(new PaperImports(f.trackManuscripts(new Manuscripts()), path.join(f.directory, 'real')));
    // A commented package example must not switch this pdfTeX document to XeLaTeX.
    const pdftex = '% \\usepackage{fontspec}\n' + source.replace('\\begin{document}', '\\usepackage{amsmath% fontspec\n}\n\\pdfoutput=1\n\\begin{document}');
    const value = await imports.create({ zip: archive('main.tex', pdftex).toString('base64') });
    assert.equal(value.engine, 'pdflatex');
    // A real TeX build needs extra time on busy CI or during desktop packaging.
    await imports.build(value.id, {}); const ready = await settled(imports, value.id, 45000); assert.equal(ready.phase, 'ready', ready.error);
    // Opening the paper reuses the import's PDF instead of compiling it again.
    const builds = path.join(ready.path, '.git/papilot/cache/builds'), count = () => fs.readdirSync(builds).filter(name => /^[0-9a-f]{32}$/.test(name)).length;
    const before = count(), opened = f.trackManuscripts(new Manuscripts());
    let state = await opened.state('paper', ready.path);
    for (let attempt = 0; state.build.status === 'building' && attempt < 400; attempt++) { await new Promise(resolve => setTimeout(resolve, 25)); state = await opened.state('paper', ready.path); }
    assert.equal(state.build.status, 'ready', state.build.error); assert.equal(count(), before);
  } finally { t.after(f.close); }
});

test('a real Unicode paper imports and compiles after an escaped percent sign', { timeout: 60000 }, async t => {
  try { execFileSync('latexmk', ['--version']); execFileSync('xelatex', ['--version']); } catch { t.skip('needs XeLaTeX'); return; }
  const f = fixture();
  try {
    const imports = f.track(new PaperImports(f.trackManuscripts(new Manuscripts()), path.join(f.directory, 'unicode')));
    const unicode = source.replace('\\begin{document}', '\\newcommand{\\percent}{\\%}\\usepackage{fontspec}\n\\begin{document}');
    const value = await imports.create({ zip: archive('main.tex', unicode).toString('base64') });
    assert.equal(value.engine, 'xelatex');
    await imports.build(value.id, {});
    const ready = await settled(imports, value.id, 45000);
    assert.equal(ready.phase, 'ready', ready.error);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ready.path, '.git/papilot/settings.json'), 'utf8')).engine, 'xelatex');
  } finally { t.after(f.close); }
});

test('prepareRepository preserves CRLF bytes in HEAD even when core.autocrlf=true is active', async t => {
  const f = fixture();
  try {
    const crlf = source.replace(/\n/g, '\r\n');
    fs.writeFileSync(path.join(f.root, 'main.tex'), crlf);
    // Simulate a Windows environment where Git enables core.autocrlf=true before the first commit.
    git(f.root, 'init', '-q');
    git(f.root, 'config', 'core.autocrlf', 'true');
    await prepareRepository(f.root);
    const blob = execFileSync('git', ['-C', f.root, 'cat-file', 'blob', 'HEAD:main.tex']);
    assert.deepEqual(blob, Buffer.from(crlf));
    assert.equal(git(f.root, '-c', 'core.autocrlf=true', 'status', '--short'), '');
  } finally { t.after(f.close); }
});
