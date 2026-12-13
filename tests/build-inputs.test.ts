import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Builder, buildInputTree, freezeBuildInputs } from '../engine/src/core/build.ts';
import { loadProject, writeSettings } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';
import { Changes } from '../src/server/changes.ts';
import { buildHistoryPair } from '../src/server/history-build.ts';
import { Manuscripts } from '../src/server/manuscript.ts';

const main = 'papers/draft/main.tex';

function fixture(t: test.TestContext, source: string, files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-build-inputs-'));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name: string, content: string | Uint8Array) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('.gitignore', '/output/\n');
  write(main, source);
  for (const [name, text] of Object.entries(files)) write(name, text);
  const repo = new Repo(root);
  repo.run(['init', '-q', '-b', 'main']);
  repo.run(['add', '--all']);
  repo.run(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper']);
  writeSettings(root, { main, source_dir: '', engine: 'pdflatex' });
  return { dir, root, repo, write, project: loadProject(root), tree: repo.treeId('HEAD') };
}

test('the build snapshot borrows literal ignored graphics from reachable TeX and keeps ordinary Git history intact', async t => {
  const f = fixture(t, String.raw`\begin{document}
    \panelimage{../../output/setup geometry.pdf}{0.02}{0.98}
    \graphicspath{{../../output/figures/}}
    \includegraphics{phase}
    \input{section}
    \includegraphics{../../../outside.pdf}
    \includegraphics{../../.git/private.pdf}
    \includegraphics{../../output/linked/private.pdf}
    % \includegraphics{../../output/comment.pdf}
    \end{document}`, {
    'papers/draft/section.tex': String.raw`\figuremacro{../../output/table plot.pdf}{A}`,
    'papers/other.tex': String.raw`\includegraphics{../output/unrelated.pdf}`,
  });
  const expected = ['output/figures/phase.png', 'output/setup geometry.pdf', 'output/table plot.pdf'];
  for (const name of [...expected, 'output/unrelated.pdf', 'output/comment.pdf']) f.write(name, name + '\r\n');
  f.write('.gitattributes', '*.pdf text eol=lf\n');
  f.write('.git/private.pdf', 'Git metadata');
  const outside = path.join(f.dir, 'linked');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.pdf'), 'outside the paper');
  fs.symlinkSync(outside, path.join(f.root, 'output', 'linked'), 'junction');
  const before = f.repo.text(['ls-files', '--stage']);
  const withAssets = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(withAssets, 'output').sort(), expected);
  assert.equal(f.repo.text(['ls-files', '--stage']), before);
  assert.deepEqual(f.repo.files('HEAD', 'output'), []);
  assert.equal(await buildInputTree(f.project, f.repo, f.tree), withAssets, 'same references and bytes keep the same tree');
  f.write('output/setup geometry.pdf', 'a regenerated figure');
  const changed = await buildInputTree(f.project, f.repo, f.tree);
  assert.notEqual(changed, withAssets);
  assert.equal(f.repo.blob(withAssets, 'output/setup geometry.pdf')!.toString(), 'output/setup geometry.pdf\r\n');
  assert.equal(f.repo.blob(changed, 'output/setup geometry.pdf')!.toString(), 'a regenerated figure');
  fs.renameSync(path.join(f.root, 'output', 'setup geometry.pdf'), path.join(f.root, 'output', 'removed.pdf'));
  assert.equal(f.repo.blob(await buildInputTree(f.project, f.repo, f.tree), 'output/setup geometry.pdf'), null);
});

