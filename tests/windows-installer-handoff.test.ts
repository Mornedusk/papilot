import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = { skip: process.platform !== 'win32' };
test('Windows installer handoff supports NSIS, portable, child process grace wait, ownership and WSL failure reporting', windows, t => {
  const fixture = fileURLToPath(new URL('./fixtures/windows-installer-handoff.ps1', import.meta.url));
  const helper = fileURLToPath(new URL('../desktop/windows-update.ps1', import.meta.url));
  const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The runner's TEMP can use a Windows short path that PowerShell expands.
  const temp = fs.realpathSync.native(os.tmpdir());
  for (const scenario of ['nsis-success', 'nsis-junction', 'portable-success', 'portable-brackets', 'portable-reparse', 'digest', 'unconfirmed', 'parent', 'wsl-failure']) {
    const root = fs.mkdtempSync(path.join(temp, 'papilot-windows-handoff-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture,
      '-Helper', helper, '-FixtureRoot', root, '-Scenario', scenario], {
      encoding: 'utf8', timeout: 30_000, windowsHide: true,
      env: { ...process.env, PSModulePath: path.join(path.dirname(powershell), 'Modules') },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.handoffExists, false);
    assert.equal(report.lockExists, scenario === 'unconfirmed');
    assert.equal(report.artifactExists, scenario === 'unconfirmed');
    assert.equal(report.status.channel, 'stable');
    if (scenario === 'nsis-success' || scenario === 'nsis-junction') {
      assert.equal(report.status.phase, 'updated');
      assert.equal(report.status.currentVersion, '0.17.0');
      assert.ok(report.polls >= 2, 'Waited for matching child process while ignoring unrelated Papilot.exe');
      assert.deepEqual(report.calls, [
        { kind: 'installer', arguments: '/S /currentuser', wait: true, hidden: true },
        { kind: 'reopen', workingDirectory: path.join(root, 'Registered App') },
      ]);
    } else if (scenario === 'portable-success' || scenario === 'portable-brackets') {
      assert.equal(report.status.phase, 'updated');
      assert.equal(report.status.currentVersion, '0.17.0');
      assert.equal(report.parentWaited, true, 'Portable handoff waits for the extracted Electron parent process');
      if (scenario === 'portable-brackets') assert.equal(report.escapedLookup, true, 'Escapes [ and ] when waiting for portable executable exit');
      assert.equal(report.exeContent, 'new-installer-payload');
      assert.deepEqual(report.calls, [{ kind: 'reopen', workingDirectory: path.join(root, 'Registered App') }]);
    } else if (scenario === 'portable-reparse') {
      assert.equal(report.status.phase, 'failed');
      assert.equal(report.status.currentVersion, '0.16.0');
      assert.match(report.status.error, /portable Papilot executable is invalid/);
      assert.equal(report.exeContent, 'old-executable', 'Refuses to overwrite a reparse-point portable executable');
      assert.deepEqual(report.calls, [{ kind: 'reopen', workingDirectory: path.join(root, 'Registered App') }]);
    } else if (scenario === 'unconfirmed') {
      assert.equal(report.status.phase, 'restarting');
      assert.deepEqual(report.calls, []);
    } else {
      assert.equal(report.status.phase, 'failed');
      assert.equal(report.status.currentVersion, '0.16.0');
      assert.match(report.status.error, scenario === 'parent' ? /did not close/ : /SHA-256/);
      if (scenario === 'wsl-failure') {
        assert.equal(report.wslResult.succeeded, false);
        assert.match(report.wslResult.error, /SHA-256/);
      }
      assert.deepEqual(report.calls, scenario === 'parent' ? [] : [{ kind: 'reopen', workingDirectory: path.join(root, 'Registered App') }]);
    }
  }
});
