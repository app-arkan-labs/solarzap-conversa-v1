import { createPortal } from "react-dom";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

type FloatingSaveProps = {
  dirty: boolean;
  saving?: boolean;
  disabled?: boolean;
  onSave: () => void | Promise<unknown>;
  onDiscard?: () => void;
};

type SaveEntry = { id: symbol; props: React.RefObject<FloatingSaveProps> };
const pending = new Map<symbol, SaveEntry>();
const listeners = new Set<() => void>();
let snapshot = { entries: [] as SaveEntry[], saving: false, disabled: false };
let savingAll = false;

function publish() {
  const entries = Array.from(pending.values());
  snapshot = {
    entries,
    saving: savingAll || entries.some(({ props }) => !!props.current?.saving),
    disabled: entries.some(({ props }) => !!props.current?.disabled),
  };
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot() {
  return snapshot;
}

async function saveAll() {
  if (snapshot.saving || snapshot.disabled) return;
  const entries = snapshot.entries;
  savingAll = true;
  publish();
  try {
    for (const { id, props } of entries) {
      if (!pending.has(id)) continue;
      try {
        await props.current?.onSave();
      } catch {
        toast.error("Não foi possível salvar. Tente novamente.");
      }
    }
  } finally {
    savingAll = false;
    publish();
  }
}

export function SaveControl({ saving = false, disabled = false, onSave, label = "Salvar" }:
  Pick<FloatingSaveProps, "saving" | "disabled" | "onSave"> & { label?: string }) {
  return (
    <Button type="button" data-testid="save-control" aria-busy={saving} disabled={saving || disabled} className="shadow-lg"
      onClick={() => { void onSave(); }}>
      {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
      {saving ? "Salvando…" : label}
    </Button>
  );
}

export function FloatingSave({ dirty, saving = false, disabled = false, onSave, onDiscard }: FloatingSaveProps) {
  const id = useRef(Symbol()).current;
  const props = useRef({ dirty, saving, disabled, onSave, onDiscard });
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useLayoutEffect(() => {
    props.current = { dirty, saving, disabled, onSave, onDiscard };
  });

  useLayoutEffect(() => {
    if (dirty) {
      pending.set(id, { id, props });
      publish();
    }
    return () => { if (pending.delete(id)) publish(); };
  }, [dirty, id]);

  useLayoutEffect(() => {
    if (dirty) publish();
  }, [dirty, saving, disabled, !!onDiscard]);

  if (!dirty || current.entries[0]?.id !== id || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] right-4 z-50 flex items-center gap-2 md:bottom-6 md:right-6">
      {onDiscard && current.entries.length === 1 &&
        <Button type="button" variant="outline" disabled={current.saving} onClick={onDiscard}>Descartar</Button>}
      <SaveControl saving={current.saving} disabled={current.disabled} onSave={saveAll} />
    </div>,
    document.body,
  );
}