test('round inputs keep the same bytes after regeneration, and a pruned live snapshot can be rebuilt', async t => {
  const f = fixture(t, String.raw`\panelimage{../../output/figure.pdf}`);
  const figure = 'output/figure.pdf';
  f.write(figure, 'first');
  const original = await buildInputTree(f.project, f.repo, f.tree);
  const frozen = await freezeBuildInputs(f.project, f.repo, [f.tree]);
  assert.ok(frozen);
  f.repo.updateRef('refs/papilot/test-frozen-inputs', frozen);
  f.write(figure, 'second version');
  const live = await buildInputTree(f.project, f.repo, f.tree);
  assert.notEqual(live, original);
  assert.equal(await buildInputTree(f.project, f.repo, f.tree, frozen), original);
  f.repo.run(['gc', '--prune=now']);
  const updatedSource = await f.repo.treeWithAsync(f.tree, { [main]: Buffer.from(String.raw`\panelimage{../../output/figure.pdf} \relax`) });
  const [afterPrune, concurrent] = await Promise.all([
    buildInputTree(f.project, f.repo, updatedSource),
    buildInputTree(f.project, f.repo, updatedSource),
  ]);
  assert.equal(concurrent, afterPrune);
  assert.equal(f.repo.blob(afterPrune, figure)!.toString(), 'second version');
  assert.equal(await buildInputTree(f.project, f.repo, f.tree), live);
  assert.equal(f.repo.blob(live, figure)!.toString(), 'second version');
  assert.equal(f.repo.blob(await buildInputTree(f.project, f.repo, f.tree, frozen), figure)!.toString(), 'first');
});

test('recognizes dotted names, lists and root graphics paths without treating prose as assets', async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\graphicspath{{../..}}
\includegraphics{output/fig0.5}
\bibliography{../../output/refs.2026, ../../output/a.bib, ../../output/b.bib}
\texttt{../../output/data.csv}
\nolinkurl{../../output/raw.csv}
\emph{../../output/test.dat}
\textbf{../../output/bold.csv}
\textit{../../output/italic.dat}
\underline{../../output/under.csv}
\label{../../output/label.csv}
\ref{../../output/ref.dat}
\cref{../../output/cref.csv}
\cite[see][p. 1]{../../output/cite.bib}
\textbf{\includegraphics{../../output/in-bold.pdf}}
\caption{See \emph{../../output/data.csv} and \includegraphics{../../output/nested.pdf}}
\href{../../output/private.pdf}{../../output/label.pdf}
\caption{../../output/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.pdf}
\panelimage{../../output/yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy.pdf}`);
  const expected = ['output/a.bib', 'output/b.bib', 'output/fig0.5.pdf', 'output/in-bold.pdf', 'output/nested.pdf', 'output/refs.2026.bib'];
  const ignoredProse = [
    'output/data.csv', 'output/raw.csv', 'output/test.dat', 'output/bold.csv', 'output/italic.dat',
    'output/under.csv', 'output/label.csv', 'output/ref.dat', 'output/cref.csv', 'output/cite.bib',
    'output/private.pdf', 'output/label.pdf',
  ];
  for (const file of [...expected, ...ignoredProse]) f.write(file, file);
  const tree = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(tree, 'output').sort(), expected);
  assert.equal((await f.repo.ignoredFiles([])).size, 0);
});

test('skips oversized ignored datasets before hashing them into Git objects', async t => {
  const f = fixture(t, String.raw`\data{../../output/huge.csv}
\data{../../output/small.csv}`);
  f.write('output/small.csv', 'x,y\n1,2\n');
  const huge = path.join(f.root, 'output/huge.csv');
  fs.writeFileSync(huge, '');
  fs.truncateSync(huge, 64 * 1024 * 1024 + 1);
  const tree = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(tree, 'output'), ['output/small.csv']);
});

test('tracked non-inferred formats such as svg do not suppress ignored generated pdfs', async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\begin{document}
\includegraphics{plot}
\includegraphics{diagram}
\end{document}`, {
    '.gitignore': '/output/\n/papers/draft/plot.pdf\n/papers/draft/diagram.png\n',
    'papers/draft/plot.svg': '<svg/>',
    'papers/draft/diagram.pdf': 'tracked pdf',
  });
  f.write('papers/draft/plot.pdf', 'generated pdf');
  f.write('papers/draft/diagram.png', 'ignored png');
  const tree = await buildInputTree(f.project, f.repo, f.tree);
  assert.equal(f.repo.blob(tree, 'papers/draft/plot.pdf')?.toString(), 'generated pdf');
  assert.equal(f.repo.blob(tree, 'papers/draft/diagram.png'), null);
});

