const api = window.papilotEnvironment, $ = id => document.getElementById(id);
let zh = /^zh\b/i.test(navigator.language);
const text = (en, cn) => zh ? cn : en;
function applyAppearance(appearance) {
  if (appearance) {
    zh = /^zh\b/i.test(appearance.locale);
    document.documentElement.dataset.theme = appearance.dark ? 'dark' : 'light';
  }
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  for (const element of document.querySelectorAll('[data-en]')) element.textContent = text(element.dataset.en, element.dataset.zh);
}
applyAppearance();
let platform = 'win32';
let discovering = true, checking = false, preparing = false, opening = false, report = null, generation = 0;
let startupError = '', failedEnvironment = null, discoveryError = '', sshTarget = '', activating = false;
const choice = () => document.querySelector('input[name=environment]:checked').value;
const value = () => choice() === 'wsl' ? { kind: 'wsl', distribution: $('distribution').value }
  : choice() === 'ssh' ? { kind: 'ssh', host: $('ssh-host').value.trim() } : { kind: 'native' };
const errorDetail = message => message.replace(/^Error invoking remote method 'papilot:environment:[^']+': (?:Error: )?/, '');
const status = (message = '', error = false, progress = false) => {
  const detail = errorDetail(message);
  const newline = error ? detail.indexOf('\n') : -1;
  $('status').textContent = newline < 0 ? detail : detail.slice(0, newline);
  $('status').className = error ? 'error' : progress ? 'working' : '';
  $('diagnostics').hidden = newline < 0;
  $('diagnostics').open = false;
  $('diagnostic-log').textContent = newline < 0 ? '' : detail.slice(newline + 1);
};
function hostInvalid(invalid) {
  $('ssh-host').setAttribute('aria-invalid', String(invalid));
  $('ssh-host').setAttribute('aria-describedby', invalid ? 'ssh-hint status' : 'ssh-hint');
  if (invalid) $('ssh-host').focus();
}
const startupFailure = (selected = value()) => !failedEnvironment || selected.kind === failedEnvironment.kind
  && (selected.kind === 'native' || selected.kind === 'wsl' && (!selected.distribution || selected.distribution === failedEnvironment.distribution)
    || selected.kind === 'ssh' && selected.host === failedEnvironment.host) ? startupError : '';
