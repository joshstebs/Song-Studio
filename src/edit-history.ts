import { useEffect, useRef, useState } from 'react';

export function useEditHistory<T>(initial: T, onChange?: (value: T, previous: T) => void) {
  const [value, setValue] = useState(initial);
  const past = useRef<T[]>([]);
  const future = useRef<T[]>([]);
  const current = useRef(value);
  const gesture = useRef(false);
  const recorded = useRef(false);

  function apply(next: T) {
    const previous = current.current;
    current.current = next;
    setValue(next);
    onChange?.(next, previous);
  }
  function change(next: T) {
    if (JSON.stringify(next) === JSON.stringify(current.current)) return;
    if (!gesture.current || !recorded.current) {
      past.current = [...past.current.slice(-79), current.current];
      recorded.current = true;
    }
    future.current = [];
    apply(next);
  }
  function undo() {
    if (!past.current.length) return;
    future.current.push(current.current);
    apply(past.current.pop()!);
  }
  function redo() {
    if (!future.current.length) return;
    past.current.push(current.current);
    apply(future.current.pop()!);
  }
  function reset(next: T) {
    past.current = [];
    future.current = [];
    apply(next);
  }
  useEffect(() => {
    const end = () => { gesture.current = false; };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
    };
  }, []);
  return { value, change, undo, redo, reset, canUndo: !!past.current.length, canRedo: !!future.current.length,
    beginGesture() { gesture.current = true; recorded.current = false; } };
}

export function useEditShortcuts(active: boolean, undo: () => void, redo: () => void) {
  useEffect(() => {
    if (!active) return;
    function keys(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('textarea,input:not([type=range]),select,[contenteditable],dialog')) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      if (key === 'y' || event.shiftKey) redo();
      else undo();
    }
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [active, undo, redo]);
}
