import { FloatingSave } from "@/components/ui/floating-save";
import React, { useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { useProposalTheme } from '@/hooks/useProposalTheme';
import { useProposalLogo } from '@/hooks/useProposalLogo';
import {
  PROPOSAL_THEMES,
  THEME_IDS,
  getThemeById,
  normalizeThemeHex,
  toCustomThemeValue,
} from '@/utils/proposalColorThemes';
import { cn } from '@/lib/utils';
import { ImagePlus, Palette, X } from 'lucide-react';

export interface BrandingSettingsCardProps {
  canEdit: boolean;
  className?: string;
}

const SECONDARY_PALETTE = [
  '#1D4ED8',
  '#EA580C',
  '#DC2626',
  '#0D9488',
  '#7C3AED',
  '#CA8A04',
  '#334155',
  '#16A34A',
];

export function BrandingSettingsCard({ canEdit, className }: BrandingSettingsCardProps) {
  const { toast } = useToast();
  const { themeId: savedThemeId, secondaryColorHex: savedSecondary, updateTheme, updateSecondaryColor } = useProposalTheme();
  const { logoUrl, uploadLogo, removeLogo, loading: logoLoading } = useProposalLogo();
  const logoInputRef = useRef<HTMLInputElement>(null);
  const [customThemeHex, setCustomThemeHex] = useState(() => getThemeById(savedThemeId).swatch.toUpperCase());
  const [customSecondaryHex, setCustomSecondaryHex] = useState(() => savedSecondary?.toUpperCase() || '');
  const [themeDraft, setThemeDraft] = useState<Parameters<typeof updateTheme>[0]>();
  const [secondaryDraft, setSecondaryDraft] = useState<string | null | undefined>();
  const [fileDraft, setFileDraft] = useState<File | null | undefined>();
  const [preview, setPreview] = useState<string>();
  const [saving, setSaving] = useState(false);
  const themeId = themeDraft ?? savedThemeId;
  const secondaryColorHex = secondaryDraft === undefined ? savedSecondary : secondaryDraft;

  useEffect(() => {
    if (!fileDraft) { setPreview(undefined); return; }
    const url = URL.createObjectURL(fileDraft);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [fileDraft]);
  const displayedLogo = fileDraft === undefined ? logoUrl : preview;
  const primaryInputChanged = customThemeHex.trim().toUpperCase() !== getThemeById(themeId).swatch.toUpperCase();
  const secondaryInputChanged = customSecondaryHex.trim().toUpperCase() !== (secondaryColorHex || '').toUpperCase();
  const dirty = canEdit && (themeDraft !== undefined || secondaryDraft !== undefined || fileDraft !== undefined
    || primaryInputChanged || secondaryInputChanged);
  const saveChanges = async () => {
    const primary = primaryInputChanged ? toCustomThemeValue(customThemeHex) : themeDraft;
    const secondary = secondaryInputChanged ? (customSecondaryHex ? normalizeThemeHex(customSecondaryHex) : null) : secondaryDraft;
    if ((primaryInputChanged && !primary) || (secondaryInputChanged && customSecondaryHex && !secondary)) {
      toast({ title: 'Cor inválida', description: 'Use um código HEX válido, como #1D4ED8.', variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      if (primary) { await updateTheme(primary); setThemeDraft(undefined); }
      if (secondary !== undefined) { await updateSecondaryColor(secondary); setSecondaryDraft(undefined); }
      if (fileDraft !== undefined) {
        const ok = await (fileDraft ? uploadLogo(fileDraft) : removeLogo());
        if (ok !== false) setFileDraft(undefined);
      }
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const themeHex = getThemeById(themeId).swatch;
    setCustomThemeHex(String(themeHex || '').toUpperCase());
  }, [themeId]);

  useEffect(() => {
    setCustomSecondaryHex(secondaryColorHex ? secondaryColorHex.toUpperCase() : '');
  }, [secondaryColorHex]);

  const handleResetSecondaryColor = () => {
    if (!canEdit) return;
    setSecondaryDraft(savedSecondary ? null : undefined);
    setCustomSecondaryHex('');
  };

  const handleLogoClick = () => {
    if (!canEdit || logoLoading) return;
    logoInputRef.current?.click();
  };

  return (
    <Card className={cn('border-border/70 shadow-sm', className)}>
      <CardHeader className="pb-4">
        <CardTitle className="text-base">Identidade visual</CardTitle>
        <CardDescription>Defina logo, cor primaria e cor secundária para as próximas propostas.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <input
          ref={logoInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          className="hidden"
          disabled={!canEdit || logoLoading}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file && canEdit) setFileDraft(file);
            event.target.value = '';
          }}
        />

        <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:gap-6">
          <div className="flex flex-col gap-2 min-w-[140px]">
            <span className="text-xs font-medium text-muted-foreground">Logo</span>
            {displayedLogo ? (
              <div className="relative w-10 h-10">
                <button
                  type="button"
                  title="Alterar logo"
                  onClick={handleLogoClick}
                  disabled={!canEdit || logoLoading}
                  className="w-10 h-10 rounded-lg border border-border overflow-hidden bg-card hover:ring-2 hover:ring-primary/40 transition-all disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <img src={displayedLogo} alt="Logo da empresa" className="w-full h-full object-contain p-0.5" />
                </button>
                <button
                  type="button"
                  title="Remover logo"
                  onClick={() => {
                    if (!canEdit) return;
                    setFileDraft(null);
                  }}
                  disabled={!canEdit || logoLoading}
                  className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-destructive/10 text-destructive hover:bg-destructive/20 flex items-center justify-center disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                title="Enviar logo da empresa"
                onClick={handleLogoClick}
                disabled={!canEdit || logoLoading}
                className="w-10 h-10 rounded-lg border-2 border-dashed border-border flex items-center justify-center hover:border-primary/50 hover:bg-card/70 transition-all disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {logoLoading ? (
                  <div className="w-4 h-4 border-2 border-primary/40 border-t-primary rounded-full animate-spin" />
                ) : (
                  <ImagePlus className="w-4 h-4 text-muted-foreground" />
                )}
              </button>
            )}
          </div>

          <div className="flex flex-col gap-2 flex-1">
            <div className="flex items-center gap-2">
              <Palette className="w-4 h-4 text-muted-foreground" />
              <span className="text-xs font-medium text-muted-foreground">Cor primaria</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex gap-1.5 px-2 py-1 rounded-full border border-border/50 bg-muted/30">
                {THEME_IDS.map((id) => {
                  const theme = PROPOSAL_THEMES[id];
                  return (
                    <button
                      key={id}
                      type="button"
                      title={theme.label}
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        setCustomThemeHex(String(theme.swatch || '').toUpperCase());
                        setThemeDraft(id === savedThemeId ? undefined : id);
                      }}
                      className={cn(
                        'w-6 h-6 rounded-full border border-black/10 transition-all shadow-sm disabled:opacity-60 disabled:cursor-not-allowed',
                        canEdit ? 'hover:scale-110' : '',
                        themeId === id ? 'ring-2 ring-primary ring-offset-1 scale-110' : '',
                      )}
                      style={{ backgroundColor: theme.swatch }}
                    />
                  );
                })}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  value={customThemeHex}
                  onChange={(event) => setCustomThemeHex(event.target.value)}
                  placeholder="#1D4ED8"
                  className="h-8 w-28 text-xs uppercase"
                  disabled={!canEdit}
                />

              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2 flex-1">
            <span className="text-xs font-medium text-muted-foreground">Cor secundária</span>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex gap-1.5 px-2 py-1 rounded-full border border-border/50 bg-muted/30">
                {SECONDARY_PALETTE.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    title={`Cor secundária ${hex}`}
                    disabled={!canEdit}
                    onClick={() => {
                      if (!canEdit) return;
                      setCustomSecondaryHex(hex);
                      setSecondaryDraft(hex === savedSecondary ? undefined : hex);
                    }}
                    className={cn(
                      'w-5 h-5 rounded-full border border-black/10 transition-all shadow-sm disabled:opacity-60 disabled:cursor-not-allowed',
                      canEdit ? 'hover:scale-110' : '',
                      (secondaryColorHex || '').toUpperCase() === hex ? 'ring-2 ring-primary ring-offset-1 scale-110' : '',
                    )}
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  value={customSecondaryHex}
                  onChange={(event) => setCustomSecondaryHex(event.target.value)}
                  placeholder="#1D4ED8"
                  className="h-8 w-28 text-xs uppercase"
                  disabled={!canEdit}
                />

                <Button type="button" variant="ghost" size="sm" className="h-8 px-2" onClick={handleResetSecondaryColor} disabled={!canEdit}>
                  Auto
                </Button>
              </div>
            </div>
          </div>
        </div>

        {!canEdit ? (
          <p className="text-xs text-muted-foreground">Somente owner/admin podem alterar a identidade visual.</p>
        ) : null}
      </CardContent>
      <FloatingSave dirty={dirty} saving={saving || logoLoading} onSave={saveChanges} />
    </Card>
  );
}
