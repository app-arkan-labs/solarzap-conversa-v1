import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createElement, Fragment } from 'react';
import { FloatingSave } from '@/components/ui/floating-save';
import { useExplicitSave } from '@/hooks/useExplicitSave';

describe('explicit save', () => {
  it('keeps form changes in a draft and preserves them when persistence fails', async () => {
    const persist = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { result } = renderHook(() => useExplicitSave({ enabled: false }, persist, 'organization'));

    act(() => result.current.edit({ enabled: true }));
    expect(result.current.value?.enabled).toBe(true);
    expect(result.current.dirty).toBe(true);
    expect(persist).not.toHaveBeenCalled();

    await act(() => result.current.save());
    expect(result.current.dirty).toBe(true);
    await act(() => result.current.save());
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith({ enabled: true });
    expect(result.current.dirty).toBe(false);
  });

  it('renders one explicit action when multiple sections have pending edits', async () => {
    const first = vi.fn().mockResolvedValue(undefined);
    const second = vi.fn().mockResolvedValue(undefined);
    const controls = (dirty: boolean) => createElement(Fragment, null,
      createElement(FloatingSave, { dirty, onSave: first }),
      createElement(FloatingSave, { dirty, onSave: second }),
    );
    const screenView = render(controls(false));
    expect(screen.queryByRole('button', { name: 'Salvar' })).toBeNull();
    screenView.rerender(controls(true));
    expect(screen.getAllByRole('button', { name: 'Salvar' })).toHaveLength(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).toHaveBeenCalledTimes(1);
  });
});
