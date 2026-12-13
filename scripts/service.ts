import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT, DATA } from '../src/server/paths.ts';
import { isHeadlessEnvironment } from '../src/server/connect/config.ts';
import { serviceEnvironment } from '../src/server/service-environment.ts';
import {
  parseSystemdEnvFile,
  renderSystemdEnvFile,
  renderSystemdUnit,
  SYSTEMD_UNIT_NAME,
  systemdEnvFilePath,
  systemdUnitPath,
} from '../src/server/service-systemd.ts';

const action = process.argv[2] || '';
if (!['install', 'stop', 'restart', 'status', 'logs'].includes(action)) {
  throw new Error('Use install, stop, restart, status, or logs');
}

function writeAtomic(filePath: string, content: string, mode: number): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function tailFile(filePath: string, lines = 80): string {
  if (!fs.existsSync(filePath)) return '';
  const content = fs.readFileSync(filePath, 'utf8');
  return content.split(/\r?\n/).slice(-lines).join('\n').trimEnd();
}

if (process.platform === 'darwin') {
  const label = 'local.papilot';
  const domain = `gui/${process.getuid!()}`;
  const file = path.join(os.homedir(), 'Library/LaunchAgents', label + '.plist');

  const readPlistLogs = (): { outLog: string; errLog: string } => {
    const fallback = { outLog: path.join(DATA, 'service.log'), errLog: path.join(DATA, 'service.error.log') };
    if (!fs.existsSync(file)) return fallback;
    try {
      const parsed = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as {
        StandardOutPath?: unknown;
        StandardErrorPath?: unknown;
      };
      return {
        outLog: typeof parsed.StandardOutPath === 'string' && parsed.StandardOutPath.trim() ? parsed.StandardOutPath.trim() : fallback.outLog,
        errLog: typeof parsed.StandardErrorPath === 'string' && parsed.StandardErrorPath.trim() ? parsed.StandardErrorPath.trim() : fallback.errLog,
      };
    } catch {
      return fallback;
    }
  };

  if (action === 'stop') {
    execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'inherit' });
  } else if (action === 'restart') {
    if (!fs.existsSync(file)) {
      throw new Error(`Service ${label} is not installed. Run \`papilot service install\` first.`);
    }
    const kick = spawnSync('launchctl', ['kickstart', '-k', `${domain}/${label}`], { stdio: 'inherit' });
    if (kick.status !== 0) {
      execFileSync('launchctl', ['bootstrap', domain, file], { stdio: 'inherit' });
    }
  } else if (action === 'status') {
    const { outLog } = readPlistLogs();
    const res = spawnSync('launchctl', ['print', `${domain}/${label}`], { encoding: 'utf8' });
    if (res.status === 0) {
      const stateMatch = res.stdout.match(/\bstate = ([^\n]+)/);
      const pidMatch = res.stdout.match(/\bpid = (\d+)/);
      console.log(`Service ${label}: ${stateMatch?.[1]?.trim() || 'loaded'}${pidMatch ? ` (pid ${pidMatch[1]})` : ''}`);
      console.log(`Plist: ${file}`);
      console.log(`Logs:  ${outLog}`);
    } else {
      console.log(`Service ${label}: not running${fs.existsSync(file) ? ` (installed at ${file})` : ' (not installed)'}`);
      process.exitCode = 1;
    }
  } else if (action === 'logs') {
    const { outLog, errLog } = readPlistLogs();
    const outText = tailFile(outLog);
    const errText = tailFile(errLog);
    if (outText) {
      console.log(`=== ${outLog} ===\n${outText}`);
    }
    if (errText) {
      if (outText) console.log('');
      console.log(`=== ${errLog} ===\n${errText}`);
    }
    if (!outText && !errText) {
      console.log(`No service logs found at ${outLog}.`);
    }
  } else if (action === 'install') {
    const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let previous: NodeJS.ProcessEnv = {};
    if (fs.existsSync(file)) {
      try {
        previous = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', file], { encoding: 'utf8' }));
      } catch { /* An older or incomplete plist may not contain environment settings. */ }
    }
    const env = serviceEnvironment(ROOT, os.homedir(), process.execPath, process.env, previous, 'darwin');
    env.PAPILOT_SERVICE_MANAGER = 'launchd';
    env.PAPILOT_DATA = DATA;
    const args = ['/usr/bin/caffeinate', '-i', process.execPath, '--import', 'tsx', path.join(ROOT, 'src/server/main.ts')];
    const plist = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(ROOT)}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')}</dict>
