import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import tar from 'tar-stream';
import { typstProblems } from '../src/server/build-problems.ts';
import { PaperCreations } from '../src/server/create-paper.ts';
import { openFolder, prepareRepository } from '../src/server/imports.ts';
import { documentFormat, formatInstructions } from '../src/server/paper-format.ts';
import { repositoryFiles } from '../src/server/repository-files.ts';
import { libraryInputs } from '../src/server/references.ts';
import { loadSkills, parseSkill } from '../src/server/skills.ts';
import { compileTypstPreview, makeOverlay, typstPreviewLayout } from '../src/server/typst-preview.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Universe } from '../src/server/universe.ts';
import { paperMap, paperOutline } from '../src/server/writer/paper-map.ts';
import { decide } from '../src/server/writer/policy.ts';
import { writerTools, type ToolHost } from '../src/server/writer/tools.ts';

function folder(t: test.TestContext, files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const PAPER = { 'main.typ': '#import "template.typ": paper\n#show: paper\n= Introduction\nText.\n#include "sections/method.typ"\n', 'template.typ': '#let paper(body) = body\n', 'sections/method.typ': '= Method\nMore text.\n' };

test('a folder with a Typst paper opens with its root document and no TeX engine', async t => {
  const root = folder(t, PAPER), projects = new Map<string, { id: string; name: string; path: string; createdAt: number }>();
  const register = async (dir: string, name: string) => { const project = { id: '1', name, path: dir, createdAt: 0 }; projects.set(dir, project); return project; };
  const opened = await openFolder({ path: root }, dir => projects.get(dir), register);
  assert.ok('project' in opened);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.git/papilot/settings.json'), 'utf8')), { main: 'main.typ', source_dir: '' });
  assert.equal(documentFormat(root), 'typst');
  assert.match(formatInstructions(root), /written in Typst, not LaTeX; its root document is main\.typ/);
  // The file browser offers Typst files no other file includes as documents.
  const roots = (await repositoryFiles(root, 'main.typ')).filter(file => file.root).map(file => file.path);
  assert.deepEqual(roots, ['main.typ']);
});

test('a LaTeX paper gets no format note', async t => {
  const root = folder(t, { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n' });
  await prepareRepository(root);
  assert.equal(documentFormat(root), 'latex');
  assert.equal(formatInstructions(root), '');
});

test('Typst diagnostics become problems at their source lines', () => {
  const root = path.join(os.tmpdir(), 'snapshot'), cwd = path.join(root, 'paper');
  assert.deepEqual(typstProblems([
    'sections/method.typ:4:12: error: unknown variable: alpha',
    'main.typ:1:16: warning: unknown font family: nosuchfont',
    '/elsewhere/lib.typ:3:1: error: outside the paper',
    'error: failed to write PDF file',
  ], { cwd, root, sourceDir: '' }), [
    { kind: 'error', severity: 'error', message: 'unknown variable: alpha', file: 'paper/sections/method.typ', line: 4, source: path.join(cwd, 'sections/method.typ') },
    { kind: 'other', severity: 'warning', message: 'unknown font family: nosuchfont', file: 'paper/main.typ', line: 1, source: path.join(cwd, 'main.typ') },
    { kind: 'error', severity: 'error', message: 'outside the paper' },
  ]);
});

test('Papilot Writer edits Typst and Markdown as the paper itself', () => {
  assert.equal(decide('paper', 'edit', 'sections/method.typ').tier, 'safe');
  assert.equal(decide('paper', 'edit', 'paper.md').tier, 'safe');
  assert.equal(decide('paper', 'edit', 'data/results.csv').tier, 'ask');
});

test('skills limited to some formats are offered only for papers in them', t => {
  const skill = parseSkill('---\nname: Fix LaTeX warnings\nformats: latex\n---\nFix them.\n', 'latex-warnings', 'builtin');
  assert.deepEqual(skill?.formats, ['latex']);
  assert.equal(parseSkill('---\nname: Any\n---\nDo it.\n', 'any', 'builtin')?.formats, undefined);
  const builtin = loadSkills(folder(t, {})).find(item => item.id === 'latex-warnings');
  assert.deepEqual(builtin?.formats, ['latex']);
});

async function makeTarGz(entries: Record<string, string>) {
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(chunk as Buffer);
  return gzipSync(Buffer.concat(chunks));
}

test('Typst Universe lists latest template versions and creates a Typst paper without a LaTeX engine', async t => {
  const archive = await makeTarGz({
    'lib.typ': '#let conf(body) = body\n',
    'template/main.typ': '#import "@preview/clean-conf:0.2.0": conf\n#show: conf\n= Hello\n',
    'template/refs.bib': '@article{a, title={A}}\n',
  });
  const index = [
    { name: 'helper-only', version: '1.0.0', entrypoint: 'lib.typ' },
    { name: 'clean-conf', version: '0.1.0', categories: ['paper'], keywords: ['conference'], description: 'Old version', template: { path: 'template', entrypoint: 'main.typ', thumbnail: 'thumb.png' }, updatedAt: 100 },
    { name: 'clean-conf', version: '0.2.0', categories: ['paper'], keywords: ['conference', 'icml'], authors: ['Ada <ada@example.com>'], license: 'MIT', description: 'Conference paper kit', template: { path: 'template', entrypoint: 'main.typ', thumbnail: 'thumb.png' }, updatedAt: 200 },
  ];
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    if (url === 'https://packages.typst.org/preview/index.json') return new Response(JSON.stringify(index), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url === 'https://packages.typst.org/preview/clean-conf-0.2.0.tar.gz') return new Response(archive, { status: 200 });
    return new Response('not found', { status: 404 });
  };
  const universe = new Universe('https://papilot.ai/universe/', fetcher, () => 1000, 'https://packages.typst.org/preview/');
  const list = await universe.templates(false, 'typst');
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'clean-conf');
  assert.equal(list[0].version, '0.2.0');
  assert.equal(list[0].format, 'typst');
  assert.equal(list[0].engine, 'typst');
  assert.equal(list[0].category, 'conference');
  assert.equal(list[0].organization, 'Ada');
  assert.equal(list[0].thumbnail, 'https://packages.typst.org/preview/thumbnails/clean-conf-0.2.0-small.webp');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-create-data-'));
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-create-parent-'));
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(parentDir, { recursive: true, force: true }); });
  const creations = new PaperCreations(dataDir, universe);
  const created = await creations.create({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'my-typst-paper',
    parent: parentDir,
    template: { id: 'clean-conf', version: '0.2.0', format: 'typst' },
  }, async (root, name) => ({ id: 'p1', name, path: root, createdAt: 1 }));
  assert.equal(fs.existsSync(path.join(created.path, 'main.typ')), true);
  assert.equal(fs.existsSync(path.join(created.path, 'refs.bib')), true);
  assert.equal(fs.existsSync(path.join(created.path, 'lib.typ')), false, 'only files inside template.path are copied');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(created.path, '.git/papilot/settings.json'), 'utf8')), { main: 'main.typ', source_dir: '' });
});

