import fs from 'node:fs';
import path from 'node:path';

function canonicalPath(directory: string) {
  try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
}

/** launchd has no login shell. Keep the tool choices made by the installer. */
export function serviceEnvironment(
  root: string, home: string, executable: string,
  inherited: NodeJS.ProcessEnv, previous: NodeJS.ProcessEnv = {},
): Record<string, string> {
  // An explicit empty value clears a previously saved override.
  const toolPath = inherited.PAPILOT_SERVICE_PATH ?? previous.PAPILOT_SERVICE_PATH ?? '';
  // npm run service:install and npx prepend <root>/node_modules/.bin to PATH.
  // Keep checkout devDependencies behind host PATH and Homebrew so a newer
  // host Codex or agent binary is never shadowed by package.json copies.
  const checkoutBin = path.resolve(root, 'node_modules/.bin');
  const canonicalCheckoutBin = canonicalPath(checkoutBin);
  const inheritedEntries = (inherited.PATH || '').split(path.delimiter)
    .filter(directory => path.isAbsolute(directory) && canonicalPath(directory) !== canonicalCheckoutBin);
  const directories = [
    ...toolPath.split(path.delimiter),
    path.dirname(executable),
    ...inheritedEntries,
    '/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin',
    checkoutBin,
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ].filter(directory => path.isAbsolute(directory));
  const env: Record<string, string> = {
    PATH: [...new Set(directories)].join(path.delimiter), HOME: home, NODE_ENV: 'production',
  };
  for (const [key, value] of Object.entries(inherited)) if (key.startsWith('PAPILOT_') && value) env[key] = value;
  if (toolPath) env.PAPILOT_SERVICE_PATH = toolPath;
  return env;
}
