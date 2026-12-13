import { useEffect, useId, useRef, useState } from 'react';
import type { AgentId, PaperImport, Project } from '../shared.ts';
import { Icon } from './icons.tsx';
import { BrandIcon } from './brand-icon.tsx';
import { ChipSelect } from './chip-select.tsx';
import { FolderField } from './folder-browser.tsx';
import { t } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { droppedFolder, ignoredImportPath, type ImportFile } from './import-files.ts';
import { OverleafSignIn, overleafOrigin } from './overleaf.tsx';
import './import-dialog.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
const clock = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
// What a long compilation is doing, so it never looks stuck: latexmk's step,
// the LaTeX pass with the pages typeset in it, and the time since it started.
function BuildStatus({ draft }: { draft: PaperImport }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const progress = draft.phase === 'repairing' ? undefined : draft.progress;
  const typesetting = progress?.step === 'tex' && progress.pass > 0 ? progress : undefined;
  const label = draft.phase === 'repairing' ? t('The assistant is fixing compilation…')
    : progress?.step === 'bibliography' ? t('Processing the bibliography…')
      : progress?.step === 'pdf' ? t('Writing the PDF…')
        : typesetting ? t('Typesetting, pass {n}…', { n: typesetting.pass })
          : t('Preparing version history and compiling the PDF…');
  const total = typesetting?.total ? Math.max(typesetting.total, typesetting.pages) : null;
  return <div className="import-status">
    <span className="spinner"/>
    <div className="import-status-body">
      <div className="import-status-line"><span role="status">{label}</span>{draft.startedAt ? <span className="import-elapsed">{clock(now - draft.startedAt)}</span> : null}</div>
      {typesetting && <div className="import-progress">
        <div className="import-progress-track" role="progressbar" aria-label={t('Pages typeset')} aria-valuemin={0} aria-valuenow={typesetting.pages} {...(total ? { 'aria-valuemax': total } : {})}>
          <span className={total ? '' : 'indeterminate'} style={total ? { width: `${(100 * typesetting.pages) / total}%` } : undefined}/>
        </div>
        <span className="import-pages">{total ? t('Page {pages} of {total}', { pages: typesetting.pages, total }) : t('Page {pages}', { pages: typesetting.pages })}</span>
      </div>}
    </div>
  </div>;
}
export function ImportPanel({ api, agent, canRepair, source, onChooseFolder, onDone, onClose, onBusyChange }: { api: Api; agent: AgentId; canRepair: boolean; source?: 'overleaf'; onChooseFolder?: () => Promise<void>; onDone: (project: Project) => Promise<void>; onClose: () => void; onBusyChange: (busy: boolean) => void }) {
  const defaultMemoryKey = source === 'overleaf' ? 'papilot:overleaf-import' : 'papilot:paper-import';
  const memoryKey = useRef(defaultMemoryKey);
  const folder = useRef<HTMLInputElement>(null), zip = useRef<HTMLInputElement>(null), pending = useRef(false);
  const folderChooser = useRef<HTMLButtonElement>(null), [restoreFolderFocus, setRestoreFolderFocus] = useState(false);
  const linkInput = useRef<HTMLInputElement>(null), linkId = useId();
  const [link, setLink] = useState(''), [fromLink, setFromLink] = useState(false);
  // An Overleaf project keeps syncing once imported, unless the author
  // wants only a copy; syncing needs the author's Overleaf sign-in.
  // A project or invitation link syncs by default; a read-only view link
  // makes a copy, which needs no sign-in.
  const [keepSynced, setKeepSynced] = useState<boolean | null>(source === 'overleaf' ? true : null), [signIn, setSignIn] = useState<string | null>(null);
  const syncs = (url: string) => Boolean(overleafOrigin(url)) && (keepSynced ?? /\/project\/[a-f0-9]{24}/i.test(url));
  const overleafLink = Boolean(overleafOrigin(link));
  const [draft, setDraft] = useState<PaperImport | null>(null), [form, setForm] = useState({ name: '', path: '', main: '', engine: 'pdflatex' });
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [dragging, setDragging] = useState(false);
  const working = draft?.phase === 'building' || draft?.phase === 'repairing', locked = busy || working;
  function receive(value: PaperImport) { setDraft(value); setForm(current => ({ ...current, name: value.name, main: value.main, engine: value.engine })); browserStorage.setItem(memoryKey.current, value.id); }
  function forgetDraft() { browserStorage.removeItem(memoryKey.current); memoryKey.current = defaultMemoryKey; }
  useEffect(() => {
    folder.current?.setAttribute('webkitdirectory', '');
    if (source !== 'overleaf' && !browserStorage.getItem(memoryKey.current) && browserStorage.getItem('papilot:overleaf-import')) memoryKey.current = 'papilot:overleaf-import';
    const saved = browserStorage.getItem(memoryKey.current);
    let live = true;
    if (saved) { setBusy(true); api<PaperImport>('/imports/' + saved).then(value => { if (live) receive(value); }, () => { if (live) forgetDraft(); }).finally(() => { if (live) setBusy(false); }); }
    return () => { live = false; };
  }, []);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => {
    if (!draft || !working) return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { const value = await api<PaperImport>('/imports/' + draft!.id); if (live) { receive(value); setError(''); } }
      catch (failure) { if (live) setError((failure as Error).message); }
      if (live) timer = setTimeout(poll, 1000);
    }
    timer = setTimeout(poll, 500); return () => { live = false; clearTimeout(timer); };
  }, [draft?.id, working]);
  useEffect(() => { if (error && fromLink && !busy && !draft) linkInput.current?.focus(); }, [error, fromLink, busy, draft]);
  useEffect(() => {
    if (!restoreFolderFocus || (locked && !draft)) return;
    if (!draft) folderChooser.current?.focus();
    setRestoreFolderFocus(false);
  }, [restoreFolderFocus, locked, draft]);
  async function run(work: () => Promise<void>, isLink = false) {
    if (pending.current) return; pending.current = true; setBusy(true); setError(''); setFromLink(isLink);
    try { await work(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function start(value: PaperImport) {
    receive(value);
    if (value.copied && value.main && !value.error && value.phase === 'choose') receive(await api<PaperImport>(`/imports/${value.id}/build`, { main: value.main, engine: value.engine, name: value.name }));
  }
  async function uploadFiles(list: ImportFile[], archive: boolean) {
    const files = list.filter(item => !ignoredImportPath(item.path));
    if (!files.length) throw new Error(t('No files found in this folder.'));
    if (archive && (files.length !== 1 || !/\.zip$/i.test(files[0].file.name))) throw new Error(t('Drop one folder or ZIP file.'));
    const name = archive ? files[0].file.name.replace(/\.zip$/i, '') : files[0].path.split('/')[0];
    const body = new FormData();
    for (const item of files) body.append('files', item.file, encodeURIComponent(item.path));
    await start(await api<PaperImport>(`/imports/upload?name=${encodeURIComponent(name.slice(0, 120))}&archive=${archive}`, body));
  }
  const upload = (list: File[], archive: boolean) => run(() => uploadFiles(list.map(file => ({ file, path: file.webkitRelativePath || file.name })), archive));
  // A Markdown file opens at once: it has nothing to compile first, and its
  // folder is left as it is.
  const openFolder = async (path: string) => {
    if (!/\.(?:md|markdown)$/i.test(path.trim())) return start(await api<PaperImport>('/imports', { path }));
    const opened = await api<{ project: Project } | { candidates: string[] }>('/projects/open', { path: path.trim() });
    if ('project' in opened) await onDone(opened.project);
  };
  const importLink = (url: string) => run(async () => {
    if (source === 'overleaf' && !overleafOrigin(url)) throw new Error(t('Paste the link of an Overleaf project.'));
    const sync = syncs(url);
    setSignIn(null);
    try { await start(await api<PaperImport>('/imports', { url: url.trim(), ...(sync ? { sync: true } : {}) })); }
    catch (failure) { const server = (failure as { signIn?: string }).signIn; if (server) { setSignIn(server); return; } throw failure; }
  }, true);
  // The desktop app opens the folder chosen in its system picker at once.
  async function chooseFolder() {
    if (pending.current || !onChooseFolder) return;
    await run(onChooseFolder);
    setRestoreFolderFocus(true);
  }
  function drop(transfer: DataTransfer) {
    // Capture entries while the drop event still owns access to the data store.
    const files = Array.from(transfer.files), entries = Array.from(transfer.items).filter(item => item.kind === 'file').map(item => item.webkitGetAsEntry?.());
    const links = (transfer.getData('text/uri-list') || transfer.getData('text/plain')).trim().split(/\r?\n/).filter(line => line && !line.startsWith('#'));
    if (!files.length && links.length === 1 && /^https?:\/\//i.test(links[0])) { setLink(links[0]); void importLink(links[0]); return; }
    void run(async () => {
      if (files.length !== 1 || entries.length > 1) throw new Error(t('Drop one folder or ZIP file.'));
      const entry = entries[0];
      if (entry?.isDirectory) await uploadFiles(await droppedFolder(entry as FileSystemDirectoryEntry), false);
      else await uploadFiles(files.map(file => ({ file, path: file.name })), true);
    });
  }
  const build = (repair = false) => run(async () => receive(await api<PaperImport>(`/imports/${draft!.id}/${repair ? 'repair' : 'build'}`, { name: form.name, main: form.main, engine: form.engine, agent })));
  const finish = () => run(async () => { const project = await api<Project>(`/imports/${draft!.id}/finish`, {}); forgetDraft(); await onDone(project); });
  const failure = draft?.error || '';
  const preparationFailure = /ENOBUFS|ERR_CHILD_PROCESS_STDIO_MAXBUFFER|Git snapshot export/i.test(failure);
  const hint = preparationFailure ? t('Papilot could not prepare the files for compilation. This is an application error, not a LaTeX error.')
    : /not found|ENOENT|not installed/i.test(failure) && /latexmk|pdflatex|xelatex|lualatex/i.test(failure) ? t('Install TeX Live or MacTeX with latexmk on the computer running Papilot, then retry.')
    : /fontspec|Unicode character|xeCJK/i.test(failure) ? t('This document may need XeLaTeX. Change the engine below and retry.')
    : /not found|missing|cannot find/i.test(failure) ? t('A package, font or source file may be missing. Check the details below, restore the missing file or ask for help.')
    : t('Check the main file and engine, or ask the assistant to fix compilation. You can also edit the saved files and retry.');
  const canFinish = Boolean(draft?.versioned && !working);
  const dirty = Boolean(draft && (form.main !== draft.main || form.engine !== draft.engine || form.name !== draft.name));
  const submitPrimary = !working && (!canFinish || dirty);
  const folderAt = draft ? Math.max(0, draft.path.replace(/[\\/]+$/, '').replaceAll('\\', '/').lastIndexOf('/')) : 0;
  const step2 = draft?.versioned ? 'done' : working ? 'active' : draft?.phase === 'failed' ? 'failed' : '';
  const step3 = draft?.phase === 'ready' ? 'done' : draft?.versioned && working ? 'active' : draft?.versioned && draft?.phase === 'failed' ? 'failed' : '';
  function close() { if (!busy) onClose(); }
  return <div className="import-dialog">
      {!draft ? <>
        <section className="import-copy" aria-labelledby={linkId + '-copy'}>
          <h3 id={linkId + '-copy'}>{source === 'overleaf' ? t('Overleaf') : t('Import a copy')}</h3>
          {source !== 'overleaf' && <p>{t('Save a separate copy in Papilot. Your original files stay unchanged.')}</p>}
          <form className="import-path import-link" aria-labelledby={linkId + '-label'} onSubmit={event => { event.preventDefault(); void importLink(link); }}>
            <label id={linkId + '-label'} htmlFor={linkId}>{source === 'overleaf' ? t('Paste the link of an Overleaf project.') : t('Document or repository link')}</label>
            <div className="import-path-row">
              <input ref={linkInput} id={linkId} name="url" type="url" inputMode="url" enterKeyHint="go" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={link} required disabled={locked} maxLength={8000} aria-describedby={linkId + '-hint' + (fromLink && error ? ' ' + linkId + '-error' : '')} aria-invalid={fromLink && !!error || undefined} onChange={event => { setLink(event.target.value); if (fromLink) setError(''); }} placeholder={source === 'overleaf' ? 'https://www.overleaf.com/project/…' : t('Paste a link…')}/>
              <button type="submit" className="button primary compact" aria-label={t('Import link')} disabled={locked}><Icon name="arrowRight" size={15}/>{t('Import')}</button>
            </div>
            <div className="import-link-hint" id={linkId + '-hint'}>{source !== 'overleaf' && <span className="import-source"><BrandIcon name="arxiv" size={16}/><span>arXiv</span></span>}<span className="import-source"><BrandIcon name="overleaf" size={16}/><span>Overleaf</span></span>{source !== 'overleaf' && <span className="import-source"><BrandIcon name="github" size={16}/><span>GitHub</span></span>}</div>
            {(overleafLink || source === 'overleaf') && <label className="import-sync"><input type="checkbox" role="switch" className="switch" checked={overleafLink ? syncs(link) : Boolean(keepSynced)} disabled={locked} onChange={event => setKeepSynced(event.target.checked)}/><span>{t('Keep in sync with Overleaf')}</span></label>}
          </form>
          {signIn && syncs(link) && <OverleafSignIn api={api} origin={signIn} onSignedIn={() => { setSignIn(null); void importLink(link); }}/>}
          {source !== 'overleaf' && <div className={'import-drop' + (dragging ? ' dragging' : '')} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }} onDrop={event => { event.preventDefault(); setDragging(false); if (!locked) drop(event.dataTransfer); }}>
            <span className="import-drop-hint"><Icon name="folder" size={15}/>{t('Drop a source ZIP or folder')}</span>
            <div className="import-options">
              <button type="button" className="button secondary compact" aria-label={t('Import ZIP')} disabled={locked} onClick={() => zip.current?.click()}><Icon name="archive" size={15}/>{t('Import ZIP')}</button>
              <button type="button" className="button secondary compact" disabled={locked} onClick={() => folder.current?.click()}><Icon name="folder" size={15}/>{t('Import folder')}</button>
            </div>
          </div>}
          <input hidden {...{ webkitdirectory: '' }} ref={folder} type="file" multiple aria-label={t('Choose folder')} onChange={event => { void upload(Array.from(event.target.files || []), false); event.target.value = ''; }}/>
          <input hidden ref={zip} type="file" accept=".zip,application/zip" aria-label={t('Import ZIP')} onChange={event => { void upload(Array.from(event.target.files || []), true); event.target.value = ''; }}/>
        </section>
        {source !== 'overleaf' && <section className="import-original" aria-labelledby={linkId + '-original'}>
          <h3 id={linkId + '-original'}>{t('Open existing folder')}</h3>
          <p id={linkId + '-original-hint'}>{t('Work in the original folder, or open one Markdown file. Changes are saved directly to your files.')}</p>
          {onChooseFolder ? <button type="button" ref={folderChooser} data-choose-folder className="button secondary compact" aria-describedby={linkId + '-original-hint'} disabled={locked} onClick={() => void chooseFolder()}><Icon name="folder" size={15}/>{t('Choose folder…')}</button>
            : <form className="import-path" aria-labelledby={linkId + '-original'} onSubmit={event => { event.preventDefault(); void run(() => openFolder(form.path)); }}>
              <FolderField id={linkId + '-path'} api={api} label={t('Folder path')} value={form.path} onChange={path => setForm(current => ({ ...current, path }))} title={t('Open existing folder')} action={t('Open this folder')}
                placeholder={t('/Users/you/documents/my-doc')} describedBy={linkId + '-original-hint'} disabled={locked} onError={setError} onPicked={path => { setForm(current => ({ ...current, path })); void run(() => openFolder(path)); }}>
                <button type="submit" className={'button compact ' + (form.path.trim() ? 'primary' : 'secondary')} disabled={locked}>{t('Open')}</button>
              </FolderField>
            </form>}
        </section>}
        {busy && <p className="import-reading" role="status"><span className="spinner"/>{fromLink ? t('Downloading document source…') : t('Reading document files…')}</p>}
        {error && <p id={linkId + '-error'} className="inline-error" role="alert">{error}</p>}
      </> : <>
        <ol className="import-steps" aria-label={t('Import progress')}>
          <li className="done"><span className="import-step-badge"><Icon name="check" size={11}/></span><span>{t('Files received')}</span></li>
          <li className={step2}><span className="import-step-badge">{step2 === 'done' ? <Icon name="check" size={11}/> : step2 === 'active' ? <span className="spinner"/> : step2 === 'failed' ? '!' : '2'}</span><span>{t('Version history')}</span></li>
          <li className={step3}><span className="import-step-badge">{step3 === 'done' ? <Icon name="check" size={11}/> : step3 === 'active' ? <span className="spinner"/> : step3 === 'failed' ? '!' : '3'}</span><span>{t('PDF compilation')}</span></li>
        </ol>
        <div className="import-location" title={draft.path}>
          <Icon name="folder" size={16}/>
          <div className="import-location-body">
            <span className="import-location-label">{t('Saved folder')}</span>
            <code className="import-location-path"><span className="paper-location-parent">{draft.path.slice(0, folderAt)}</span><span className="paper-location-name">{draft.path.slice(folderAt)}</span></code>
          </div>
          {!working && <button type="button" className="button ghost compact" disabled={busy} onClick={() => { forgetDraft(); setDraft(null); setError(''); }}>{t('Choose different files')}</button>}
        </div>
        <form onSubmit={event => { event.preventDefault(); void build(); }}>
          <label>{t('Document name')}<input required maxLength={120} value={form.name} disabled={locked} onChange={event => setForm(current => ({ ...current, name: event.target.value }))}/></label>
          <div className="import-settings"><label>{t('Main file')}{draft.candidates.length > 1
            // The app's list matches the theme and shows long nested paths as name and folder.
            // A detected main file stays editable, since other files are not listed then.
            ? <ChipSelect className="field-select" label={t('Main file')} value={form.main} disabled={locked} onChange={main => setForm(current => ({ ...current, main }))} display={form.main.split('/').at(-1) || t('Select')}
              options={draft.candidates.map(file => ({ value: file, label: file.split('/').at(-1)!, detail: file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : undefined }))}/>
            : <input aria-label={t('Main file')} value={form.main} disabled={locked} onChange={event => setForm(current => ({ ...current, main: event.target.value }))} placeholder="main.tex" spellCheck={false}/>}</label>
          {/* Typst and Markdown documents have no TeX engine. */}
          {!/\.(?:typ|md|markdown)$/i.test(form.main) && <label>{t('LaTeX engine')}<ChipSelect className="field-select" label={t('LaTeX engine')} value={form.engine} disabled={locked} onChange={engine => setForm(current => ({ ...current, engine }))} options={[{ value: 'pdflatex', label: 'pdfLaTeX' }, { value: 'xelatex', label: 'XeLaTeX' }, { value: 'lualatex', label: 'LuaLaTeX' }]}/></label>}</div>
          {!draft.candidates.length && <p className="import-notice warn" role="alert"><Icon name="alert" size={15}/><span>{t('Could not detect a main file. Enter its path relative to the document folder.')}</span></p>}
          {draft.candidates.length > 1 && draft.phase === 'choose' && <p className="import-notice"><Icon name="info" size={15}/><span>{t('Several documents were found. Check the selected main document before continuing.')}</span></p>}
          {working && <BuildStatus draft={draft}/>}
          {draft.phase === 'ready' && <p className="import-success" role="status"><Icon name="check" size={16}/><span>{t('Your document compiled successfully. It is ready for editing.')}</span></p>}
          {(failure || draft.phase === 'failed') && <div className={'import-problem' + (preparationFailure ? ' danger-card' : '')} role="alert">
            <div className="import-problem-head"><Icon name="alert" size={16}/><strong>{preparationFailure ? t('Could not prepare the document') : t('The document needs a little help')}</strong></div>
            <p>{hint}</p>
            {draft.phase === 'failed' && !preparationFailure && <div className="import-problem-actions">
              <button type="button" className="button secondary compact" disabled={locked || !canRepair || !form.main} onClick={() => void build(true)}><Icon name="spark" size={14}/>{t('Help fix compilation')}</button>
              {!canRepair && <span>{t('Connect an assistant in Settings to help repair this document.')}</span>}
            </div>}
            <details><summary><Icon name="chevronRight" size={13}/>{t('Compilation details')}</summary><pre>{failure}</pre></details>
          </div>}
          {draft.summary && <div className="import-summary"><div className="import-summary-head"><Icon name="spark" size={15}/><strong>{t('Repair summary')}</strong></div><p>{draft.summary}</p><p className="import-summary-note">{t('Repairs are saved as uncommitted changes. Review them in the document’s file changes.')}</p></div>}
          {error && <p className="inline-error" role="alert">{error}</p>}
          <div className="button-row import-footer">
            <button type="button" className="button ghost compact import-later" disabled={busy} onClick={close}>{t('Continue later')}</button>
            <button className={'button compact ' + (submitPrimary ? 'primary' : 'secondary')} disabled={locked || !form.main || !form.name.trim()} type="submit"><Icon name={draft.phase === 'choose' ? 'compile' : 'refresh'} size={15}/>{draft.phase === 'choose' ? t('Prepare and compile') : t('Retry compilation')}</button>
            {canFinish && <button type="button" className={'button compact ' + (dirty ? 'secondary' : 'primary')} disabled={busy || dirty} onClick={() => void finish()}><Icon name="paper" size={15}/>{draft.phase === 'ready' ? t('Open document') : t('Add and fix later')}</button>}
          </div>
        </form>
      </>}
  </div>;
}