function render() {
  const mode = choice(), wsl = mode === 'wsl', ssh = mode === 'ssh';
  const available = wsl ? Boolean($('distribution').value) : !ssh || Boolean(value().host);
  const busy = discovering || preparing || opening;
  $('wsl').hidden = !wsl;
  $('ssh').hidden = !ssh;
  $('distribution-row').hidden = !available;
  $('install-wsl').hidden = !wsl || available || discovering;
  $('checks').hidden = ssh || !available;
  $('checks').setAttribute('aria-busy', String(checking || discovering));
  $('agent-note').hidden = ssh || !report;
  $('refresh').disabled = busy;
  $('refresh').hidden = ssh;
  $('check-title').textContent = ssh ? text('Connect to a host', '连接到主机') : text('Environment check', '环境检测');
  $('distribution').disabled = busy;
  $('ssh-host').disabled = busy;
  for (const radio of document.querySelectorAll('input[name=environment]')) radio.disabled = busy;
  for (const host of $('ssh-hosts').querySelectorAll('button')) {
    host.disabled = busy;
    host.toggleAttribute('data-connecting', opening && ssh && host.dataset.sshHost === sshTarget);
  }
  $('cancel').hidden = !preparing && !(ssh && opening && !activating);
  $('prepare').hidden = !wsl || Boolean(report?.prepared);
  $('prepare').disabled = busy || checking || !available || !report?.canPrepare;
  $('prepare').textContent = preparing ? text('Preparing…', '正在准备…') : text('Prepare WSL', '准备 WSL 环境');
  $('continue').hidden = wsl && !report?.prepared;
  $('continue').disabled = busy || checking || !ssh && (!report || wsl && !report.canPrepare);
  const missing = report?.checks.some(check => !check.ready);
  $('continue').textContent = opening ? text('Opening…', '正在打开…') : ssh ? text('Connect', '连接') : startupFailure() ? text('Retry Papilot', '重试启动') : missing ? text('Explore the demo', '先体验示例论文') : text('Open Papilot', '打开 Papilot');
  $('footer-note').textContent = ssh ? text('Papers, TeX, and agents run on the SSH host.', '论文、TeX 和智能体都在 SSH 主机上运行。') : wsl && report && !report.canPrepare
    ? text('Install Linux Node.js and npm to prepare this environment.', '先安装 Linux 版 Node.js 与 npm，才能准备此环境。')
    : startupFailure()
    ? text('Retry after fixing the startup error, or choose another environment.', '解决启动问题后重试，或选择其他环境。')
    : missing
    ? text('Git and TeX are needed to edit and compile. You can still explore the demo.', '编辑和编译需要 Git 与 TeX。你仍可先查看示例论文。')
    : text('You can switch later in Settings. Papers and sign-ins stay separate.', '之后可在设置中切换。论文与登录状态各自保留。');
}
function showChecks() {
  $('checks').replaceChildren();
  const wsl = choice() === 'wsl';
  const linux = wsl || platform === 'linux';
  const mac = !linux && platform === 'darwin';
  const system = linux ? 'Linux' : mac ? 'Mac' : 'Windows';
  const labels = { node: text('Node.js & npm', 'Node.js 与 npm'), git: 'Git', tex: 'LaTeX' };
  const guidance = {
    node: text('Install Linux Node.js LTS (22.22+) with npm in this distribution.', '在该发行版中安装 Linux 版 Node.js LTS（22.22+，含 npm）。'),
    git: linux ? text('Install Git in this Linux environment.', '在该 Linux 环境中安装 Git。') : text('Install Git on this computer, then check again.', '在本机安装 Git，然后重新检测。'),
    tex: mac ? text('Install MacTeX, including latexmk and SyncTeX.', '安装 MacTeX，并包含 latexmk 与 SyncTeX。') : linux ? text('Install TeX Live, including latexmk and SyncTeX.', '安装 TeX Live，并包含 latexmk 与 SyncTeX。') : text('Recommended: TeX Live for Windows, including latexmk.', '推荐 TeX Live Windows 版，包含 latexmk。'),
  };
  const visibleChecks = report?.checks
    ? report.checks.filter(check => wsl || !(check.id === 'node' && check.detail === 'bundled'))
    : (wsl ? ['node', 'git', 'tex'] : ['git', 'tex']).map(id => ({ id, ready: false }));
  for (const check of visibleChecks) {
    const row = document.createElement('div'); row.className = 'check ' + (!report ? 'loading' : check.ready ? 'ready' : 'missing'); row.dataset.check = check.id;
    const symbol = document.createElement('span'); symbol.className = 'check-symbol'; symbol.setAttribute('aria-hidden', 'true'); symbol.textContent = !report ? '·' : check.ready ? '✓' : '↓';
    const content = document.createElement('div'); content.className = 'check-content';
    const title = document.createElement('div'); title.className = 'check-title'; title.textContent = labels[check.id];
    const detail = document.createElement('div'); detail.className = 'check-detail';
    detail.textContent = !report ? checking || discovering ? text('Checking…', '正在检测…') : text('Not checked. Try checking again.', '尚未完成检测，请重试。') : check.ready
      ? check.detail || text('Tools found', '已检测到所需工具')
      : guidance[check.id] + (check.id === 'tex' && check.detail ? text(' Missing: ', ' 缺少：') + check.detail : '');
    content.append(title, detail); row.append(symbol, content);
    if (report && !check.ready) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'text-button';
      button.textContent = text('Install guide ↗', '安装指南 ↗'); button.setAttribute('aria-label', text('Install ', '安装 ') + labels[check.id]);
      button.onclick = () => openHelp(check.id === 'node' ? 'node' : check.id + system);
      row.append(button);
    } else { const state = document.createElement('span'); state.className = 'check-state'; state.textContent = report ? text('Ready', '就绪') : ''; row.append(state); }
    $('checks').append(row);
  }
}
async function check() {
  const ticket = ++generation, selected = value(), failure = startupFailure(selected);
  if (selected.kind === 'ssh') {
    report = null; checking = false;
    $('check-summary').textContent = text('Select an alias or enter a new destination.', '选择主机别名，或输入新的连接地址。');
    const problem = startupFailure({ kind: 'ssh', host: sshTarget || selected.host });
    status(problem, Boolean(problem)); render();
    return;
  }
  report = null; checking = true;
  // Missing WSL uses the install card; a failed backend must retain its reason.
  const message = failure || (selected.kind === 'wsl' && selected.distribution ? discoveryError : '');
  status(message, Boolean(message));
  showChecks(); render();
  $('check-summary').textContent = text('Checking your tools…', '正在检查所需工具…');
  if (selected.kind === 'wsl' && !selected.distribution) {
    checking = false; $('check-summary').textContent = text('No Linux distribution detected.', '尚未检测到 Linux 发行版。'); render(); return;
  }
  try {
    const result = await api.inspect(selected);
    if (ticket !== generation) return;
    report = result;
    const missing = report.checks.filter(item => !item.ready).length;
    $('check-summary').textContent = failure ? text('Papilot could not start in this environment.', 'Papilot 未能在此环境中启动。') : missing
      ? text(`${missing} ${missing === 1 ? 'tool needs' : 'tools need'} attention. Follow the guides below.`, `还需准备 ${missing} 项工具，请按下方指引安装。`)
      : report.prepared ? text('Everything is ready for your workspace.', '环境已就绪，可以打开工作区。') : text('Tools are ready. Prepare Papilot to continue.', '所需工具已就绪，准备 Papilot 后即可继续。');
  } catch (error) {
    if (ticket !== generation) return;
    $('check-summary').textContent = text('Could not finish the check.', '暂时无法完成检测。'); status([failure, error.message].filter(Boolean).join('\n'), true);
  } finally { if (ticket === generation) { checking = false; showChecks(); render(); } }
}
async function refresh(first = false) {
  ++generation; discovering = true; report = null; render(); showChecks(); status();
  $('check-summary').textContent = text('Looking for available environments…', '正在查找可用环境…');
  const previous = $('distribution').value;
  try {
    const info = await api.info();
    applyAppearance(info.appearance);
    startupError = info.startupError || ''; failedEnvironment = info.current; discoveryError = info.discoveryError || '';
    platform = info.platform;
    $('wsl-option').hidden = info.windows === false;
    if (info.windows === false) $('native-name').textContent = info.nativeName;
    const hosts = info.sshHosts || [];
    $('ssh-hosts').replaceChildren(...hosts.map(host => {
      const item = document.createElement('li'), button = document.createElement('button');
      const icon = document.createElement('span'), label = document.createElement('span'), arrow = document.createElement('span');
      button.type = 'button'; button.dataset.sshHost = host;
      button.setAttribute('aria-label', text(`Connect to ${host}`, `连接到 ${host}`));
      icon.className = 'ssh-host-icon'; icon.textContent = '>_'; icon.setAttribute('aria-hidden', 'true');
      label.className = 'ssh-alias'; label.textContent = host;
      arrow.className = 'ssh-arrow'; arrow.textContent = '↗'; arrow.setAttribute('aria-hidden', 'true');
      button.append(icon, label, arrow); item.append(button);
      button.onclick = () => void open({ kind: 'ssh', host }, false);
      return item;
    }));
    $('ssh-empty').hidden = Boolean(hosts.length);
    $('distribution').replaceChildren(...info.distributions.map(name => new Option(name, name)));
    const preferred = first && info.current?.kind === 'wsl' ? info.current.distribution : previous;
    if (info.distributions.includes(preferred)) $('distribution').value = preferred;
    else $('distribution').value = info.distributions.find(name => /ubuntu/i.test(name)) || info.distributions[0] || '';
    if (first && info.current) {
      document.querySelector(`input[value=${info.current.kind}]`).checked = true;
      if (info.current.kind === 'ssh') {
        sshTarget = info.current.host;
        if (!hosts.includes(sshTarget)) $('ssh-host').value = sshTarget;
      }
    }
    discovering = false; await check();
  } catch (error) { discovering = false; checking = false; $('check-summary').textContent = text('Could not check this computer.', '暂时无法检测此电脑。'); status(error.message, true); }
  finally { render(); }
}
async function openHelp(key) { try { await api.help(key); } catch (error) { status(error.message, true); } }
for (const radio of document.querySelectorAll('input[name=environment]')) radio.addEventListener('change', () => { hostInvalid(false); $('output').hidden = true; void check(); });
$('distribution').addEventListener('change', () => { $('output').hidden = true; void check(); });
$('ssh-host').addEventListener('input', () => { sshTarget = ''; hostInvalid(false); $('output').hidden = true; status(); });
$('refresh').onclick = () => refresh();
$('help').onclick = () => openHelp('wsl');
$('copy-install').onclick = async () => { try { await api.copyInstall(); $('copy-install').textContent = text('Copied', '已复制'); } catch (error) { status(error.message, true); } };
$('cancel').onclick = async () => { try { await api.cancel(); } catch (error) { status(error.message, true); } };
api.onProgress(chunk => {
  if (choice() === 'ssh' && opening && chunk.trim()) $('output').hidden = false;
  $('log').textContent = ($('log').textContent + chunk).slice(-12000);
  $('log').scrollTop = $('log').scrollHeight;
});
api.onStage(stage => {
  if (!opening || choice() !== 'ssh') return;
  if (stage === 'activating') {
    activating = true;
    status(text('Opening the remote workspace…', '正在打开远程工作区…'), false, true);
    render();
  } else {
    status(text('Preparing Papilot on the host. The first connection can take a few minutes.', '正在主机上准备 Papilot，首次连接可能需要几分钟。'), false, true);
  }
});
$('prepare').onclick = async () => {
  preparing = true; $('output').hidden = false; $('output').open = false; $('log').textContent = ''; render();
  status(text('Preparing Papilot in Linux. The first download may take a few minutes.', '正在 Linux 中准备 Papilot，首次下载可能需要几分钟。'), false, true);
  try { await api.prepare(value()); preparing = false; await check(); }
  catch (error) { status(error.message, true); $('output').open = true; }
  finally { preparing = false; render(); }
};
async function open(selected, newHost) {
  if (opening || preparing || discovering) return;
  const ssh = selected.kind === 'ssh';
  if (ssh && !selected.host) { status(text('Enter a host name.', '请输入主机名。'), true); hostInvalid(true); return; }
  hostInvalid(false);
  opening = true; status();
  if (ssh) {
    sshTarget = selected.host;
    $('output').hidden = true; $('output').open = false; $('log').textContent = '';
    status(text(`Connecting to ${sshTarget}…`, `正在连接 ${sshTarget}…`), false, true);
  }
  render();
  try { await api.apply(selected); }
  catch (error) {
    const [summary] = errorDetail(error.message).split('\n', 1);
    const cancelled = ['SSH authentication cancelled.', 'Connection or setup cancelled.', '已取消 SSH 身份验证。', '已取消连接或环境准备。'].includes(summary);
    status(cancelled ? text('SSH connection cancelled.', '已取消 SSH 连接。') : error.message, !cancelled);
    opening = activating = false; render();
    if (ssh && newHost && /Enter an SSH host alias|请输入 SSH 主机别名/.test(error.message)) hostInvalid(true);
  }
}
$('form').onsubmit = event => {
  event.preventDefault();
  if (!$('continue').hidden && !$('continue').disabled) void open(value(), true);
};
void refresh(true);