test('compileTypstPreview compiles unsaved root and included edits without modifying disk and rejects traversal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sections'), { recursive: true });
  const originalMain = '= Live Title\n\n#include "sections/body.typ"\n';
  const originalBody = 'Original section body.\n';
  fs.writeFileSync(path.join(dir, 'main.typ'), originalMain);
  fs.writeFileSync(path.join(dir, 'sections/body.typ'), originalBody);

  await assert.rejects(() => compileTypstPreview({
    projectId: 'p-trav', root: dir, document: 'main.typ', file: '../outside.typ', text: 'bad',
  }), /Invalid file path/);

  const probe = spawnSync('typst', ['--version'], { stdio: 'ignore' });
  if (probe.error) { t.skip('typst CLI not installed'); return; }

  // 1. Direct root edit via stdin
  const rootRes = await compileTypstPreview({
    projectId: 'p-live', root: dir, document: 'main.typ', file: 'main.typ', text: '= Unsaved Root\n\nHello $a^2 + b^2 = c^2$.\n',
  });
  assert.equal(rootRes.ok, true);
  if (rootRes.ok) assert.equal(rootRes.pdf.subarray(0, 4).toString('ascii'), '%PDF');

  // 2. Included subfile edit via ephemeral symlink overlay
  const subRes = await compileTypstPreview({
    projectId: 'p-live', root: dir, document: 'main.typ', file: 'sections/body.typ', text: 'Updated *included* paragraph.\n',
  });
  assert.equal(subRes.ok, true);
  if (subRes.ok) assert.equal(subRes.pdf.subarray(0, 4).toString('ascii'), '%PDF');

  // 3. Mid-keystroke syntax error returns structured problems without throwing
  const errRes = await compileTypstPreview({
    projectId: 'p-live', root: dir, document: 'main.typ', file: 'main.typ', text: '= Broken\n\n#heading(\n',
  });
  assert.equal(errRes.ok, false);
  if (!errRes.ok) assert.ok(errRes.problems && errRes.problems.length > 0);

  // 4. Repository files on disk remain completely untouched
  assert.equal(fs.readFileSync(path.join(dir, 'main.typ'), 'utf8'), originalMain);
  assert.equal(fs.readFileSync(path.join(dir, 'sections/body.typ'), 'utf8'), originalBody);

  // 5. Pre-aborted signal returns aborted immediately without spawning typst
  const aborted = new AbortController();
  aborted.abort();
  const abortedRes = await compileTypstPreview({
    projectId: 'p-abort', root: dir, document: 'main.typ', file: 'sections/body.typ', text: 'ignored', signal: aborted.signal,
  });
  assert.deepEqual(abortedRes, { ok: false, aborted: true });
});

