import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FolderListing } from '../shared.ts';
import { chooseDirectory, nativeFolders } from './desktop-chrome.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './folder-browser.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type FolderTarget = { path: string; navigate: boolean };

// The desktop app and a browser on the computer running Papilot use the system
// folder picker. `pick` resolves null when cancelled, or undefined on another
// device, such as a phone connected through Tailscale, where the page browses instead.
export function useFolderPicker(api: Api) {
  const [waiting, setWaiting] = useState(false), request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function pick(title: string, start: string): Promise<string | null | undefined> {
    if (nativeFolders) return chooseDirectory();
    const controller = new AbortController(); request.current = controller; setWaiting(true);
    try {
      const value = await api<{ path: string | null } | { unavailable: true }>('/folders/choose', { title, path: start }, controller.signal);
      return 'unavailable' in value ? undefined : value.path;
    } catch (failure) { if (controller.signal.aborted) return null; throw failure; }
    finally { if (request.current === controller) { request.current = null; setWaiting(false); } }
  }
  return { waiting, pick, cancel: () => request.current?.abort() };
}

// A folder path that can be typed, or chosen with Browse… Choosing a folder calls
// `onPicked`; typing only changes the value, so the form decides when to use it.
export function FolderField({ id, name = 'path', api, label, value, onChange, title, action, onPicked, onError, disabled, placeholder, describedBy, children }: {
  id: string; name?: string; api: Api; label: string; value: string; onChange: (path: string) => void; title: string; action: string;
  onPicked: (path: string) => void; onError: (message: string) => void; disabled: boolean; placeholder?: string; describedBy?: string; children?: ReactNode;
}) {
  const picker = useFolderPicker(api), [target, setTarget] = useState<FolderTarget | null>(null);
  async function browse() {
    if (picker.waiting) return;
    if (target) { setTarget(null); return; }
    let path: string | null | undefined = null;
    try { path = await picker.pick(title, value); }
    catch (failure) { onError(failure instanceof Error ? failure.message : String(failure)); return; }
    if (path === undefined) setTarget({ path: value, navigate: true });
    else if (path) onPicked(path);
  }
  return <>
    <label htmlFor={id}>{label}</label>
    <div className="folder-field-row">
      <div className="folder-field" onKeyDown={event => {
        if (target && event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault(); event.stopPropagation(); setTarget(null);
        }
      }}>
        <input id={id} name={name} value={value} required disabled={disabled} maxLength={4000} placeholder={placeholder} aria-describedby={describedBy} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onChange={event => {
            const path = event.target.value;
            picker.cancel(); onChange(path);
            if (target) setTarget({ path, navigate: false });
          }}/>
        <button type="button" className="folder-field-browse" disabled={disabled} aria-label={t('Browse…')} title={t('Browse…')} aria-busy={picker.waiting || undefined} aria-expanded={Boolean(target)} aria-controls={id + '-browser'} onClick={() => void browse()}><Icon name="folder" size={16}/></button>
      </div>
      {children}
    </div>
    {target && <FolderBrowser id={id + '-browser'} api={api} target={target} action={action} disabled={disabled} onPath={onChange}
      onNavigate={path => setTarget({ path, navigate: true })}
      onChoose={path => { setTarget(null); document.getElementById(id)?.focus(); onPicked(path); }}
      onCancel={() => { setTarget(null); document.getElementById(id)?.focus(); }}/>}
  </>;
}

// Browsing updates the field. Typing updates the listing, including a nearest
// folder for partial paths, while the input keeps the typed text and focus.
function FolderBrowser({ id, api, target, action, disabled, onPath, onNavigate, onChoose, onCancel }: {
  id: string; api: Api; target: FolderTarget; action: string; disabled: boolean; onPath: (path: string) => void; onNavigate: (path: string) => void;
  onChoose: (path: string) => void; onCancel: () => void;
}) {
  const [listing, setListing] = useState<FolderListing | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const current = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ api, onPath }); callbacks.current = { api, onPath };
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    setLoading(true); setError('');
    const timer = setTimeout(async () => {
      try {
        const value = await callbacks.current.api<FolderListing>('/folders', { path: target.path }, signal);
        if (signal.aborted) return;
        setListing(value);
        if (target.navigate) {
          callbacks.current.onPath(value.path);
          requestAnimationFrame(() => { if (!signal.aborted) current.current?.focus(); });
        }
      } catch (failure) {
        if (!signal.aborted) {
          setListing(null);
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      }
      finally { if (!signal.aborted) setLoading(false); }
    }, target.navigate ? 0 : 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [target]);
  const name = listing ? listing.path.split(/[\\/]/).filter(Boolean).at(-1) || listing.path : '';
  return <div id={id} className="folder-browser" role="group" aria-labelledby={id + '-where'} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); } }}>
    {!error && <div className="folder-browser-head">
      <button type="button" className="icon-button" aria-label={t('Parent folder')} title={t('Parent folder')} disabled={disabled || !listing?.parent || loading} onClick={() => onNavigate(listing!.parent!)}><Icon name="arrowUp" size={16}/></button>
      <div ref={current} className="folder-browser-current" tabIndex={-1}>{listing ? <><strong>{name}</strong><span>{listing.path}</span></> : loading ? <span>{t('Loading folders…')}</span> : null}</div>
    </div>}
    <div className="folder-browser-body">
      {error ? <p className="inline-error" role="alert">{error}</p>
        : !listing ? null
        : listing.folders.length ? <ul role="list" className="folder-browser-list" aria-label={listing.path} aria-busy={loading || undefined}>
          {listing.folders.map(folder => <li key={folder.path}><button type="button" disabled={disabled || loading} onClick={() => onNavigate(folder.path)}><Icon name="folder" size={15}/><span>{folder.name}</span><Icon name="chevronRight" size={14}/></button></li>)}
        </ul>
        : <p className="folder-browser-note">{t('No folders inside.')}</p>}
    </div>
    <div className="folder-browser-actions">
      <span id={id + '-where'}>{t('Folders on the computer running Papilot')}</span>
      <div className="folder-browser-buttons">
        <button type="button" className="button ghost compact" onClick={onCancel}>{t('Cancel')}</button>
        <button type="button" className="button primary compact" disabled={disabled || !listing || loading || Boolean(error)} onClick={() => listing && onChoose(listing.path)}>{action}</button>
      </div>
    </div>
  </div>;
}
