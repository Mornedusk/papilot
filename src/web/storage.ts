import { isPlayground } from './playground-mode.ts';

const ACTIVE_REMOTE_STORAGE_KEY = 'papilot:active-remote';
const REMOTE_SCOPED_KEYS = new Set(['papilot:project', 'papilot:task', 'papilot:new-task', 'papilot:page']);
const isRemoteScopedKey = (key: string) => REMOTE_SCOPED_KEYS.has(key) || key.startsWith('papilot:draft:');

let activeRemoteScope: string | null = (() => {
  if (isPlayground) return null;
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(ACTIVE_REMOTE_STORAGE_KEY)?.trim() : '';
    return saved || null;
  } catch {
    return null;
  }
})();

export function getActiveRemoteScope(): string | null {
  return activeRemoteScope;
}

export function setActiveRemoteScope(environmentId: string | null): void {
  const next = !isPlayground && environmentId?.trim() ? environmentId.trim() : null;
  activeRemoteScope = next;
  try {
    if (typeof localStorage !== 'undefined') {
      if (next) localStorage.setItem(ACTIVE_REMOTE_STORAGE_KEY, next);
      else localStorage.removeItem(ACTIVE_REMOTE_STORAGE_KEY);
    }
  } catch { /* Ignore blocked localStorage. */ }
}

export const storageKey = (key: string) => {
  if (isPlayground) return 'playground:' + key;
  if (activeRemoteScope && isRemoteScopedKey(key)) return `remote:${activeRemoteScope}:${key}`;
  return key;
};
// A blocked or full browser store must not prevent the workspace from opening.
// Keep this tab usable even when durable drafts/preferences are unavailable.
const fallback = new Map<string, string | null>();
const writeListeners = new Set<(key: string) => void>();
let suppressNotifications = 0;

function notifyWrite(key: string) {
  if (suppressNotifications > 0) return;
  for (const listener of writeListeners) listener(key);
}

export function onBrowserStorageWrite(listener: (key: string) => void): () => void {
  writeListeners.add(listener);
  return () => { writeListeners.delete(listener); };
}

export function withoutBrowserStorageNotify<T>(fn: () => T): T {
  suppressNotifications += 1;
  try { return fn(); } finally { suppressNotifications -= 1; }
}

export const browserStorage = {
  keys(): string[] {
    const keys = new Set<string>();
    const remotePrefix = activeRemoteScope ? `remote:${activeRemoteScope}:` : '';
    const collect = (rawKey: string) => {
      if (isPlayground) {
        if (rawKey.startsWith('playground:')) keys.add(rawKey.slice(11));
      } else if (!rawKey.startsWith('playground:')) {
        if (remotePrefix && rawKey.startsWith(remotePrefix)) {
          keys.add(rawKey.slice(remotePrefix.length));
        } else if (!rawKey.startsWith('remote:') && !(activeRemoteScope && isRemoteScopedKey(rawKey))) {
          keys.add(rawKey);
        }
      }
    };
    for (const [rawKey, value] of fallback.entries()) {
      if (value !== null) collect(rawKey);
    }
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const rawKey = localStorage.key(i)!;
        if (fallback.get(rawKey) === null) continue;
        collect(rawKey);
      }
    } catch { /* Only tab-local drafts are available. */ }
    return [...keys];
  },
  getItem(key: string): string | null {
    const scoped = storageKey(key);
    if (fallback.has(scoped)) return fallback.get(scoped)!;
    try { return localStorage.getItem(scoped); } catch { return null; }
  },
  setItem(key: string, value: string) {
    const previous = this.getItem(key);
    const scoped = storageKey(key);
    fallback.set(scoped, value);
    try { localStorage.setItem(scoped, value); fallback.delete(scoped); } catch { /* Tab-local fallback. */ }
    if (previous !== value) notifyWrite(key);
  },
  removeItem(key: string) {
    const previous = this.getItem(key);
    const scoped = storageKey(key);
    fallback.set(scoped, null);
    try { localStorage.removeItem(scoped); fallback.delete(scoped); } catch { /* Mask a stale durable value. */ }
    if (previous !== null) notifyWrite(key);
  },
};
