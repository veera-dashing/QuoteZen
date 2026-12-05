'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Feedback #41 / #58 — never lose screen edits.
 *
 * The quote wizard provides ONE guard. The screen form that is open (LED or LCD, add or edit) reports
 * whether it has unsaved changes and registers its save function. Every way of leaving that form goes
 * through `guard(action)`: a wizard step change, Back / Next, switching to another screen, adding a new
 * screen, a link in the page header, and (via the browser's own prompt) closing or reloading the tab.
 * With unsaved changes, a dialog offers **Save and continue**, **Leave without saving** or **Stay**.
 */
export interface UnsavedGuardApi {
  /** True while the open screen form has unsaved changes. */
  dirty: boolean;
  /** The open form reports its unsaved state (and clears it on unmount). */
  setDirty: (dirty: boolean) => void;
  /** The open form registers how to save itself; resolves true when the save succeeded. */
  registerSave: (save: (() => Promise<boolean>) | null) => void;
  /** Run `action` now, or — with unsaved changes — after the user saves or discards. */
  guard: (action: () => void) => void;
  /** Save the open form now (the floating Save bar). Resolves true on success. */
  saveNow: () => Promise<boolean>;
}

const UnsavedGuardContext = createContext<UnsavedGuardApi | null>(null);

/** The guard, or a pass-through one when a component renders outside the wizard. */
export const useUnsavedGuard = (): UnsavedGuardApi =>
  useContext(UnsavedGuardContext) ?? {
    dirty: false,
    setDirty: () => undefined,
    registerSave: () => undefined,
    guard: (action) => action(),
    saveNow: async () => true,
  };

export function UnsavedGuardProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [dirty, setDirtyState] = useState(false);
  const saveRef = useRef<(() => Promise<boolean>) | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setDirty = useCallback((d: boolean) => setDirtyState(d), []);
  const registerSave = useCallback((save: (() => Promise<boolean>) | null) => {
    saveRef.current = save;
  }, []);

  const guard = useCallback(
    (action: () => void) => {
      if (!dirty) {
        action();
        return;
      }
      setError(null);
      // Stored as a thunk: setState(fn) would CALL fn, so wrap it once more.
      setPending(() => action);
    },
    [dirty],
  );

  const saveNow = useCallback(async () => {
    if (!saveRef.current) return true;
    setBusy(true);
    setError(null);
    try {
      const ok = await saveRef.current();
      if (ok) setDirtyState(false);
      else setError('The screen could not be saved — check the highlighted fields.');
      return ok;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed');
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  // Closing / reloading the tab: the browser shows its own "Leave site?" prompt.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // In-app links (page header "Quotes" / "Reference data", etc.) — Next.js navigates without a page
  // unload, so intercept the click and route it through the same dialog.
  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      setError(null);
      setPending(() => () => router.push(url.pathname + url.search + url.hash));
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty, router]);

  const api = useMemo<UnsavedGuardApi>(
    () => ({ dirty, setDirty, registerSave, guard, saveNow }),
    [dirty, setDirty, registerSave, guard, saveNow],
  );

  const stay = () => setPending(null);
  const leave = () => {
    const action = pending;
    setPending(null);
    setDirtyState(false);
    action?.();
  };
  const saveAndContinue = async () => {
    const action = pending;
    if (await saveNow()) {
      setPending(null);
      action?.();
    }
  };

  return (
    <UnsavedGuardContext.Provider value={api}>
      {children}
      {pending && (
        <div
          onClick={stay}
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-guard-title"
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
          }}
        >
          <div className="card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460, width: '100%', margin: 0 }}>
            <h3 id="unsaved-guard-title" style={{ marginTop: 0 }}>You have unsaved changes</h3>
            <p className="muted" style={{ marginTop: 0 }}>
              The screen you are working on has changes that are not saved yet. Save them before you continue?
            </p>
            {error && <div className="error" style={{ marginBottom: 8 }}>{error}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap', marginTop: 16 }}>
              <button className="ghost" onClick={stay} disabled={busy} autoFocus>Stay</button>
              <button className="danger" onClick={leave} disabled={busy}>Leave without saving</button>
              <button className="primary" onClick={saveAndContinue} disabled={busy}>
                {busy ? 'Saving…' : 'Save and continue'}
              </button>
            </div>
          </div>
        </div>
      )}
    </UnsavedGuardContext.Provider>
  );
}

/**
 * Used by a screen form: given a snapshot of its current values (any JSON-able value), report whether
 * the user has changed anything. The baseline is taken at the user's FIRST interaction with the form
 * (pointer or key), not on mount — catalogues and defaults (media player, warranty, freight) load
 * asynchronously after mount and must not count as user edits. Call `reset()` after a successful save.
 */
export function useFormDirty(snapshot: unknown): {
  dirty: boolean;
  markInteraction: () => void;
  reset: () => void;
} {
  const current = JSON.stringify(snapshot);
  const [baseline, setBaseline] = useState<string | null>(null);
  const currentRef = useRef(current);
  currentRef.current = current;
  const markInteraction = useCallback(() => {
    setBaseline((b) => (b === null ? currentRef.current : b));
  }, []);
  const reset = useCallback(() => setBaseline(null), []);
  return { dirty: baseline !== null && baseline !== current, markInteraction, reset };
}