test('inferred graphics search extensions across graphicspath before lower-precedence tracked formats, including xelatex', async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\graphicspath{{figures/}}
\begin{document}
\includegraphics{plot}
\includegraphics{chart}
\includegraphics{photo}
\end{document}`, {
    '.gitignore': [
      '/output/',
      '/papers/draft/figures/plot.pdf',
      '/papers/draft/figures/plot.png',
      '/papers/draft/plot.jpg',
      '/papers/draft/chart.png',
      '/papers/draft/photo.eps',
    ].join('\n') + '\n',
    'papers/draft/plot.png': 'tracked png',
    'papers/draft/chart.eps': 'tracked eps',
    'papers/draft/photo.png': 'tracked photo png',
  });
  f.write('papers/draft/figures/plot.pdf', 'ignored pdf in graphicspath');
  f.write('papers/draft/figures/plot.png', 'ignored png in graphicspath');
  f.write('papers/draft/plot.jpg', 'ignored jpg');
  f.write('papers/draft/chart.png', 'ignored png');
  f.write('papers/draft/photo.eps', 'ignored eps');

  const pdflatexTree = await buildInputTree(f.project, f.repo, f.tree);
  assert.equal(f.repo.blob(pdflatexTree, 'papers/draft/figures/plot.pdf')?.toString(), 'ignored pdf in graphicspath');
  assert.equal(f.repo.blob(pdflatexTree, 'papers/draft/figures/plot.png'), null);
  assert.equal(f.repo.blob(pdflatexTree, 'papers/draft/plot.jpg'), null);

  const xelatexTree = await buildInputTree({ ...f.project, engine: 'xelatex' }, f.repo, f.tree);
  assert.equal(f.repo.blob(xelatexTree, 'papers/draft/figures/plot.pdf')?.toString(), 'ignored pdf in graphicspath');
  assert.equal(f.repo.blob(xelatexTree, 'papers/draft/chart.png')?.toString(), 'ignored png');
  assert.equal(f.repo.blob(xelatexTree, 'papers/draft/photo.eps'), null);
});

test('case-insensitive discovery handles mixed-case spellings, reverse freeze order, and mismatched input casing', async t => {
  const f = fixture(t, String.raw`\begin{document}
\includegraphics{../../output/Fig.pdf}
\includegraphics{../../output/fig.pdf}
\input{section}
\end{document}`, {
    'papers/draft/Section.tex': String.raw`\includegraphics{../../output/from-section.pdf}`,
  });
  f.repo.run(['config', 'core.ignorecase', 'true']);
  f.write('output/Fig.pdf', 'same');
  f.write('output/from-section.pdf', 'section figure');
  // In-tree junctions (all platforms) and leaf-file symlinks (POSIX) must still
  // be rejected under core.ignorecase=true.
  f.write('output/real/inside.pdf', 'inside');
  fs.symlinkSync(path.join(f.root, 'output/real'), path.join(f.root, 'output/linked'), 'junction');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(f.root, 'output/Fig.pdf'), path.join(f.root, 'output/alias.pdf'));
  }

  // Fig.pdf then fig.pdf, plus case-mismatched \input{section} -> Section.tex.
  const bothForward = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(bothForward, 'output').sort(), ['output/Fig.pdf', 'output/from-section.pdf']);

  // fig.pdf then Fig.pdf.
  const reversed = await f.repo.treeWithAsync(f.tree, {
    [main]: Buffer.from(String.raw`\begin{document}
\includegraphics{../../output/fig.pdf}
\includegraphics{../../output/Fig.pdf}
\includegraphics{../../output/linked/inside.pdf}
\includegraphics{../../output/alias.pdf}
\end{document}`),
  });
  const bothReversed = await buildInputTree(f.project, f.repo, reversed);
  assert.deepEqual(f.repo.files(bothReversed, 'output'), ['output/Fig.pdf']);

  // Case-only edit: freeze works regardless of revision ordering.
  const upperOnly = await f.repo.treeWithAsync(f.tree, { [main]: Buffer.from('\\includegraphics{../../output/Fig.pdf}') });
  const lowerOnly = await f.repo.treeWithAsync(f.tree, { [main]: Buffer.from('\\includegraphics{../../output/fig.pdf}') });
  const frozenForward = await freezeBuildInputs(f.project, f.repo, [upperOnly, lowerOnly]);
  const frozenReverse = await freezeBuildInputs(f.project, f.repo, [lowerOnly, upperOnly]);
  assert.ok(frozenForward);
  assert.equal(frozenReverse, frozenForward);
  assert.deepEqual(f.repo.files(frozenForward, 'output'), ['output/Fig.pdf']);
  const tree = await buildInputTree(f.project, f.repo, lowerOnly, frozenForward);
  assert.deepEqual(f.repo.files(tree, 'output'), ['output/fig.pdf']);

  // On a case-insensitive filesystem (e.g. macOS APFS), fig.pdf alone still finds physical Fig.pdf.
  if (fs.existsSync(path.join(f.root, 'output/fig.pdf'))) {
    const liveLower = await buildInputTree(f.project, f.repo, lowerOnly);
    assert.deepEqual(f.repo.files(liveLower, 'output'), ['output/fig.pdf']);
    assert.equal(f.repo.blob(liveLower, 'output/fig.pdf')?.toString(), 'same');
    const frozenLowerOnly = await freezeBuildInputs(f.project, f.repo, [lowerOnly]);
    assert.equal(frozenLowerOnly, frozenForward);
  }
});

test('unreadable ignored inputs skip gracefully instead of rejecting snapshots, and recover when readable again', {
  skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'requires POSIX file permissions',
  timeout: 90000,
}, async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
\includegraphics[width=20mm]{../../output/plot}
\end{document}`);
  const unreadablePng = path.join(f.root, 'output/plot.png');
  const { PDFDocument } = await import('mupdf');
  const doc = new PDFDocument();
  let validPdf: Uint8Array;
  try {
    doc.insertPage(-1, doc.addPage([0, 0, 30, 30], 0, {}, '1 0 0 rg 0 0 30 30 re f'));
    validPdf = doc.saveToBuffer('compress').asUint8Array();
  } finally { doc.destroy(); }
  f.write('output/plot.pdf', validPdf);
  f.write('output/plot.png', 'unreadable png');
  fs.chmodSync(unreadablePng, 0o000);
  t.after(() => { try { fs.chmodSync(unreadablePng, 0o644); } catch { /* cleaned up */ } });

  // Unreadable optional sibling candidate does not block readable plot.pdf.
  const withReadable = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(withReadable, 'output'), ['output/plot.pdf']);

  // Unreadable sole required figure degrades cleanly without rejecting snapshots.
  const readablePdf = path.join(f.root, 'output/plot.pdf');
  fs.chmodSync(readablePdf, 0o000);
  t.after(() => { try { fs.chmodSync(readablePdf, 0o644); } catch { /* cleaned up */ } });
  const withoutAssets = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(withoutAssets, 'output'), []);
  const changes = new Changes(path.join(f.dir, 'changes'));
  const changedPage = await changes.state('paper', f.root, 'token');
  assert.ok(changedPage);

  if (hasTex) {
    writeSettings(f.root, { main, source_dir: '', engine: 'pdflatex', halt_on_error: true });
    const manuscripts = new Manuscripts();
    t.after(() => manuscripts.forgetProject('paper'));
    const settled = async () => {
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        const { build } = await manuscripts.state('paper', f.root);
        if (build.status !== 'building') return build;
        await delay(60);
      }
      assert.fail('Compilation did not settle.');
    };
    assert.equal(await manuscripts.written('paper', f.root), withoutAssets);
    const failed = await settled();
    assert.equal(failed.status, 'failed');
    assert.ok(failed.failedAt, 'failedAt is populated through normal build-failure reporting');

    // Restoring permissions recovers compilation on the next poll.
    fs.chmodSync(readablePdf, 0o644);
    const ready = await settled();
    assert.equal(ready.status, 'ready', ready.error);
    assert.equal(ready.problems?.errors ?? 0, 0);
  } else {
    fs.chmodSync(readablePdf, 0o644);
  }
  const recovered = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(recovered, 'output'), ['output/plot.pdf']);
});

