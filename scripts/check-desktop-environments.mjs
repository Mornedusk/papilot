// Native Windows test of the environment chooser. Run after desktop:build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, expect } from './playwright.mjs';

if (process.platform !== 'win32') throw new Error('Run this test on Windows.');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-environments-test-'));
const sshConfig = path.join(data, 'ssh_config');
fs.writeFileSync(sshConfig, 'Host papilot-smoke\n  HostName example.invalid\n');
const unpacked = process.arch === 'x64' ? 'win-unpacked' : `win-${process.arch}-unpacked`;
const executablePath = process.env.PAPILOT_DESKTOP_EXECUTABLE || path.resolve(`release/desktop/${unpacked}/Papilot.exe`);
const env = { ...process.env, PAPILOT_DESKTOP_DATA: data, PAPILOT_UPDATE_PROBE: '1', PAPILOT_SSH_CONFIG: sshConfig };
delete env.ELECTRON_RUN_AS_NODE;
let app;
const launch = () => electron.launch({ executablePath, env, chromiumSandbox: true, timeout: 90000 });
try {
  app = await launch();
  const chooser = await app.firstWindow();
  await expect(chooser.locator('h1')).toHaveText(/Choose a workspace environment|选择工作环境/);
  await expect(chooser.locator('#wsl-option .badge')).toBeVisible();
  await expect(chooser.locator('input[value=wsl]')).toBeChecked();
  await chooser.locator('input[value=wsl]').check();
  await expect(chooser.locator('#wsl')).toBeVisible();
  await expect(chooser.locator('#check-summary')).not.toBeEmpty();
  await expect(chooser.locator('#checks')).toHaveAttribute('aria-busy', 'false', { timeout: 60000 });
  if (await chooser.locator('#distribution option').count()) {
    await expect(chooser.locator('.check')).toHaveCount(3);
    await expect(chooser.locator('#status.error')).toHaveCount(0);
  }
  fs.mkdirSync('test-results', { recursive: true });
  await chooser.screenshot({ path: 'test-results/desktop-environments.png' });
  await chooser.locator('input[value=ssh]').check();
  await expect(chooser.locator('#ssh-host')).toBeVisible();
  await expect(chooser.locator('#ssh-hosts')).toBeAttached();
  await chooser.locator('#ssh-host').fill('-invalid');
  await chooser.locator('#continue').click();
  await expect(chooser.locator('#status.error')).toContainText(/Enter an SSH host|请输入 SSH 主机/);
  await expect(chooser.locator('#ssh-host')).toHaveAttribute('aria-invalid', 'true');
  await chooser.screenshot({ path: 'test-results/desktop-environments-ssh.png' });
  await chooser.locator('input[value=native]').check();
  await expect(chooser.locator('#checks')).toHaveAttribute('aria-busy', 'false', { timeout: 60000 });
  await expect(chooser.locator('[data-check=node]')).toHaveCount(0);
  await expect(chooser.locator('#checks')).not.toContainText('bundled');
  // Relaunch explicitly below so the replacement stays under the test driver.
  await app.evaluate(({ app }) => { app.relaunch = () => {}; });
  const closed = app.waitForEvent('close');
  await chooser.locator('#continue').click(); await closed; app = null;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'environment.json'), 'utf8')), { kind: 'native' });
  app = await launch();
  const main = await app.firstWindow({ timeout: 90000 });
  await main.waitForURL('http://127.0.0.1:*/', { timeout: 90000 });
  await expect(main.locator('.pdf-toolbar')).toBeVisible();
  await expect(main.locator('.desktop-environment')).toHaveCount(0);
  assert.equal(await main.evaluate(() => window.papilotDesktop.environment()), 'Windows');
  assert.equal(await main.evaluate(() => window.papilotEnvironment.info().then(() => false, () => true)), true, 'A server page cannot invoke the local chooser handlers');
  assert.deepEqual(await main.evaluate(() => Promise.all([
    window.papilotEnvironment.inspect({ kind: 'native' }),
    window.papilotEnvironment.help('node'),
    window.papilotEnvironment.copyInstall(),
  ].map(request => request.then(() => false, () => true)))), [true, true, true], 'Detection, external guides and clipboard stay restricted to the chooser');
  await main.evaluate(() => {
    localStorage.setItem('papilot:language', 'zh-Hans');
    localStorage.setItem('papilot:theme', 'dark');
  });
  await main.reload();
  await expect(main.locator('html')).toHaveAttribute('lang', 'zh-Hans');
  await expect(main.locator('html')).toHaveAttribute('data-theme', 'dark');
  const popup = app.waitForEvent('window');
  await main.locator('.settings-link').click();
  await main.locator('.settings-choice').filter({ hasText: 'Windows' }).getByRole('button').click();
  const settings = await popup;
  await expect(settings.locator('input[value=native]')).toBeChecked();
  await expect(settings.locator('h1')).toHaveText('选择工作环境');
  await expect(settings.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(settings.locator('label[data-kind="ssh"] .option-detail')).toHaveText('远程 Unix 主机');
  await settings.locator('input[value=ssh]').check();
  await expect(settings.getByRole('button', { name: '连接到 papilot-smoke', exact: true })).toBeVisible();
  await settings.screenshot({ path: 'test-results/desktop-environments-ssh-zh-dark.png' });
  await settings.locator('#ssh-host').fill('-invalid');
  await settings.locator('#continue').click();
  await expect(settings.locator('#status.error')).toHaveText('请输入 SSH 主机别名或 user@hostname。');
  await settings.close();
  console.log('PASS: first-launch environment selection, saved native mode, settings entry and IPC isolation.');
} catch (error) {
  const logs = await app?.evaluate(({ app }) => app.getPath('logs')).catch(() => undefined);
  const backend = logs && path.join(logs, 'backend.log');
  if (backend && fs.existsSync(backend)) console.error(fs.readFileSync(backend, 'utf8'));
  throw error;
} finally { await app?.close(); fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
