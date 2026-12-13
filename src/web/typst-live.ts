import { useEffect, useRef, useState } from 'react';
import { getActiveEnvironmentId } from './api.ts';
import { isPlayground } from './playground-mode.ts';

export interface LiveDraft {
  file: string;
  text: string;
  dirty: boolean;
  /** True while a saved Typst build is catching up, so the live PDF stays on screen with no revert flicker. */
  building?: boolean;
}

const DEBOUNCE_MS = 80;

/** Live-compiles unsaved Typst source edits into an in-memory PDF blob URL
 *  while the author types, keeping the last valid PDF on screen through
 *  mid-keystroke syntax errors and handing smoothly back to the saved build
 *  once saved or closed. */
export function useTypstLivePreview({ projectId, document, buildKey, draft, token }: {
  projectId: string;
  document?: string;
  buildKey?: string;
  draft: LiveDraft | null;
  token: string;
}): string | null {
  const active = Boolean(!isPlayground && projectId && document && /\.typ$/i.test(document));
  const [preview, setPreview] = useState<{ url: string; projectId: string; document: string } | null>(null);
  const currentUrl = useRef<string | null>(null);
  const lastCompiled = useRef<string>('');
  const revokeTimers = useRef(new Set<ReturnType<typeof setTimeout>>());

  const swapUrl = (next: { url: string; projectId: string; document: string } | null) => {
    const prev = currentUrl.current;
    currentUrl.current = next?.url ?? null;
    setPreview(next);
    if (prev && prev !== next?.url) {
      const timer = setTimeout(() => {
        revokeTimers.current.delete(timer);
        URL.revokeObjectURL(prev);
      }, 5000);
      revokeTimers.current.add(timer);
    }
  };

  useEffect(() => () => {
    for (const timer of revokeTimers.current) clearTimeout(timer);
    revokeTimers.current.clear();
    if (currentUrl.current) { URL.revokeObjectURL(currentUrl.current); currentUrl.current = null; }
  }, []);

  // Reset when leaving the Typst document, closing the editor, undoing back
  // to saved text, or once a saved build finishes catching up.
  useEffect(() => {
    if (!active || !draft) {
      lastCompiled.current = '';
      if (currentUrl.current) swapUrl(null);
      return;
    }
    if (!draft.dirty && !draft.building) {
      lastCompiled.current = '';
      if (currentUrl.current) swapUrl(null);
    }
  }, [active, projectId, document, buildKey, Boolean(draft), Boolean(draft?.dirty), Boolean(draft?.building)]);

  useEffect(() => {
    if (!active || !draft || !draft.dirty) return;
    const signature = `${projectId}:${document}:${buildKey ?? ''}:${draft.file}:${draft.text}`;
    if (signature === lastCompiled.current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const envId = getActiveEnvironmentId();
          const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/manuscript/typst-preview`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Papilot-Token': token,
              ...(envId ? { 'X-Papilot-Env': envId } : {}),
            },
            body: JSON.stringify({ file: draft.file, text: draft.text, document }),
            signal: controller.signal,
            cache: 'no-store',
          });
          if (controller.signal.aborted || !response.ok) return;
          const type = response.headers.get('content-type') || '';
          if (!type.includes('application/pdf')) return;
          const blob = await response.blob();
          if (controller.signal.aborted || !blob.size) return;
          lastCompiled.current = signature;
          swapUrl({ url: URL.createObjectURL(blob), projectId, document: document! });
        } catch {
          // Aborted or transient network failure: keep the previous valid PDF on screen.
        }
      })();
    }, DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, projectId, document, buildKey, draft?.file, draft?.text, draft?.dirty, token]);

  return preview && preview.projectId === projectId && preview.document === document ? preview.url : null;
}
