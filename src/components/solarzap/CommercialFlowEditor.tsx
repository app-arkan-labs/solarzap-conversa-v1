import { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SaveControl } from '@/components/ui/floating-save';
import { Textarea } from '@/components/ui/textarea';
import {
  commercialConfig, commercialVariables, validateCommercialConfig,
  type CommercialConfig, type CommercialMode, type CommercialTextKey,
} from '../../../supabase/functions/_shared/commercialFlowConfig';

export const commercialModeLabels: Record<CommercialMode, string> = {
  attendant: 'Agente Atendente', presales: 'Agente de Pré-vendas',
};

const messageLabels: Record<CommercialTextKey, string> = {
  introduction: 'Apresentação do assistente e da empresa',
  missingName: 'Pedir o nome',
  missingBill: 'Pedir o valor mensal da conta',
  missingAddress: 'Pedir o endereço do imóvel',
  missingCity: 'Pedir a cidade do imóvel',
  missingState: 'Pedir o estado do imóvel',
  educationQuestion: 'Pergunta de avanço',
  educationClarification: 'Esclarecimento após a Educação',
  distanceClarification: 'Confirmar endereço para medir distância',
  timing: 'Perguntar o prazo de instalação',
  visitOffer: 'Oferecer horários de visita',
  visitInterest: 'Consultar interesse em visita manual',
  authority: 'Confirmar a presença de quem decide',
  alternative: 'Oferecer outro horário',
  callOffer: 'Oferecer horários de ligação',
  transfer: 'Encaminhar ao comercial',
  visitTransfer: 'Encaminhar para combinar a visita',
  callConfirmation: 'Confirmar a ligação',
  visitConfirmation: 'Confirmar a visita',
};

type Props = {
  mode: CommercialMode;
  initial?: CommercialConfig;
  onClose: () => void;
  onSave: (config: CommercialConfig) => Promise<boolean | void>;
};

