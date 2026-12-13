import { useSyncExternalStore } from 'react';
import { browserStorage, storageKey } from './storage.ts';
import { EFFECTS_STORAGE } from '../../engine/src/web/effect-preferences.ts';

export { EFFECTS_EVENT } from '../../engine/src/web/effect-preferences.ts';
// Whether rounds find and show what each edit changes elsewhere, such as the
// uses of a macro. The server keeps it, since it publishes rounds when an
// agent finishes; the review shows them expanded when they are tracked. Like
// quick notes, it loads when the app starts, when Settings or a review opens
// and when the window regains focus; the value last seen here serves
// meanwhile, and other tabs follow a change through storage.
type Api = <T>(route: string, body?: unknown) => Promise<T>;
// Each save, forced refresh, or storage update starts a new version; older responses are stale.
let request: Api | null = null, version = 0, saving = 0, pendingRefresh = false;
let loading: Promise<void> | null = null;
let tracked = browserStorage.getItem(EFFECTS_STORAGE) === 'on';
const listeners = new Set<() => void>();
function apply(value: boolean, keep = true) {
  if (keep) browserStorage.setItem(EFFECTS_STORAGE, value ? 'on' : 'off');
  if (tracked === value) return;
  tracked = value;
  listeners.forEach(listener => listener());
}
function fetchIndirectChanges(force: boolean): Promise<void> {
  if (!request) return Promise.resolve();
  if (saving > 0) {
    if (force) pendingRefresh = true;
    return Promise.resolve();
  }
  if (loading && !force) return loading;
  const asked = force ? ++version : version;
  const req = request<{ indirectChanges: boolean }>('/indirect-changes')
    .then(value => { if (asked === version && saving === 0 && typeof value.indirectChanges === 'boolean') apply(value.indirectChanges); }, () => {})
    .finally(() => { if (loading === req) loading = null; });
  loading = req;
  return req;
}
export function loadIndirectChanges(): void {
  void fetchIndirectChanges(false);
}
export function refreshIndirectChanges(): Promise<void> {
  return fetchIndirectChanges(true);
}
export function connectIndirectChanges(api: Api) { request = api; loadIndirectChanges(); }
export function handleIndirectChangesStorageEvent(key: string | null) {
  if (key !== null && key !== storageKey(EFFECTS_STORAGE)) return;
  version++;
  apply(browserStorage.getItem(EFFECTS_STORAGE) === 'on', false);
}
if (typeof window !== 'undefined') {
  window.addEventListener('focus', loadIndirectChanges);
  window.addEventListener('storage', event => handleIndirectChangesStorageEvent(event.key));
}
// The switch moves at once. A save that fails, or whose answer is lost,
// goes back and then takes the server's value.
export async function saveIndirectChanges(value: boolean) {
  const before = tracked;
  const saveVersion = ++version;
  apply(value);
  if (!request) return;
  saving++;
  try {
    const response = await request<{ indirectChanges: boolean }>('/indirect-changes', { indirectChanges: value });
    if (saveVersion === version && typeof response.indirectChanges === 'boolean') {
      apply(response.indirectChanges);
    } else {
      pendingRefresh = true;
    }
  } catch {
    pendingRefresh = true;
    if (saveVersion === version) apply(before);
  } finally {
    version++;
    saving--;
    if (saving === 0 && pendingRefresh) {
      pendingRefresh = false;
      void fetchIndirectChanges(true);
    }
  }
}
export function useIndirectChanges() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => tracked);
}
