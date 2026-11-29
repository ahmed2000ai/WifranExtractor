import { useEffect, useRef } from 'react';

type StackEntry = {
  id: symbol;
  onClose: () => void;
};

const activeEscapeStack: StackEntry[] = [];
let listenerAttached = false;

function handleGlobalEscapeKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (activeEscapeStack.length === 0) return;
  const top = activeEscapeStack[activeEscapeStack.length - 1];
  e.preventDefault();
  top.onClose();
}

function ensureGlobalListener(): void {
  if (listenerAttached || typeof window === 'undefined') return;
  window.addEventListener('keydown', handleGlobalEscapeKey);
  listenerAttached = true;
}

function cleanupGlobalListenerIfIdle(): void {
  if (!listenerAttached || activeEscapeStack.length > 0 || typeof window === 'undefined') return;
  window.removeEventListener('keydown', handleGlobalEscapeKey);
  listenerAttached = false;
}

/**
 * Registers an Escape-key handler for an open modal/dialog so pressing ESC
 * closes only the topmost active dialog.
 */
export function useEscapeToClose(
  isOpen: boolean,
  onClose: () => void,
  options?: { disabled?: boolean }
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const disabled = Boolean(options?.disabled);

  useEffect(() => {
    if (!isOpen || disabled) return;
    ensureGlobalListener();
    const id = Symbol('escape-dialog');
    activeEscapeStack.push({
      id,
      onClose: () => onCloseRef.current()
    });
    return () => {
      const idx = activeEscapeStack.findIndex((entry) => entry.id === id);
      if (idx >= 0) {
        activeEscapeStack.splice(idx, 1);
      }
      cleanupGlobalListenerIfIdle();
    };
  }, [isOpen, disabled]);
}
