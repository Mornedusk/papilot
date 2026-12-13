import path from 'node:path';

export const SYSTEMD_UNIT_NAME = 'papilot.service';

export function systemdUnitPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.config');
  return path.posix.join(base, 'systemd', 'user', SYSTEMD_UNIT_NAME);
}

export function systemdEnvFilePath(dataDir: string): string {
  return path.posix.join(dataDir, 'service.env');
}

function assertSingleLine(value: string, label: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`${label} cannot contain NUL or newline characters.`);
  }
}

function escapeSystemdUnitPath(value: string, label: string): string {
  assertSingleLine(value, label);
  return value.replace(/%/g, '%%');
}

function quoteSystemdExecArg(value: string, label: string): string {
  assertSingleLine(value, label);
  // systemd.service(5): ExecStart= expands % specifiers and $VAR even inside double quotes.
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, () => '$$');
  return `"${escaped}"`;
}

export function renderSystemdUnit(options: {
  nodePath: string;
  root: string;
  envFile: string;
}): string {
  const entry = path.posix.join(options.root, 'src/server/main.ts');
  const workingDir = escapeSystemdUnitPath(options.root, 'WorkingDirectory');
  const envFile = escapeSystemdUnitPath(options.envFile, 'EnvironmentFile');
  const execStart = [
    quoteSystemdExecArg(options.nodePath, 'Node executable'),
    '--import',
    'tsx',
    quoteSystemdExecArg(entry, 'Server entrypoint'),
  ].join(' ');
  return [
    '[Unit]',
    'Description=Papilot Research Workspace',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${workingDir}`,
    `EnvironmentFile=${envFile}`,
    `ExecStart=${execStart}`,
    'Restart=always',
    'RestartSec=3',
    'KillMode=mixed',
    'TimeoutStopSec=15',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderSystemdEnvFile(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (/[\0\r\n]/.test(value)) continue;
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    lines.push(`${key}="${escaped}"`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

export function parseSystemdEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function parseSystemdUnit(content: string): {
  workingDirectory: string | null;
  environmentFile: string | null;
  environmentFileOptional: boolean;
  nodeExecutable: string | null;
} {
  let workingDirectory: string | null = null;
  let environmentFile: string | null = null;
  let environmentFileOptional = false;
  let nodeExecutable: string | null = null;
  const unescapeExec = (s: string) => s.replace(/%%/g, '%').replace(/\$\$/g, '$');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('WorkingDirectory=')) {
      workingDirectory = line.slice('WorkingDirectory='.length).trim().replace(/%%/g, '%') || null;
    } else if (line.startsWith('EnvironmentFile=')) {
      let raw = line.slice('EnvironmentFile='.length).trim();
      if (raw.startsWith('-')) {
        environmentFileOptional = true;
        raw = raw.slice(1);
      }
      environmentFile = raw.replace(/%%/g, '%') || null;
    } else if (line.startsWith('ExecStart=')) {
      const cmd = line.slice('ExecStart='.length).trim();
      if (cmd.startsWith('"')) {
        let token = '';
        for (let i = 1; i < cmd.length; i++) {
          if (cmd[i] === '\\' && i + 1 < cmd.length) {
            token += cmd[++i];
          } else if (cmd[i] === '"') {
            break;
          } else {
            token += cmd[i];
          }
        }
        nodeExecutable = unescapeExec(token) || null;
      } else {
        nodeExecutable = unescapeExec(cmd.split(/\s+/)[0] || '') || null;
      }
    }
  }
  return { workingDirectory, environmentFile, environmentFileOptional, nodeExecutable };
}