<key>StandardOutPath</key><string>${xml(path.join(DATA, 'service.log'))}</string><key>StandardErrorPath</key><string>${xml(path.join(DATA, 'service.error.log'))}</string>
<key>ThrottleInterval</key><integer>10</integer></dict></plist>`;
    writeAtomic(file, plist, 0o600);
    try { execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch { /* first install */ }
    for (let attempt = 0; attempt < 40; attempt++) {
      try { execFileSync('launchctl', ['print', `${domain}/${label}`], { stdio: 'ignore' }); }
      catch { break; }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    execFileSync('launchctl', ['bootstrap', domain, file], { stdio: 'inherit' });
    console.log(`Installed ${label}. Starts after login and restarts if it exits. Logs: ${DATA}`);
  }
} else if (process.platform === 'linux') {
  const unitFile = systemdUnitPath(os.homedir(), process.env);
  const envFile = systemdEnvFilePath(DATA);

  const ensureSystemdUser = () => {
    const probe = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' });
    if (probe.error) {
      throw new Error('systemctl was not found. On systems without systemd (such as containers), run `papilot --headless` under your process supervisor.');
    }
    if (probe.status !== 0) {
      const detail = (probe.stderr || probe.stdout || '').trim();
      throw new Error(
        `systemd user session is unavailable${detail ? `: ${detail}` : ''}. ` +
        'Ensure you are in a normal login session (not su/container without systemd) or run `papilot --headless` directly.',
      );
    }
  };

  if (action === 'install') {
    ensureSystemdUser();
    fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(unitFile), { recursive: true, mode: 0o755 });
    let previous: NodeJS.ProcessEnv = {};
    if (fs.existsSync(envFile)) {
      try {
        previous = parseSystemdEnvFile(fs.readFileSync(envFile, 'utf8'));
      } catch { /* Ignore unreadable previous env file. */ }
    }
    const env = serviceEnvironment(ROOT, os.homedir(), process.execPath, process.env, previous, 'linux');
    env.PAPILOT_SERVICE_MANAGER = 'systemd';
    env.PAPILOT_DATA = DATA;
    if (isHeadlessEnvironment(process.env, 'linux')) {
      env.PAPILOT_HEADLESS = '1';
    }
    writeAtomic(envFile, renderSystemdEnvFile(env), 0o600);
    writeAtomic(unitFile, renderSystemdUnit({ nodePath: process.execPath, root: ROOT, envFile }), 0o644);
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'enable', SYSTEMD_UNIT_NAME], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME], { stdio: 'inherit' });
    console.log(`Installed ${SYSTEMD_UNIT_NAME} at ${unitFile}.`);
    console.log(`View logs with: papilot service logs (or journalctl --user -u ${SYSTEMD_UNIT_NAME} -f)`);
    try {
      const user = os.userInfo().username;
      const linger = spawnSync('loginctl', ['show-user', user, '-p', 'Linger', '--value'], { encoding: 'utf8' });
      if (linger.status === 0 && linger.stdout.trim().toLowerCase() === 'no') {
        console.log(`Tip: Run \`sudo loginctl enable-linger ${user}\` so Papilot keeps running after SSH logout and starts on boot.`);
      }
    } catch { /* loginctl is optional */ }
  } else if (action === 'stop') {
    ensureSystemdUser();
    execFileSync('systemctl', ['--user', 'stop', SYSTEMD_UNIT_NAME], { stdio: 'inherit' });
    console.log(`Stopped ${SYSTEMD_UNIT_NAME}.`);
  } else if (action === 'restart') {
    ensureSystemdUser();
    execFileSync('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME], { stdio: 'inherit' });
    console.log(`Restarted ${SYSTEMD_UNIT_NAME}.`);
  } else if (action === 'status') {
    ensureSystemdUser();
    const res = spawnSync('systemctl', ['--user', 'status', SYSTEMD_UNIT_NAME, '--no-pager'], { stdio: 'inherit' });
    process.exitCode = res.status ?? 1;
  } else if (action === 'logs') {
    const res = spawnSync('journalctl', ['--user', '-u', SYSTEMD_UNIT_NAME, '-n', '80', '--no-pager'], { stdio: 'inherit' });
    if (res.error) {
      throw new Error('journalctl was not found.');
    }
    process.exitCode = res.status ?? 0;
  }
} else {
  throw new Error('`papilot service` supports macOS (launchd) and Linux (systemd --user). On Windows, run `papilot --headless` with your process manager.');
}
