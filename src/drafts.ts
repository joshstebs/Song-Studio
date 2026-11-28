import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl, type Draft } from './types';

const storageKey = 'song-studio-pending-drafts';
function loadPending(): Record<string, Draft> {
  try { return JSON.parse(sessionStorage.getItem(storageKey) || '{}'); }
  catch { return {}; }
}

export function useDrafts(report: (message: string) => void) {
  const [drafts, setDrafts] = useState(loadPending);
  const pending = useRef(drafts);
  const timers = useRef(new Map<string, number>());
  const writes = useRef(new Map<string, Promise<void>>());

  const flush = useCallback(async (id: string) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    const previous = writes.current.get(id);
    if (previous) return previous;
    if (!pending.current[id]) return;
    const write = async () => {
      while (pending.current[id]) {
        const draft = pending.current[id];
        const result = await fetch(apiUrl(`/api/projects/${id}/draft`), {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft), keepalive: true,
        });
        if (!result.ok) throw new Error('Could not save the project draft.');
        if (pending.current[id] === draft) {
          const { [id]: saved, ...rest } = pending.current;
          pending.current = rest;
          sessionStorage.setItem(storageKey, JSON.stringify(rest));
        }
      }
    };
    const operation = write();
    writes.current.set(id, operation);
    try { await operation; } finally { writes.current.delete(id); }
  }, []);

  function change(id: string, draft: Draft) {
    pending.current = { ...pending.current, [id]: draft };
    setDrafts(current => ({ ...current, [id]: draft }));
    sessionStorage.setItem(storageKey, JSON.stringify(pending.current));
    window.clearTimeout(timers.current.get(id));
    timers.current.set(id, window.setTimeout(() => {
      void flush(id).catch(error => report(error.message));
    }, 350));
  }

  useEffect(() => {
    function flushPending() {
      for (const id of Object.keys(pending.current)) void flush(id).catch(() => {});
    }
    flushPending();
    window.addEventListener('pagehide', flushPending);
    return () => window.removeEventListener('pagehide', flushPending);
  }, [flush]);

  return { drafts, change, flush };
}