test('markupBodyFiles resolves Typst root-relative and parenthesized includes', async () => {
  const { markupBodyFiles } = await import('../engine/src/core/markup.ts');
  const files: Record<string, string> = {
    'docs/main.typ': '#include "/chapters/a.typ"\n#include("sub/b.typ")\n',
    'chapters/a.typ': 'A\n',
    'docs/sub/b.typ': 'B\n',
  };
  assert.deepEqual(markupBodyFiles(f => files[f], 'docs/main.typ'), ['chapters/a.typ', 'docs/main.typ', 'docs/sub/b.typ']);
});

test('paperMap, paperOutline, Writer tools and libraryInputs work on multi-file Typst documents', async t => {
  const root = folder(t, {
    'main.typ': [
      '#set document(title: "Typst Systems Paper")',
      '#set heading(numbering: "1.")',
      '#let accent(x) = strong(x)',
      '#let person = "@ghost"',
      '= Introduction <sec:intro>',
      'We evaluate #accent[fast] compilers following @smith2020 and @missing2025.',
      'Our #text("result") and #text("second\\nline") hold for @étude.',
      '#figure([diagram], caption: [System architecture]) <fig:arch>',
      'As illustrated in @fig:arch and #cite(form: "prose", <smith2020>).',
      '#include "sections/method.typ"',
      '#bibliography("refs.bib")',
    ].join('\n'),
    'sections/method.typ': [
      '= Method <sec:method>',
      'Our #accent[pipeline] runs in linear time.',
      'See @sec:intro for motivation.',
    ].join('\n'),
    'refs.bib': [
      '@article{smith2020,',
      '  title = {Fast Compilers for Everyone},',
      '  author = {Smith, Alice},',
      '  year = {2020},',
      '}',
      '@book{étude,',
      '  title = {Étude Typographique},',
      '  author = {Martin, Claire},',
      '  year = {2022},',
      '}',
    ].join('\n'),
  });
  await prepareRepository(root);

  const outline = paperOutline(root, null);
  assert.deepEqual(outline.map(n => [n.number, n.title, n.file, n.labels]), [
    ['1', 'Introduction', 'main.typ', ['sec:intro']],
    ['2', 'Method', 'sections/method.typ', ['sec:method']],
  ]);

  const map = await paperMap(root);
  assert.equal(map.main, 'main.typ');
  assert.deepEqual(map.files, ['main.typ', 'sections/method.typ']);
  assert.deepEqual(map.bibs, ['refs.bib']);
  assert.match(map.text, /Title \(main\.typ:1\): Typst Systems Paper/);
  assert.match(map.text, /1 Introduction/);
  assert.match(map.text, /2 Method/);
  assert.match(map.text, /figure fig:arch main\.typ:8 "System architecture"/);
  assert.match(map.text, /References: 2 entries in refs\.bib, 2 cited\./);
  assert.match(map.text, /Cited but missing from the bibliography: missing2025/);

  const host: ToolHost = {
    cwd: root,
    mode: () => 'paper',
    approve: async () => true,
    ask: async () => [],
    papilot: async () => ({ success: false, text: 'not used' }),
    lastBuild: () => null,
    recordBuild: () => {},
    chore: () => null,
    enterChore: async () => false,
    exitChore: () => {},
  };
  const tools = new Map(writerTools(host).map(item => [item.name, item]));
  const call = async (name: string, params: Record<string, unknown>) => {
    const res = await tools.get(name)!.execute('call-1', params as never, undefined, undefined, undefined as never);
    return (res.content[0] as { text: string }).text;
  };

  assert.match(await call('paper_outline', { section: 'Method' }), /2 Method.*sections\/method\.typ:1-3/);
  assert.match(await call('read_file', { section: 'sec:method' }), /Our #accent\[pipeline\] runs in linear time/);
  assert.match(await call('search_text', { query: 'evaluate fast compilers' }), /main\.typ:6/);
  assert.match(await call('search_text', { query: 'Our result' }), /main\.typ:7/);
  assert.match(await call('search_text', { query: 'second line' }), /main\.typ:7/);

  // A document with no #set document(title: ...) must not pick up #bibliography(..., title: [References]).
  const noTitleRoot = folder(t, {
    'main.typ': '#set document(author: "Ada")\n= Intro\nText.\n#bibliography("refs.bib", title: [References])\n',
    'refs.bib': '@article{a, title={A}}\n',
  });
  assert.match((await paperMap(noTitleRoot)).text, /Title: none detected\./);

  const introRefs = await call('find_references', { name: 'sec:intro' });
  assert.match(introRefs, /^label: main\.typ:5:/m);
  assert.match(introRefs, /^reference: sections\/method\.typ:3:/m);

  const smithRefs = await call('find_references', { name: 'smith2020' });
  assert.match(smithRefs, /^bib entry: refs\.bib:1:/m);
  assert.match(smithRefs, /^reference: main\.typ:6:/m);
  assert.match(smithRefs, /^citation: main\.typ:9:/m);

  const unicodeRefs = await call('find_references', { name: 'étude' });
  assert.match(unicodeRefs, /^bib entry: refs\.bib:6:/m);
  assert.match(unicodeRefs, /^reference: main\.typ:7:/m);

  // Code string `"@ghost"` is not reported by find_references or libraryInputs.
  assert.match(await call('find_references', { name: 'ghost' }), /appears nowhere/);

  const macroRefs = await call('find_references', { name: '#accent' });
  assert.match(macroRefs, /^definition: main\.typ:3:/m);
  assert.match(macroRefs, /^use: main\.typ:6:/m);
  assert.match(macroRefs, /^use: sections\/method\.typ:2:/m);

  const lib = await libraryInputs(root, false);
  assert.deepEqual(lib.result.bibs, ['refs.bib']);
  assert.equal(lib.result.entries.length, 2);
  assert.equal(lib.result.entries[0].key, 'smith2020');
  assert.equal(lib.result.entries[0].cited.length, 2);
  assert.deepEqual(lib.result.missing.map(m => m.key), ['missing2025']);
  assert.ok(lib.sentences.some(s => s.keys.includes('smith2020') && s.section === '1 Introduction'));
});

test('Writer and Library readers block symlink escapes outside the worktree, and add_reference supports declared Hayagriva YAML', async t => {
  const outside = folder(t, { 'secret.bib': '@article{leaked, title={Top Secret}, year={2025}}\n', 'secret.typ': '= Leaked Secret\n' });
  const root = folder(t, {
    'main.typ': '= Intro\n#include "link.typ"\nSee @existing.\n#bibliography("refs.yml")\n',
    'refs.yml': 'existing:\n  type: article\n  title: Existing Study\n  date: 2023\n',
    'config.yml': 'name: ci\non: push\n',
    'site.yml': 'site:\n  title: Documentation\n  theme: dark\n',
  });
  fs.symlinkSync(path.join(outside, 'secret.typ'), path.join(root, 'link.typ'));
  fs.symlinkSync(path.join(outside, 'secret.bib'), path.join(root, 'leak.bib'));
  await prepareRepository(root);

  // Symlinked `#include "link.typ"` must not be read into outline or map.
  const map = await paperMap(root);
  assert.equal(map.outline.some(n => n.title === 'Leaked Secret'), false);
  const lib = await libraryInputs(root, false);
  assert.equal(lib.result.entries.some(e => e.key === 'leaked'), false);

  // `add_reference` preserves concurrent edits made while a lookup is pending, and rejects undeclared YAML files (`site.yml`, `config.yml`).
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
  let fetchStarted!: () => void;
  const started = new Promise<void>(resolve => { fetchStarted = resolve; });
  const host: ToolHost = {
    cwd: root,
    mode: () => 'full',
    approve: async () => true,
    ask: async () => [],
    papilot: async () => ({ success: false, text: 'not used' }),
    lastBuild: () => null,
    recordBuild: () => {},
    chore: () => null,
    enterChore: async () => false,
    exitChore: () => {},
    fetch: async () => {
      fetchStarted();
      await fetchGate;
      return new Response('@article{added2024, title={Added Work}, author={Doe, Jane and Roe, John}, year={2024}, journal={Nature}, doi={10.1000/xyz}}\n', { status: 200 });
    },
  };
  const addRef = writerTools(host).find(item => item.name === 'add_reference')!;
  const pending = addRef.execute('call-1', { bib_file: 'refs.yml', doi: '10.1000/xyz', key: 'added2024' } as never, undefined, undefined, undefined as never);
  await started;
  // Concurrent author edit while DOI lookup is in flight.
  fs.appendFileSync(path.join(root, 'refs.yml'), '\nconcurrent2025:\n  type: book\n  title: Concurrent Entry\n  date: 2025\n');
  releaseFetch();
  const res = await pending;
  const out = (res.content[0] as { text: string }).text;
  assert.match(out, /Added added2024 to refs\.yml/);
  const updated = fs.readFileSync(path.join(root, 'refs.yml'), 'utf8');
  assert.match(updated, /concurrent2025:/);
  assert.match(updated, /added2024:\n  type: article\n  title: "Added Work"/);
  assert.match(updated, /doi: "10\.1000\/xyz"/);
  // Duplicate key in Hayagriva YAML is refused.
  await assert.rejects(() => addRef.execute('call-2', { bib_file: 'refs.yml', doi: '10.1000/xyz', key: 'added2024' } as never, undefined, undefined, undefined as never), /already has an entry/);
  // Undeclared YAML files (including one with a `title` field) are refused.
  await assert.rejects(() => addRef.execute('call-3', { bib_file: 'config.yml', doi: '10.1000/xyz', key: 'x' } as never, undefined, undefined, undefined as never), /declared Hayagriva/);
  await assert.rejects(() => addRef.execute('call-4', { bib_file: 'site.yml', doi: '10.1000/xyz', key: 'x' } as never, undefined, undefined, undefined as never), /declared Hayagriva/);
});

test('concurrent .bib add_reference calls preserve both entries, prose bibliography() does not authorize YAML, and UTF-16 escapes preserve search line numbers', async t => {
  const root = folder(t, {
    'main.typ': [
      '#text("\\u{1F600}\\u{1F600}\\u{1F600}\\u{1F600}\\u{1F600}")',
      'The final result uses bibliography("site.yml").',
      '#bibliography("refs.bib")',
    ].join('\n'),
    'refs.bib': '@article{seed, title={Seed Paper}, year={2020}}\n',
    'site.yml': 'site:\n  title: Docs\n  theme: dark\n',
  });
  await prepareRepository(root);

  const host: ToolHost = {
    cwd: root,
    mode: () => 'full',
    approve: async () => true,
    ask: async () => [],
    papilot: async () => ({ success: false, text: 'not used' }),
    lastBuild: () => null,
    recordBuild: () => {},
    chore: () => null,
    enterChore: async () => false,
    exitChore: () => {},
    fetch: async (input) => {
      const url = String(input);
      if (url.includes('10.1000/first')) {
        return new Response('@article{first2024, title={First Paper}, author={One, A.}, year={2024}}\n', { status: 200 });
      }
      return new Response('@article{second2024, title={Second Paper}, author={Two, B.}, year={2024}}\n', { status: 200 });
    },
  };
  const tools = new Map(writerTools(host).map(item => [item.name, item]));
  const addRef = tools.get('add_reference')!;

  // 1. Two concurrent `.bib` additions serialize cleanly so neither overwrites the other.
  const [r1, r2] = await Promise.all([
    addRef.execute('c1', { bib_file: 'refs.bib', doi: '10.1000/first', key: 'first2024' } as never, undefined, undefined, undefined as never),
    addRef.execute('c2', { bib_file: 'refs.bib', doi: '10.1000/second', key: 'second2024' } as never, undefined, undefined, undefined as never),
  ]);
  assert.equal((r1.details as { changed: boolean }).changed, true);
  assert.equal((r2.details as { changed: boolean }).changed, true);
  const bibDisk = fs.readFileSync(path.join(root, 'refs.bib'), 'utf8');
  assert.match(bibDisk, /@article\{seed,/);
  assert.match(bibDisk, /@article\{first2024,/);
  assert.match(bibDisk, /@article\{second2024,/);

  // 2. Ordinary prose mentioning `bibliography("site.yml")` does not authorize editing `site.yml`.
  await assert.rejects(
    () => addRef.execute('c3', { bib_file: 'site.yml', doi: '10.1000/first', key: 'nope' } as never, undefined, undefined, undefined as never),
    /declared Hayagriva/,
  );

  // 3. Surrogate-pair `\u{1F600}` escapes on line 1 do not shift `final` on line 2 to line 1.
  const search = await tools.get('search_text')!.execute('c4', { query: 'final' } as never, undefined, undefined, undefined as never);
  assert.match((search.content[0] as { text: string }).text, /main\.typ:2:/);
});

test('compileTypstPreview honors source_dir/doc_dir, materializes safe in-root symlinks, and waits for child close before removing overlay', async t => {
  const outside = folder(t, { 'secret.typ': '= Outside Secret\n' });
  const root = folder(t, {
    'paper/main.typ': '#import "/template.typ": t\n#include "sections/body.typ"\n',
    'paper/template.typ': '#let t(body) = body\n',
    'paper/sections/body.typ': 'Hello.\n',
  });
  fs.symlinkSync(path.join(root, 'paper/template.typ'), path.join(root, 'paper/template-link.typ'));
  fs.symlinkSync(path.join(root, 'paper/sections'), path.join(root, 'paper/sections-link'));
  fs.symlinkSync(path.join(outside, 'secret.typ'), path.join(root, 'paper/escape.typ'));
  fs.symlinkSync(path.join(root, 'paper/missing.typ'), path.join(root, 'paper/dangling.typ'));
  fs.symlinkSync(path.join(root, 'paper'), path.join(root, 'paper/self-cycle'));
  await prepareRepository(root);
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: 'paper/main.typ' }));

  // 1. Default layout for subdirectory Typst paper sets source_dir = doc_dir = "paper".
  assert.deepEqual(await typstPreviewLayout(root, 'paper/main.typ'), {
    sourceDir: 'paper',
    docDir: 'paper',
    mainBase: 'main.typ',
  });

  // 2. makeOverlay copies safe in-root file/dir symlinks, ignores escaping/dangling/cyclic symlinks.
  const overlay = await makeOverlay(path.join(root, 'paper'), 'sections/body.typ', 'Edited body.\n', new AbortController().signal);
  assert.ok(overlay);
  try {
    assert.equal(fs.readFileSync(path.join(overlay!, 'template-link.typ'), 'utf8'), '#let t(body) = body\n');
    assert.equal(fs.readFileSync(path.join(overlay!, 'sections-link/body.typ'), 'utf8'), 'Hello.\n');
    assert.equal(fs.readFileSync(path.join(overlay!, 'sections/body.typ'), 'utf8'), 'Edited body.\n');
    assert.equal(fs.existsSync(path.join(overlay!, 'escape.typ')), false);
    assert.equal(fs.existsSync(path.join(overlay!, 'dangling.typ')), false);
  } finally {
    fs.rmSync(overlay!, { recursive: true, force: true });
  }

  // 3. compileTypstPreview passes --root and cwd matching Builder.compileTypst (both default source_dir and source_dir: "").
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const fakeSuccess = ((_cmd: string, args: readonly string[], opts: { cwd?: string }) => {
    calls.push({ args, cwd: String(opts.cwd || '') });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    queueMicrotask(() => {
      child.stdout.end(Buffer.from('%PDF-1.7\n'));
      child.emit('close', 0);
    });
    return child as any;
  }) as any;

  // Default source_dir="paper" editing main.typ uses stdin with --root <root>/paper and cwd <root>/paper.
  const r1 = await compileTypstPreview({
    projectId: 'p-layout-1',
    root,
    document: 'paper/main.typ',
    file: 'paper/main.typ',
    text: '= Live\n',
    spawnProcess: fakeSuccess,
  });
  assert.equal(r1.ok, true);
  assert.equal(calls[0].args[calls[0].args.indexOf('--root') + 1], path.join(root, 'paper'));
  assert.equal(calls[0].cwd, path.join(root, 'paper'));

  // Explicit source_dir="" uses overlay of repo root with cwd <overlay>/paper and input main.typ.
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: 'paper/main.typ', source_dir: '' }));
  const r2 = await compileTypstPreview({
    projectId: 'p-layout-2',
    root,
    document: 'paper/main.typ',
    file: 'paper/main.typ',
    text: '= Live Root\n',
    spawnProcess: fakeSuccess,
  });
  assert.equal(r2.ok, true);
  const rootArg = calls[1].args[calls[1].args.indexOf('--root') + 1];
  assert.equal(calls[1].cwd, path.join(rootArg, 'paper'));
  assert.equal(calls[1].args[calls[1].args.length - 2], 'main.typ');

  // 4. On abort, overlay directory is NOT deleted until after child emits 'close'.
  let overlayDuringKill = '';
  let existedWhileRunning = false;
  let resolveSpawned!: () => void;
  const spawned = new Promise<void>(resolve => { resolveSpawned = resolve; });
  const fakeAbort = ((_cmd: string, args: readonly string[]) => {
    overlayDuringKill = args[args.indexOf('--root') + 1];
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => {
        setTimeout(() => {
          existedWhileRunning = fs.existsSync(overlayDuringKill);
          child.emit('close', null);
        }, 40);
        return true;
      },
    });
    resolveSpawned();
    return child as any;
  }) as any;
  const ac = new AbortController();
  const pending = compileTypstPreview({
    projectId: 'p-abort-race',
    root,
    document: 'paper/main.typ',
    file: 'paper/sections/body.typ',
    text: 'Typing...\n',
    signal: ac.signal,
    spawnProcess: fakeAbort,
  });
  await spawned;
  ac.abort();
  const abortRes = await pending;
  assert.deepEqual(abortRes, { ok: false, aborted: true });
  assert.equal(existedWhileRunning, true, 'overlay must remain while child process is still exiting');
  assert.equal(fs.existsSync(overlayDuringKill), false, 'overlay must be removed once child closes');

  // 5. If spawnProcess throws synchronously, overlay is cleaned up immediately without waiting for EXIT_WAIT_MS.
  let thrownOverlay = '';
  const startedAt = Date.now();
  await assert.rejects(() => compileTypstPreview({
    projectId: 'p-spawn-throw',
    root,
    document: 'paper/main.typ',
    file: 'paper/sections/body.typ',
    text: 'Boom.\n',
    spawnProcess: ((_cmd: string, args: readonly string[]) => {
      thrownOverlay = args[args.indexOf('--root') + 1];
      throw new Error('sync spawn boom');
    }) as any,
  }), /sync spawn boom/);
  assert.ok(Date.now() - startedAt < 500, 'synchronous spawn error should clean up immediately without stalling');
  assert.ok(thrownOverlay);
  assert.equal(fs.existsSync(thrownOverlay), false);
});