test('Stop keeps composed build snapshot so polling does not restart until edited, and cancels matching composed speculation', async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\begin{document}
\includegraphics{../../output/figure.pdf}
\end{document}`);
  f.write('output/figure.pdf', 'v1');
  const manuscripts = new Manuscripts();
  t.after(() => manuscripts.forgetProject('paper'));

  // Mock Builder.prototype.build so tests are fast and deterministic.
  let buildsStarted = 0;
  let releaseSpeculation!: () => void;
  let speculationStarted!: () => void;
  const speculationReady = new Promise<void>(resolve => { speculationStarted = resolve; });
  let foregroundReadyResolve: (() => void) | null = null;
  const nextForeground = () => new Promise<void>(resolve => { foregroundReadyResolve = resolve; });
  let speculativeSignal: AbortSignal | undefined;
  t.mock.method(Builder.prototype, 'build', function (this: Builder, rev: string, _targets?: string[], _seed?: unknown, options?: { signal?: AbortSignal; priority?: string }) {
    buildsStarted++;
    if (options?.priority === 'background') {
      speculativeSignal = options.signal;
      speculationStarted();
      return new Promise((_, reject) => {
        const abort = () => reject(new Error('cancelled'));
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener('abort', abort, { once: true });
        releaseSpeculation = () => reject(new Error('released'));
      });
    }
    foregroundReadyResolve?.();
    foregroundReadyResolve = null;
    // Foreground build stays pending until aborted.
    return new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
  });

  // 1) Start a foreground build on the composed tree, stop it, and verify polling does NOT restart.
  let fg = nextForeground();
  const started = await manuscripts.state('paper', f.root);
  assert.equal(started.build.status, 'building');
  assert.ok(started.build.buildId);
  await fg;
  const countAtStop = buildsStarted;
  assert.equal(await manuscripts.stopBuild('paper', f.root, started.build.buildId), true);

  const polled1 = await manuscripts.state('paper', f.root);
  const polled2 = await manuscripts.state('paper', f.root);
  assert.equal(polled1.build.status, 'stopped');
  assert.equal(polled2.build.status, 'stopped');
  assert.equal(buildsStarted, countAtStop, 'polling after Stop must not restart compilation');

  // 2) Regenerating the ignored figure DOES restart compilation.
  f.write('output/figure.pdf', 'v2');
  fg = nextForeground();
  const afterFigureEdit = await manuscripts.state('paper', f.root);
  assert.equal(afterFigureEdit.build.status, 'building');
  assert.notEqual(afterFigureEdit.build.tree, polled2.build.tree);
  await fg;
  assert.equal(buildsStarted, countAtStop + 1);
  assert.equal(await manuscripts.stopBuild('paper', f.root, afterFigureEdit.build.buildId!), true);

  // 3) predict() composes inputs once so Stop cancels a matching speculative build before engineKey resolves.
  const editedSource = String.raw`\documentclass{article}
\begin{document}
Edited.
\includegraphics{../../output/figure.pdf}
\end{document}`;
  const speculating = manuscripts.predict('paper', f.root, { [main]: Buffer.from(editedSource) });
  await speculationReady;
  const internals = manuscripts as unknown as {
    builds: Map<string, { tree: string; status: string; run?: { id: string; engineKey?: string } }>;
    speculation: Map<string, Set<{ tree?: string; sourceTree?: string; engineKey?: string }>>;
  };
  const pendingSpec = [...(internals.speculation.get('paper') ?? [])][0];
  assert.ok(pendingSpec?.tree, 'speculation records composed tree');
  f.write(main, editedSource);
  const composedWrittenTree = await manuscripts.written('paper', f.root);
  assert.equal(pendingSpec.tree, composedWrittenTree, 'speculation tree matches foreground composed tree');
  const current = internals.builds.get('paper');
  assert.ok(current?.run?.id);
  assert.equal(current.run.engineKey, undefined, 'foreground engineKey has not resolved yet');
  assert.equal(await manuscripts.stopBuild('paper', f.root, current.run.id), true);
  await speculating;
  releaseSpeculation?.();
  assert.equal(speculativeSignal?.aborted, true, 'Stop cancels matching composed speculative build');
});

const hasTex = (() => {
  try {
    execFileSync('pdflatex', ['--version'], { stdio: 'ignore' });
    execFileSync('latexmk', ['-v'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

test('the live manuscript compiles and refreshes an ignored figure without a Git change', { skip: !hasTex && 'needs latexmk and pdflatex', timeout: 90000 }, async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\usepackage{graphicx}
\newcommand{\panelimage}[1]{\includegraphics[width=20mm]{#1}}
\begin{document}
\panelimage{../../output/figure.pdf}
\end{document}`);
  const manuscripts = new Manuscripts();
  const { PDFDocument } = await import('mupdf');
  function figure(color: string) {
    const pdf = new PDFDocument();
    try {
      pdf.insertPage(-1, pdf.addPage([0, 0, 30, 30], 0, {}, `${color} rg 0 0 30 30 re f`));
      f.write('output/figure.pdf', pdf.saveToBuffer('compress').asUint8Array());
    } finally { pdf.destroy(); }
  }
  async function built() {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const { build } = await manuscripts.state('paper', f.root);
      if (build.status !== 'building') {
        assert.equal(build.status, 'ready', build.error);
        assert.equal(build.problems?.errors ?? 0, 0, JSON.stringify(await manuscripts.problems('paper')));
        return build;
      }
      await delay(60);
    }
    assert.fail('Compilation did not finish.');
  }
  try {
    figure('1 0 0');
    const old = await built();
    let refreshes = 0;
    manuscripts.on('change', () => { refreshes++; });
    await manuscripts.refresh('paper', f.root);
    assert.equal(refreshes, 0, 'refresh does not rebuild an unchanged augmented tree');
    figure('0 0 1');
    await manuscripts.refresh('paper', f.root);
    assert.ok(refreshes > 0, 'refresh starts a build without waiting for a state request');
    const fresh = await built();
    assert.notEqual(fresh.key, old.key);
    assert.notEqual(fresh.tree, old.tree);
    assert.notDeepEqual(fs.readFileSync(manuscripts.pdf('paper', fresh.key!)), fs.readFileSync(manuscripts.pdf('paper', old.key!)));
    assert.deepEqual(f.repo.files('HEAD', 'output'), []);
    assert.equal(f.repo.text(['status', '--porcelain']), '');
    const pair = await buildHistoryPair(f.root, 'HEAD', f.tree);
    assert.equal(pair.currentTree, fresh.tree);
    assert.equal(pair.old.key, pair.current.key);

    const changes = new Changes(path.join(f.dir, 'changes'));
    const source = fs.readFileSync(path.join(f.root, main), 'utf8');
    f.write(main, source.replace('\\begin{document}', '\\begin{document} Revised.'));
    async function nextRound(previous: number) {
      for (let i = 0; i < 180; i++) {
        const page = await changes.state('paper', f.root, 'token');
        assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
        if (page.latest && page.latest > previous) return page.latest;
        await delay(150);
      }
      assert.fail('Comparison did not refresh after regenerating the figure.');
    }
    const first = await nextRound(0);
    figure('0 1 0');
    assert.ok(await nextRound(first) > first);
  } finally { manuscripts.forgetProject('paper'); }
});