export function CommercialFlowEditor({ mode, initial, onClose, onSave }: Props) {
  const [draft, setDraft] = useState(() => commercialConfig(initial));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const error = validateCommercialConfig(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(commercialConfig(initial));

  const field = (key: CommercialTextKey) => (
    <div className="space-y-1.5" key={key}>
      <Label htmlFor={`flow-text-${key}`}>{messageLabels[key]}</Label>
      <Textarea id={`flow-text-${key}`} value={draft.texts[key]} maxLength={2000}
        onChange={event => setDraft(current => ({ ...current, texts: { ...current.texts, [key]: event.target.value } }))} />
    </div>
  );
  const numberField = (key: 'educationWaitMinutes' | 'projectionMonths' | 'visitRadiusKm', label: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={`flow-number-${key}`}>{label}</Label>
      <Input id={`flow-number-${key}`} type="number" min={1} value={draft[key] ?? ''}
        onChange={event => setDraft(current => ({ ...current, [key]: key === 'visitRadiusKm' && !event.target.value ? null : Number(event.target.value) }))} />
    </div>
  );
  const sequence = (key: 'education' | 'qualification', label: string) => {
    const rows = draft[key];
    const reorder = (index: number, offset: number) => setDraft(current => {
      const next = [...current[key]];
      [next[index], next[index + offset]] = [next[index + offset], next[index]];
      return { ...current, [key]: next };
    });
    const edit = (index: number, patch: Partial<typeof rows[number]>) =>
      setDraft(current => ({ ...current, [key]: current[key].map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row) }));
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium">{label}</p>
        {rows.map((row, index) => (
          <div key={index} className="space-y-2 rounded-xl border border-border/60 p-3">
            <Label htmlFor={`flow-${key}-${index}`}>Mensagem {index + 1}</Label>
            <Textarea id={`flow-${key}-${index}`} value={row.text} maxLength={2000} onChange={event => edit(index, { text: event.target.value })} />
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-1.5">
                <Label htmlFor={`flow-delay-${key}-${index}`}>Espera em minutos</Label>
                <Input id={`flow-delay-${key}-${index}`} type="number" min={key === 'education' ? 0 : 1}
                  className="w-28" value={row.minutes} onChange={event => edit(index, { minutes: Number(event.target.value) })} />
              </div>
              <Button type="button" size="icon" variant="outline" aria-label={`Subir mensagem ${index + 1}`} disabled={index === 0} onClick={() => reorder(index, -1)}><ArrowUp size={16} /></Button>
              <Button type="button" size="icon" variant="outline" aria-label={`Descer mensagem ${index + 1}`} disabled={index === rows.length - 1} onClick={() => reorder(index, 1)}><ArrowDown size={16} /></Button>
              <Button type="button" size="icon" variant="outline" aria-label={`Remover mensagem ${index + 1}`} disabled={key === 'education' && rows.length === 1}
                onClick={() => setDraft(current => ({ ...current, [key]: current[key].filter((_, rowIndex) => rowIndex !== index) }))}><Trash2 size={16} /></Button>
            </div>
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" className="gap-2" disabled={rows.length >= 20}
          onClick={() => setDraft(current => ({ ...current, [key]: [...current[key], { text: '', minutes: key === 'education' ? 0 : 60 }] }))}>
          <Plus size={16} /> Adicionar mensagem
        </Button>
      </div>
    );
  };
  const save = async () => {
    if (error || !dirty) return;
    setSaving(true);
    setSaveError(false);
    try {
      if (await onSave(draft) === false) setSaveError(true);
      else onClose();
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="flex max-h-[90dvh] max-w-3xl flex-col gap-3">
        <DialogHeader>
          <DialogTitle>{commercialModeLabels[mode]}</DialogTitle>
          <DialogDescription>As configurações se aplicam às instâncias deste modo na sua organização.</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto px-1 pb-1">
          <details className="rounded-xl border border-border/60 p-3 text-sm">
            <summary className="cursor-pointer font-medium">Variáveis disponíveis nas mensagens</summary>
            <p className="mt-2 break-words text-muted-foreground">{commercialVariables.map(key => `{{${key}}}`).join(' · ')}</p>
          </details>
          <Card>
            <CardHeader><CardTitle className="text-sm">Apresentação e qualificação</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {(['introduction', 'missingName', 'missingBill', 'missingAddress', 'missingCity', 'missingState'] as const).map(field)}
              {sequence('qualification', 'Follow-ups da qualificação')}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-sm">Educação</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {sequence('education', 'Sequência de Educação')}
              {field('educationQuestion')}
              {field('educationClarification')}
              {numberField('projectionMonths', 'Período da projeção em meses')}
              {numberField('educationWaitMinutes', 'Espera para encaminhar sem resposta em minutos')}
            </CardContent>
          </Card>
          {mode === 'presales' && (
            <Card>
              <CardHeader><CardTitle className="text-sm">Distância, prazo e visita</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {numberField('visitRadiusKm', 'Distância máxima para visitas em linha reta (km)')}
                <p className="text-sm text-muted-foreground">Com o limite em branco, o Pré-vendas encaminha para ligação após a Educação.</p>
                {(['distanceClarification', 'timing', 'visitOffer', 'visitInterest', 'authority', 'visitTransfer', 'visitConfirmation'] as const).map(field)}
                <div className="space-y-1.5">
                  <Label htmlFor="flow-confirmation-time">Horário da tarefa de confirmação no dia da visita</Label>
                  <Input id="flow-confirmation-time" type="time" value={draft.confirmationTime}
                    onChange={event => setDraft(current => ({ ...current, confirmationTime: event.target.value }))} />
                </div>
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader><CardTitle className="text-sm">Ligação e encaminhamento</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">O agente usa os responsáveis e horários da Política e da Janela de Agendamento da IA.</p>
              {(['callOffer', 'alternative', 'transfer', 'callConfirmation'] as const).map(field)}
            </CardContent>
          </Card>
        </div>
        {(error || saveError) && <p role="alert" className="text-sm text-destructive">{error || 'A configuração não foi salva. Tente novamente.'}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>Fechar</Button>
          <SaveControl saving={saving} disabled={!dirty || !!error} onSave={save} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
