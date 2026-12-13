import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts, workingTree } from '../src/server/manuscript.ts';
import { writeSettings } from '../engine/src/core/config.ts';
import { PdfDocument, containsCenter } from '../engine/src/render/pdf.ts';
import { locateMark } from '../src/server/note-location.ts';
import type { Annotation } from '../src/shared.ts';

const latexmk = (() => {
  try {
    execFileSync('pdflatex', ['--version'], { stdio: 'ignore' });
    return execFileSync('which', ['latexmk'], { encoding: 'utf8' }).trim();
  } catch { return ''; }
})();

test('switching to another document stops the speculative build of the one before', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-switch-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts();
  try {
    fs.mkdirSync(path.join(root, 'letter'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nThesis.\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'letter/response.tex'), '\\documentclass{article}\n\\begin{document}\nLetter.\n\\end{document}\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '-q'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    const speculating = new AbortController();
    (manuscripts as unknown as { speculation: Map<string, Set<{ controller: AbortController }>> }).speculation.set('paper', new Set([{ controller: speculating }]));
    await manuscripts.documentChanged('paper', root, 'letter/response.tex');
    assert.equal(speculating.signal.aborted, true);
  } finally {
    // Only this paper's builds stop: stop() ends every later process of the file's tests.
    manuscripts.forgetProject('paper');
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('stopping a build cancels matching speculative builds across key-resolution timing orders', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-stop-speculation-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  type InternalBuild = {
    tree: string; status: 'building' | 'ready' | 'failed' | 'stopped'; key?: string;
    run?: { id: string; controller: AbortController; force?: boolean; engineKey?: string; onKey?: (key: string) => void };
  };
  type InternalSpeculation = { controller: AbortController; tree?: string; sourceTree?: string; engineKey?: string };
  const internals = manuscripts as unknown as {
    builds: Map<string, InternalBuild>;
    speculation: Map<string, Set<InternalSpeculation>>;
  };
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/main.tex'), '\\documentclass{article}\n\\begin{document}\nSpeculation.\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'README.md'), 'Original.\n');
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    const tree1 = await workingTree(root);
    const sourceTree = git('rev-parse', 'HEAD:src');
    fs.writeFileSync(path.join(root, 'README.md'), 'Outside source_dir.\n');
    const tree2 = await workingTree(root);
    assert.notEqual(tree2, tree1);

    // Order A1: speculative build already has its engine key; foreground build exposed buildId before resolving engineKey.
    const matchingA = new AbortController(), unrelatedA = new AbortController(), runA = new AbortController();
    internals.speculation.set('paper', new Set([
      { controller: matchingA, tree: tree1, sourceTree: tree1, engineKey: 'key-1' },
      { controller: unrelatedA, tree: 'other-tree', sourceTree: 'other-tree', engineKey: 'key-other' },
    ]));
    internals.builds.set('paper', { tree: tree1, status: 'building', run: { id: 'build-a', controller: runA, force: false } });
    assert.equal(await manuscripts.stopBuild('paper', root, 'build-a'), true);
    assert.equal(matchingA.signal.aborted, true, 'matching speculative build is aborted even before foreground resolves engineKey');
    assert.equal(unrelatedA.signal.aborted, false, 'unrelated speculative build is preserved');
    assert.equal(runA.signal.aborted, true);

    // Order A2: non-source edit changes root tree while source_dir subtree still matches.
    const matchingSubdir = new AbortController(), unrelatedSubdir = new AbortController(), runSubdir = new AbortController();
    internals.speculation.set('paper', new Set([
      { controller: matchingSubdir, tree: tree1, sourceTree, engineKey: 'key-subdir' },
      { controller: unrelatedSubdir, tree: 'other-tree', sourceTree: 'other-sub', engineKey: 'key-other' },
    ]));
    internals.builds.set('paper', { tree: tree2, status: 'building', run: { id: 'build-sub', controller: runSubdir, force: false } });
    assert.equal(await manuscripts.stopBuild('paper', root, 'build-sub'), true);
    assert.equal(matchingSubdir.signal.aborted, true, 'matching source_dir speculative build is reconciled before Stop returns');
    assert.equal(unrelatedSubdir.signal.aborted, false);

    // Order A3: deferred onKey reconciliation cancels predictions present at Stop without touching predictions created later.
    const atStop = new AbortController(), runDeferred = new AbortController();
    const runObj: NonNullable<InternalBuild['run']> = { id: 'build-deferred', controller: runDeferred, force: false };
    internals.speculation.set('paper', new Set([{ controller: atStop, engineKey: 'key-deferred' }]));
    internals.builds.set('paper', { tree: tree2, status: 'building', run: runObj });
    assert.equal(await manuscripts.stopBuild('paper', root, 'build-deferred'), true);
    const createdLater = new AbortController();
    internals.speculation.get('paper')!.add({ controller: createdLater, tree: tree2, engineKey: 'key-deferred' });
    runObj.onKey?.('key-deferred');
    assert.equal(atStop.signal.aborted, true, 'deferred reconciliation aborts prediction present at Stop');
    assert.equal(createdLater.signal.aborted, false, 'predictions created after Stop are protected');

    // Order B: foreground build already resolved engineKey; speculative build has not resolved its key yet.
    const pendingSpec = new AbortController(), unrelatedB = new AbortController(), runB = new AbortController();
    internals.speculation.set('paper', new Set([
      { controller: pendingSpec },
      { controller: unrelatedB, tree: 'other-tree', engineKey: 'key-other' },
    ]));
    internals.builds.set('paper', { tree: tree2, status: 'building', run: { id: 'build-b', controller: runB, force: false, engineKey: 'key-b' } });
    assert.equal(await manuscripts.stopBuild('paper', root, 'build-b'), true);
    assert.equal(pendingSpec.signal.aborted, true, 'unresolved speculative build is aborted when foreground key is known');
    assert.equal(unrelatedB.signal.aborted, false);
  } finally {
    manuscripts.forgetProject('paper');
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('stopping a build preserves recoverable errors of a ready PDF and strips errors from a failed build', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-stop-problems-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const internals = manuscripts as unknown as {
    builds: Map<string, Record<string, unknown>>;
  };
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n');
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    const tree = await workingTree(root);

    // Ready PDF (e.g. halt_on_error: false) with a recoverable error and a warning.
    const recoverable = { kind: 'error', severity: 'error', message: 'Undefined control sequence.' };
    const warning = { kind: 'warning', severity: 'warning', message: 'Overfull \\hbox.' };
    const readyPrevious = {
      tree, status: 'ready', key: 'ready-pdf', problemsKey: 'ready-pdf',
      problems: [recoverable, warning], log: path.join(root, 'main.log'), logFolder: root,
    };
    internals.builds.set('paper', {
      tree, status: 'building', key: 'ready-pdf', problemsKey: 'ready-pdf', problems: readyPrevious.problems,
      run: { id: 'stop-ready', controller: new AbortController(), previous: readyPrevious },
    });
    assert.equal(await manuscripts.stopBuild('paper', root, 'stop-ready'), true);
    const afterReadyStop = await manuscripts.state('paper', root);
    assert.equal(afterReadyStop.build.status, 'stopped');
    assert.equal(afterReadyStop.build.key, 'ready-pdf');
    assert.deepEqual(afterReadyStop.build.problems, { errors: 1, warnings: 1, minor: 0 });
    const readyProblems = await manuscripts.problems('paper');
    assert.equal(readyProblems.problems.filter(p => p.severity === 'error').length, 1, 'recoverable error stays on retained PDF');
    assert.equal(readyProblems.problems.filter(p => p.severity === 'warning').length, 1);

    // Stopping a subsequent build after an already-stopped build still preserves the ready PDF's problems.
    const stoppedPrevious = internals.builds.get('paper');
    internals.builds.set('paper', {
      tree, status: 'building', key: 'ready-pdf', problemsKey: 'ready-pdf', problems: readyPrevious.problems,
      run: { id: 'stop-again', controller: new AbortController(), previous: stoppedPrevious },
    });
    assert.equal(await manuscripts.stopBuild('paper', root, 'stop-again'), true);
    assert.deepEqual((await manuscripts.state('paper', root)).build.problems, { errors: 1, warnings: 1, minor: 0 });

    // Failed build with a retained PDF: strip the failed build's errors, keep the retained PDF's warnings.
    const failureError = { kind: 'error', severity: 'error', message: 'Fatal error.' };
    const failedPrevious = {
      tree, status: 'failed', key: 'ready-pdf', problemsKey: 'ready-pdf', failureId: 'fail-1',
      error: 'LaTeX failed to compile.', problems: [failureError, warning],
      log: path.join(root, 'failed.log'), logFolder: root,
    };
    internals.builds.set('paper', {
      tree, status: 'building', key: 'ready-pdf', problemsKey: 'ready-pdf', problems: failedPrevious.problems,
      run: { id: 'stop-failed', controller: new AbortController(), previous: failedPrevious },
    });
    assert.equal(await manuscripts.stopBuild('paper', root, 'stop-failed'), true);
    const afterFailedStop = await manuscripts.state('paper', root);
    assert.equal(afterFailedStop.build.status, 'stopped');
    assert.equal(afterFailedStop.build.error, undefined);
    assert.equal(afterFailedStop.build.failureId, undefined);
    assert.deepEqual(afterFailedStop.build.problems, { errors: 0, warnings: 1, minor: 0 });
    const failedProblems = await manuscripts.problems('paper');
    assert.equal(failedProblems.problems.filter(p => p.severity === 'error').length, 0, 'failed build errors are removed');
    assert.equal(failedProblems.problems.filter(p => p.severity === 'warning').length, 1);
    assert.equal(failedProblems.log, false);

    // Failed build with no retained PDF: clear problems completely.
    const failedNoPdf = {
      tree, status: 'failed', failureId: 'fail-2', error: 'LaTeX failed to compile.',
      problems: [failureError], log: path.join(root, 'failed.log'), logFolder: root,
    };
    internals.builds.set('paper', {
      tree, status: 'building', problems: failedNoPdf.problems,
      run: { id: 'stop-failed-empty', controller: new AbortController(), previous: failedNoPdf },
    });
    assert.equal(await manuscripts.stopBuild('paper', root, 'stop-failed-empty'), true);
    const afterEmptyStop = await manuscripts.state('paper', root);
    assert.equal(afterEmptyStop.build.status, 'stopped');
    assert.equal(afterEmptyStop.build.problems, undefined);
  } finally {
    manuscripts.forgetProject('paper');
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('stopping a foreground build before its engine key resolves terminates a matching live speculative compiler', { skip: !latexmk && 'needs latexmk and pdflatex', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-stop-live-spec-')), root = path.join(base, 'paper');
  const pidFile = path.join(base, 'compiler.pid');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const manuscripts = new Manuscripts();
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; return false; }
  };
  let pid = 0;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nInitial.\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'slow.latexmkrc'), `open(my $pid, '>', '${pidFile.replaceAll('\\', '/').replaceAll("'", "\\'")}') or die $!; print $pid "$$"; close($pid); sleep 40;\n`);
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    writeSettings(root, { main: 'main.tex', engine: 'pdflatex', latexmkrc: 'slow.latexmkrc' });

    const updated = '\\documentclass{article}\n\\begin{document}\nPredicted edit.\n\\end{document}\n';
    const speculating = manuscripts.predict('paper', root, { 'main.tex': Buffer.from(updated) });
    for (let i = 0; i < 300 && !pid; i++) {
      if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (!pid) await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.ok(pid && alive(pid), 'speculative build started a real latexmk process');

    // Apply the predicted edit and start the foreground build, then stop immediately
    // before the foreground build resolves its own engineKey.
    fs.writeFileSync(path.join(root, 'main.tex'), updated);
    await manuscripts.written('paper', root);
    const current = (manuscripts as unknown as { builds: Map<string, { run?: { id: string; engineKey?: string } }> }).builds.get('paper');
    assert.ok(current?.run?.id, 'foreground build exposed its buildId immediately');
    assert.equal(current.run.engineKey, undefined, 'foreground engineKey is still pending');

    assert.equal(await manuscripts.stopBuild('paper', root, current.run.id), true);
    await speculating;
    for (let i = 0; i < 150 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(alive(pid), false, 'Stop terminates the matching speculative compiler process');
  } finally {
    manuscripts.forgetProject('paper');
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('manual compilation runs TeX again on unchanged sources and preserves the last PDF on failure', { skip: !latexmk && 'needs latexmk and pdflatex', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-recompile-'));
  const root = path.join(base, 'paper'), bin = path.join(base, 'bin');
  const calls = path.join(base, 'calls'), fail = path.join(base, 'fail');
  const previousPath = process.env.PATH;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const manuscripts = new Manuscripts();
  const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  async function settled(target = manuscripts) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const { build } = await target.state('paper', root);
      if (build.status !== 'building') return build;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    fs.mkdirSync(root); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nCompile this paper again.\n\\end{document}\n');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial paper');
    // Count actual compiler launches, including a failure outside the source
    // tree; changing the TeX files would conceal the unchanged-source bug.
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, 'compile\\n');
if (fs.existsSync(${JSON.stringify(fail)})) { console.error('Compiler temporarily unavailable'); process.exit(1); }
const result = require('node:child_process').spawnSync(${JSON.stringify(latexmk)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + previousPath;
    const tree = await workingTree(root);
    const first = await settled();
    assert.equal(first.status, 'ready', first.error);
    assert.equal(count(), 1);
    const originalPdf = manuscripts.pdf('paper', first.key!);
    const originalBytes = fs.readFileSync(originalPdf);
    const document = new PdfDocument(originalPdf), firstPage = document.page(0);
    const rects = firstPage.search('Compile this paper again.').map(([x0, y0, x1, y1]): Annotation['rect'] => [x0 / firstPage.width, y0 / firstPage.height, x1 / firstPage.width, y1 / firstPage.height]);
    document.close();
    assert.equal(rects.length, 1);
    const textNote: Annotation = { id: 'text', projectId: 'paper', key: first.key!, page: 0, rect: rects[0], rects, quote: 'Compile this paper again.', comment: 'Keep this instruction.', group: 'blue', source: null, createdAt: 1 };
    const regionNote: Annotation = { ...textNote, id: 'region', rects: undefined, group: undefined, comment: 'Keep the boxed region, too.' };
    await manuscripts.state('paper', root);
    assert.equal(count(), 1, 'Background reads reuse the successful build');

    const started = await manuscripts.state('paper', root, true);
    assert.equal(started.build.status, 'building', 'Clicking the green button must start a new build');
    assert.equal(started.build.key, first.key, 'Keep showing the last PDF while compiling');
    await Promise.all([manuscripts.state('paper', root, true), manuscripts.state('paper', root, true)]);
    const second = await settled();
    assert.equal(second.status, 'ready', second.error);
    assert.equal(count(), 2, 'Bypass the disk cache, but coalesce requests during a build');
    assert.notEqual(second.key, first.key, 'The browser receives a fresh PDF URL');
    assert.deepEqual(fs.readFileSync(originalPdf), originalBytes, 'Existing review PDFs are not overwritten');
    const preserved = await manuscripts.reanchor('paper', root, [textNote, regionNote]);
    assert.deepEqual(preserved.map(note => note.key), [second.key, second.key]);
    assert.deepEqual(preserved.map(note => [note.id, note.comment, note.quote, note.group]), [textNote, regionNote].map(note => [note.id, note.comment, note.quote, note.group]));
    const restarted = new Manuscripts(), restartedBuild = await settled(restarted);
    const recovered = await restarted.reanchor('paper', root, preserved);
    assert.deepEqual(recovered.map(note => note.key), [restartedBuild.key, restartedBuild.key], 'Saved PDF caches recover anchors after a server restart');

    const previousPdf = manuscripts.pdf('paper', second.key!);
    const previousBytes = fs.readFileSync(previousPdf);
    fs.writeFileSync(fail, 'fail');
    await manuscripts.state('paper', root, true);
    const failed = await settled();
    assert.equal(failed.status, 'failed');
    assert.equal(count(), 3);
    assert.equal(manuscripts.pdf('paper', failed.key!), previousPdf);
    assert.deepEqual(fs.readFileSync(previousPdf), previousBytes);
    await manuscripts.state('paper', root);
    assert.equal(count(), 3, 'A failed build waits for an explicit retry');

    fs.unlinkSync(fail);
    await manuscripts.state('paper', root, true);
    const retried = await settled();
    assert.equal(retried.status, 'ready', retried.error);
    assert.equal(count(), 4);
    assert.equal(await workingTree(root), tree, 'Recompiling does not edit the paper or its Git index');
    assert.equal(git('status', '--porcelain'), '');

    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nA new opening paragraph.\\par\\vspace{2cm}\nCompile this paper again.\n\\end{document}\n');
    const movedBuild = await settled();
    assert.equal(movedBuild.status, 'ready', movedBuild.error);
    const moved = await manuscripts.reanchor('paper', root, preserved);
    assert.equal(moved[0].key, movedBuild.key, 'A unique text selection follows the paragraph');
    assert.ok(moved[0].rect[1] > preserved[0].rect[1]);
    assert.equal(moved[1].key, second.key, 'A region on a changed page waits for confirmation');
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nThe marked paragraph was removed.\n\\end{document}\n');
    await settled();
    const unresolved = await manuscripts.reanchor('paper', root, moved);
    assert.deepEqual(unresolved, moved, 'Removed or uncertain annotations are kept, not deleted or placed elsewhere');
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('AI review freezes the task copy and repositions only a surviving passage when copied to the manuscript', { skip: !latexmk && 'needs latexmk and pdflatex', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-copy-')), root = path.join(base, 'paper'), worktree = path.join(base, 'task');
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const manuscript = new Manuscripts();
  const tex = (body: string) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
  async function ready() {
    for (let attempt = 0; attempt < 400; attempt++) {
      const { build } = await manuscript.state('paper', root);
      if (build.status !== 'building') { assert.equal(build.status, 'ready', build.error); return build; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    const passage = 'The task copy keeps its original claim.';
    fs.writeFileSync(path.join(root, 'main.tex'), tex(passage));
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    git('worktree', 'add', '--detach', worktree, 'HEAD');
    const changed = tex('New introductory material.\\newpage\n' + passage);
    fs.writeFileSync(path.join(root, 'main.tex'), changed);
    const captured = await manuscript.captureReview(root, worktree, 'review-copy');
    assert.ok(captured.pdf && fs.existsSync(captured.pdf));
    // Another review of the same build, even after a restart, reuses its lines.
    const restarted = new Manuscripts();
    restarted.snapshotPdf = async () => { throw new Error('The pages were read again'); };
    const again = await restarted.captureReview(root, worktree, 'review-copy-again');
    assert.deepEqual([again.key, again.lines], [captured.key, captured.lines]);
    const originalPdf = fs.readFileSync(captured.pdf!);
    assert.ok(captured.lines.some(line => line.text === passage));
    assert.ok(!captured.lines.some(line => line.text.includes('New introductory')));
    const line = captured.lines.find(line => line.text === passage)!;
    const note: Annotation = { id: 'finding', projectId: 'paper', key: captured.key, page: line.page, rect: line.rect, rects: [line.rect], quote: passage, comment: 'Qualify this claim.', source: null, createdAt: 1 };
    await ready();
    const placed = await manuscript.placeReviewNote('paper', root, note, captured.pdf!);
    assert.equal(placed.page, 1);
    assert.equal(placed.comment, note.comment);
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), changed);
    assert.equal(fs.readFileSync(path.join(worktree, 'main.tex'), 'utf8'), tex(passage));
    assert.equal(git('diff', '--cached', '--name-only'), '');
    fs.writeFileSync(path.join(root, 'main.tex'), tex('An entirely different paper without the reviewed passage.'));
    await ready();
    await assert.rejects(manuscript.placeReviewNote('paper', root, note, captured.pdf!), /could not be located reliably/);
    assert.deepEqual(fs.readFileSync(captured.pdf!), originalPdf);
    const preserved = await new Manuscripts().preserveReviewPdf(root, 'review-copy', manuscript.pdf('paper', (await ready()).key!));
    assert.deepEqual(fs.readFileSync(preserved), originalPdf, 'a restarted server retains the original task PDF');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('AI review reports a task copy that does not compile and keeps no PDF for it', { skip: !latexmk && 'needs latexmk and pdflatex', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-broken-')), root = path.join(base, 'paper'), worktree = path.join(base, 'task');
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\undefinedcommand\n\\end{document}\n');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    git('worktree', 'add', '--detach', worktree, 'HEAD');
    const manuscript = new Manuscripts();
    await assert.rejects(manuscript.captureReview(root, worktree, 'broken-copy'), /could not be compiled for AI review/);
    assert.equal(await manuscript.savedReviewPdf(root, 'broken-copy'), null);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('a note on pages that a newer build replaced is still located, in the file as it is now', { skip: !latexmk && 'needs latexmk and pdflatex', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-older-pages-'));
  const root = path.join(base, 'paper'), file = path.join(root, 'main.tex');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const tex = (...body: string[]) => ['\\documentclass{article}', '\\begin{document}', ...body, '\\end{document}', ''].join('\n');
  const manuscripts = new Manuscripts();
  async function settled() {
    for (let attempt = 0; attempt < 300; attempt++) {
      const { build } = await manuscripts.state('paper', root);
      if (build.status !== 'building') return build;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(file, tex('An opening paragraph.', '', 'Mark this sentence on the older pages.'));
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial paper');
    const first = await settled();
    assert.equal(first.status, 'ready', first.error);
    const document = new PdfDocument(manuscripts.pdf('paper', first.key!)), page = document.page(0);
    const rects = page.search('Mark this sentence on the older pages.').map(([x0, y0, x1, y1]): Annotation['rect'] => [x0 / page.width, y0 / page.height, x1 / page.width, y1 / page.height]);
    document.close();
    assert.equal(rects.length, 1);

    // The author is still looking at the first pages while a newer build lands.
    fs.writeFileSync(file, tex('A new first paragraph.', '', 'Another new paragraph.', '', 'An opening paragraph.', '', 'Mark this sentence on the older pages.'));
    const second = await settled();
    assert.equal(second.status, 'ready', second.error);
    assert.notEqual(second.key, first.key);
    assert.ok(fs.existsSync(manuscripts.pdf('paper', first.key!)), 'The pages on screen stay readable');
    assert.ok((await manuscripts.words('paper', first.key!, 0)).words.length > 0, 'Their words stay selectable');
    const located = await manuscripts.locate('paper', first.key!, 0, rects[0], rects);
    assert.equal(located.quote, 'Mark this sentence on the older pages.');
    assert.equal(located.source?.file, 'main.tex');
    assert.deepEqual(located.source?.lines, [9, 9], 'Lines name the passage in the file as it is now');
    assert.equal(located.source?.excerpt, 'Mark this sentence on the older pages.');

    // A bounded diff that times out cannot prove where the old passage moved.
    // Keep the selected quote, but never attach its stale compiled line number.
    const oldPdf = manuscripts.pdf('paper', first.key!), oldDocument = new PdfDocument(oldPdf);
    let comparisons = 0;
    try {
      const unknown = await locateMark(oldDocument, { pdf: oldPdf, page: 0, rect: rects[0], rects, selected: '', working: root }, {
        containsCenter,
        opcodesWithin: () => { comparisons++; return null; },
      });
      assert.equal(comparisons, 1);
      assert.equal(unknown?.quote, 'Mark this sentence on the older pages.');
      assert.equal(unknown?.source, null, 'A timed-out diff does not identify current source lines');
    } finally { oldDocument.close(); }

    // A passage deleted since keeps its quote and names no lines.
    fs.writeFileSync(file, tex('A new first paragraph.'));
    const gone = await manuscripts.locate('paper', first.key!, 0, rects[0], rects);
    assert.equal(gone.quote, 'Mark this sentence on the older pages.');
    assert.equal(gone.source, null);
    fs.unlinkSync(file);
    const removed = await manuscripts.locate('paper', first.key!, 0, rects[0], rects);
    assert.equal(removed.quote, 'Mark this sentence on the older pages.');
    assert.equal(removed.source, null, 'A deleted source file cannot supply current coordinates');
  } finally {
    await manuscripts.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