test('Manuscripts.start exposes typst.log for successful Typst builds and omits log for Markdown builds', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const buildDir = path.join(dir, 'build-1');
  const srcDir = path.join(buildDir, 'src');
  const outDir = path.join(srcDir, 'build');
  fs.mkdirSync(outDir, { recursive: true });
  const pdf = path.join(outDir, 'main.pdf');
  fs.writeFileSync(pdf, '%PDF-1.7\n');
  fs.writeFileSync(path.join(buildDir, 'typst.log'), `main.typ:2:1: warning: unknown font family in ${buildDir}/src\n`);

  const manuscripts = new Manuscripts();
  try {
    (manuscripts as any).start('typst-proj', dir, 'tree-1', undefined, false, {
      project: { format: 'typst', source_dir: '', main: 'main.typ' },
      result: { key: 'k-typst', tree: 'tree-1', targets: ['full'], root: srcDir, cwd: srcDir, pdf, seconds: 0.1, warnings: [] },
      pages: [{ width: 612, height: 792 }],
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    const probs = await manuscripts.problems('typst-proj');
    assert.equal(probs.log, true);
    const logText = manuscripts.log('typst-proj');
    assert.match(logText, /unknown font family/);
    assert.doesNotMatch(logText, new RegExp(buildDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // Markdown builds must never treat the Markdown source file itself as a compilation log.
    const mdFile = path.join(srcDir, 'essay.md');
    fs.writeFileSync(mdFile, '# Secret draft\n');
    (manuscripts as any).start('md-proj', dir, 'tree-2', undefined, false, {
      project: { format: 'markdown', source_dir: '', main: 'essay.md' },
      result: { key: 'k-md', tree: 'tree-2', targets: ['full'], root: srcDir, cwd: srcDir, pdf: mdFile, seconds: 0, warnings: [] },
      pages: [],
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await manuscripts.problems('md-proj')).log, false);
    assert.throws(() => manuscripts.log('md-proj'), /no compilation log/i);
  } finally {
    await manuscripts.stop();
  }
});
