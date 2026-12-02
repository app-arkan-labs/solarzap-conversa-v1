import { LocateFixed, Loader2 } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { UseProposalFormReturn } from '@/hooks/useProposalForm';
import { hasSolarResourceAddress, hasSolarResourceCoordinates } from '@/hooks/useSolarResource';

interface StepLocationProps {
  form: UseProposalFormReturn;
}

export function StepLocation({ form }: StepLocationProps) {
  const isUsina = form.formData.tipo_cliente === 'usina';
  const cepAutofillRef = useRef<string>('');
  const hasCoordinates = hasSolarResourceCoordinates(form.formData);
  const hasAddress = hasSolarResourceAddress(form.formData);
  const canCalculate = hasAddress || hasCoordinates;
  const cepValue = form.formData.cep;
  const autofillAddressByCep = form.autofillAddressByCep;
  const resolvePreciseLocation = form.resolvePreciseLocation;
  const hasPvgis = form.formData.irradianceSource === 'pvgis';
  const locationPrecision = form.solarResourceLocationPrecision;
  const locationLabel = {
    address: 'endereço',
    postal_code: 'CEP',
    municipality: 'município',
    coordinates: 'coordenadas',
  }[locationPrecision || 'coordinates'];

  const ufDistributorOptions = useMemo(() => {
    return form.options.getEnergyDistributorOptionsByUf(form.formData.estado || null);
  }, [form.formData.estado, form.options]);

  const selectedDistributor = useMemo(() => {
    const current = String(form.formData.concessionaria || '').trim();
    if (!current) return undefined;
    return ufDistributorOptions.includes(current) ? current : undefined;
  }, [form.formData.concessionaria, ufDistributorOptions]);

  useEffect(() => {
    const cepDigits = String(cepValue || '').replace(/\D/g, '');
    if (cepDigits.length !== 8) return;
    if (cepAutofillRef.current === cepDigits) return;
    if (form.locationLoading) return;

    // Avoid duplicate recalculation on step open when we already have strict PVGIS + coordinates.
    if (form.formData.irradianceSource === 'pvgis' && hasCoordinates) {
      cepAutofillRef.current = cepDigits;
      return;
    }

    const timer = window.setTimeout(() => {
      cepAutofillRef.current = cepDigits;
      void (async () => {
        const cepData = await autofillAddressByCep(cepDigits);
        await resolvePreciseLocation(cepData ?? { cep: cepDigits });
      })();
    }, 350);

    return () => window.clearTimeout(timer);
  }, [
    autofillAddressByCep,
    cepValue,
    form.formData.irradianceSource,
    form.locationLoading,
    hasCoordinates,
    resolvePreciseLocation,
  ]);

  return (
    <div className="space-y-4">
      <h3 className="text-base font-semibold">Onde e quanto consome?</h3>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="space-y-1.5">
          <Label>CEP</Label>
          <Input
            value={form.formData.cep || ''}
            maxLength={9}
            placeholder="00000-000"
            onChange={(e) => form.handleChange('cep', e.target.value)}
          />
        </div>
        <div className="space-y-1.5 md:col-span-2">
          <Label>Cidade</Label>
          <Input
            value={form.formData.cidade || ''}
            placeholder="Cidade"
            onChange={(e) => form.handleChange('cidade', e.target.value)}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label>Estado (UF)</Label>
          <Select value={form.formData.estado} onValueChange={(v) => form.handleChange('estado', v)}>
            <SelectTrigger>
              <SelectValue placeholder="Selecione o estado" />
            </SelectTrigger>
            <SelectContent className="max-h-64 bg-popover">
              {form.options.BRAZIL_STATES.map((state) => (
                <SelectItem key={state.uf} value={state.uf}>
                  {state.uf} - {state.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label>{isUsina ? 'Geração estimada (kWh/mês)' : 'Consumo médio mensal (kWh/mês)'}</Label>
          <Input
            type="number"
            min={0}
            step="0.01"
            value={form.formData.consumoMensal || ''}
            onChange={(e) => form.handleChange('consumoMensal', parseFloat(e.target.value) || 0)}
          />
        </div>
      </div>

      {!isUsina && (
        <div className="space-y-1.5">
          <Label>Conta média mensal (R$)</Label>
          <Input
            type="number"
            min={0}
            step="0.01"
            value={form.formData.contaLuzMensal || ''}
            onChange={(e) => form.handleChange('contaLuzMensal', parseFloat(e.target.value) || 0)}
          />
        </div>
      )}

      <div className="space-y-1.5">
        <Label>Concessionaria de energia</Label>
        <Select
          value={selectedDistributor}
          onValueChange={(value) => form.handleChange('concessionaria', value)}
          disabled={!form.formData.estado}
        >
          <SelectTrigger>
            <SelectValue placeholder={form.formData.estado ? 'Selecione a concessionaria' : 'Preencha o CEP/UF primeiro'} />
          </SelectTrigger>
          <SelectContent className="max-h-64 bg-popover">
            {ufDistributorOptions.map((option) => (
              <SelectItem key={option} value={option}>{option}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label>Endereço (rua, número, bairro)</Label>
        <Input
          value={form.formData.endereco || ''}
          placeholder="Ex: Rua das Palmeiras, 120 - Centro"
          onChange={(e) => form.handleChange('endereco', e.target.value)}
        />
      </div>

      <div className="space-y-2">
        <Button
          type="button"
          className="gap-2"
          disabled={form.locationLoading || !canCalculate}
          onClick={() => {
            void resolvePreciseLocation(hasAddress ? undefined : {
              latitude: form.formData.latitude,
              longitude: form.formData.longitude,
            });
          }}
        >
          {form.locationLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <LocateFixed className="h-4 w-4" />}
          Calcular irradiância anual
        </Button>
        {!canCalculate && (
          <p className="text-sm text-muted-foreground">
            Informe o CEP do imóvel ou preencha a cidade e o estado para calcular a irradiância.
          </p>
        )}
      </div>

      <div className="rounded-lg border bg-muted/30 p-3 text-sm">
        <p className="font-medium">
          Sistema estimado: {Number(form.formData.potenciaSistema || 0).toFixed(2)} kWp
        </p>
        <p className="text-muted-foreground">
          {form.formData.quantidadePaineis || 0} painéis | Irradiância média diária no ano: {hasPvgis ? `${Number(form.formData.irradiancia).toFixed(3)} kWh/m²/dia` : 'a calcular'}
        </p>
        <p className="text-xs text-muted-foreground">
          {hasCoordinates
            ? `Coordenadas: ${Number(form.formData.latitude).toFixed(5)}, ${Number(form.formData.longitude).toFixed(5)}`
            : 'Coordenadas: não resolvidas'}
          {hasPvgis && ` | PVGIS por ${locationLabel}`}
          {hasPvgis && form.solarResourceReferenceYear && ` | Histórico até ${form.solarResourceReferenceYear}`}
        </p>
      </div>
    </div>
  );
}