test('incremental builds preserve regenerated ignored inputs under build/ and do not resurrect removed ones', { skip: !hasTex && 'needs latexmk and pdflatex', timeout: 90000 }, async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
\includegraphics[width=20mm]{build/plot.pdf}
Data: \input{build/series.csv} \input{Build/extra.csv}
\end{document}`, {
    '.gitignore': 'build/\nBuild/\n',
  });
  const { PDFDocument, Document } = await import('mupdf');
  const makePlot = (color: string) => {
    const pdf = new PDFDocument();
    try {
      pdf.insertPage(-1, pdf.addPage([0, 0, 30, 30], 0, {}, `${color} rg 0 0 30 30 re f`));
      return Buffer.from(pdf.saveToBuffer('compress').asUint8Array());
    } finally { pdf.destroy(); }
  };
  const pdfText = (file: string) => {
    const doc = Document.openDocument(fs.readFileSync(file), 'application/pdf');
    try {
      const page = doc.loadPage(0), text = page.toStructuredText('');
      try { return text.asText(); } finally { text.destroy(); page.destroy(); }
    } finally { doc.destroy(); }
  };
  const builder = new Builder(f.project, f.repo, true);
  const plotV1 = makePlot('1 0 0'), plotV2 = makePlot('0 0 1');
  f.write('papers/draft/build/plot.pdf', plotV1);
  f.write('papers/draft/build/series.csv', 'SeriesOne\n');
  f.write('papers/draft/Build/extra.csv', 'ExtraOne\n');

  const first = await builder.build(f.tree);
  assert.match(pdfText(first.pdf), /SeriesOne/);
  assert.match(pdfText(first.pdf), /ExtraOne/);
  assert.deepEqual(fs.readFileSync(path.join(first.cwd, 'build/plot.pdf')), plotV1);

  // Regenerate both build/plot.pdf and build/series.csv; incremental build must NOT overwrite them with stale bytes from first.
  f.write('papers/draft/build/plot.pdf', plotV2);
  f.write('papers/draft/build/series.csv', 'SeriesTwo\n');
  f.write('papers/draft/Build/extra.csv', 'ExtraTwo\n');
  const second = await builder.build(f.tree);
  assert.notEqual(second.key, first.key);
  assert.deepEqual(fs.readFileSync(path.join(second.cwd, 'build/plot.pdf')), plotV2, 'regenerated build/plot.pdf must not be overwritten by previous build');
  assert.equal(fs.readFileSync(path.join(second.cwd, 'build/series.csv'), 'utf8'), 'SeriesTwo\n', 'regenerated build/series.csv must not be overwritten by previous build');
  assert.match(pdfText(second.pdf), /SeriesTwo/);
  assert.match(pdfText(second.pdf), /ExtraTwo/);
  assert.notDeepEqual(fs.readFileSync(second.pdf), fs.readFileSync(first.pdf));

  // Removing build/series.csv and Build/extra.csv must not resurrect them from the previous build's output directory.
  fs.rmSync(path.join(f.root, 'papers/draft/build/series.csv'));
  fs.rmSync(path.join(f.root, 'papers/draft/Build/extra.csv'));
  const withoutCsv = await f.repo.treeWithAsync(f.tree, {
    [main]: Buffer.from(String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
\includegraphics[width=20mm]{build/plot.pdf}
No data.
\end{document}`),
  });
  const third = await builder.build(withoutCsv);
  assert.equal(fs.existsSync(path.join(third.cwd, 'build/series.csv')), false, 'removed input under build/ must not be resurrected');
  assert.equal(fs.existsSync(path.join(third.cwd, 'Build/extra.csv')), false, 'removed input under Build/ must not be resurrected');
  assert.equal(fs.existsSync(path.join(third.cwd, 'build/extra.csv')), false, 'removed input under Build/ must not be resurrected in build/');
  assert.match(pdfText(third.pdf), /No data/);
});
