import { useRef, useState } from "react";

function sameValue(a: unknown, b: unknown) {
  return Object.is(a, b) || (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b));
}

export function useExplicitSave<T extends object>(
  saved: T | null | undefined,
  persist: (patch: Partial<T>) => Promise<unknown>,
  scope: string | undefined | null,
) {
  const [draft, setDraft] = useState<{ scope: typeof scope; patch: Partial<T> }>({ scope, patch: {} });
  const [saving, setSaving] = useState(false);
  const inProgress = useRef(false);
  const pending: Partial<T> = draft.scope === scope ? draft.patch : {};

  const edit = (patch: Partial<T>) => {
    setDraft(current => {
      const next: Partial<T> = { ...(current.scope === scope ? current.patch : {}) };
      for (const key of Object.keys(patch) as Array<keyof T>) {
        if (!inProgress.current && sameValue(saved?.[key], patch[key])) delete next[key];
        else next[key] = patch[key];
      }
      return { scope, patch: next };
    });
  };

  const save = async () => {
    if (inProgress.current || !Object.keys(pending).length) return false;
    inProgress.current = true;
    setSaving(true);
    try {
      const result = await persist(pending);
      if (result === null || result === false) return false;
      setDraft(current => {
        if (current.scope !== scope) return current;
        const next: Partial<T> = { ...current.patch };
        for (const key of Object.keys(pending) as Array<keyof T>) {
          if (sameValue(next[key], pending[key])) delete next[key];
        }
        return { scope, patch: next };
      });
      return true;
    } finally {
      inProgress.current = false;
      setSaving(false);
    }
  };

  return { value: saved ? { ...saved, ...pending } : saved, dirty: Object.keys(pending).length > 0, edit, save, saving };
}
