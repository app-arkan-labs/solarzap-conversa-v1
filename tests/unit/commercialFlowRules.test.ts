import { describe, expect, it } from 'vitest';
import { commercialConfig, validateCommercialConfig } from '../../supabase/functions/_shared/commercialFlowConfig';
import { appointmentOptions, confirmationDueAt, confirmedSlot, distanceBetween, mergeFacts, missingFields } from '../../supabase/functions/ai-pipeline-agent/commercialFlowRules';

const blank = { name: null, bill: null, address: null, city: null, uf: null };

describe('commercial flow rules', () => {
  it('retains confirmed answers and asks only for the missing location fields', () => {
    const facts = mergeFacts(blank, { intent: 'continue', name: 'Ana', bill: 350, billEvidence: 'R$350', address: 'Rua das Flores 45' },
      'Me chamo Ana, pago R$350 e o imóvel fica na Rua das Flores 45', false);
    expect(missingFields(facts)).toEqual(['missingCity', 'missingState']);
    const complete = mergeFacts(facts, { intent: 'continue', city: 'Maringá', uf: 'PR' }, 'Maringá, Paraná', false);
    expect(complete).toEqual({ name: 'Ana', bill: 350, address: 'Rua das Flores 45', city: 'Maringá', uf: 'PR' });
    expect(missingFields(complete)).toEqual([]);
  });

  it('discards unsupported fields, CEP alone and consumption interpreted as a bill', () => {
    const facts = mergeFacts(blank, { intent: 'continue', name: 'José', bill: 380, billEvidence: '380 kWh', address: 'CEP 87000-000' },
      'Consumo 380 kWh, CEP 87000-000', false);
    expect(facts).toEqual(blank);
    expect(mergeFacts(blank, { intent: 'continue', bill: 254.81, billEvidence: 'fatura' }, '', true).bill).toBe(254.81);
    expect(mergeFacts(blank, { intent: 'continue', bill: 254.81, billEvidence: 'fatura' }, '', false).bill).toBeNull();
  });

  it('recovers a literal street and number when the extracted address was reformatted', () => {
    const result = { intent: 'continue', address: 'Rua das Flores, nº 45, Maringá/PR' };
    expect(mergeFacts(blank, result, 'Meu imóvel é na Rua das Flores 45, em Maringá, PR.', false).address).toBe('Rua das Flores 45');
    expect(mergeFacts(blank, result, 'Não é na Rua das Flores 45.', false).address).toBeNull();
  });

  it('separates morning and afternoon options and allows a single availability', () => {
    const zone = 'America/Sao_Paulo';
    const options = ['2026-12-03T12:00:00.000Z', '2026-12-03T12:30:00.000Z', '2026-12-03T20:00:00.000Z'];
    expect(appointmentOptions(options, zone)).toEqual([options[0], options[2]]);
    expect(appointmentOptions(options.slice(0, 2), zone)).toEqual([options[0]]);
    const slots = [options[0], options[2]].map(time => ({ time, label: time }));
    expect(confirmedSlot(slots, { intent: 'slot', slot: 1, slotEvidence: '17h' }, 'Pode ser às 17h', zone)).toBeUndefined();
    expect(confirmedSlot(slots, { intent: 'slot', slot: 2, slotEvidence: '17h' }, 'Pode ser às 17h', zone)).toBe(slots[1]);
    expect(confirmedSlot(slots, { intent: 'yes' }, 'Sim', zone)).toBeUndefined();
  });

  it('schedules confirmation on the visit morning and before early appointments', () => {
    const now = new Date('2026-12-02T15:00:00.000Z');
    expect(confirmationDueAt('2026-12-03T14:30:00.000Z', '08:00', 'America/Sao_Paulo', now)).toBe('2026-12-03T11:00:00.000Z');
    expect(confirmationDueAt('2026-12-03T11:00:00.000Z', '08:00', 'America/Sao_Paulo', now)).toBe('2026-12-03T10:30:00.000Z');
    expect(distanceBetween({ lat: 0, lon: 0 }, { lat: 0, lon: 1 })).toBeCloseTo(111.195, 2);
  });

  it('defaults to 30 minutes, keeps a separate visit limit and validates templates', () => {
    const config = commercialConfig();
    expect(config.educationWaitMinutes).toBe(30);
    expect(config.visitRadiusKm).toBeNull();
    expect(validateCommercialConfig(config)).toBeNull();
    expect(validateCommercialConfig({ ...config, texts: { ...config.texts, introduction: '{{variavel_invalida}}' } })).toBeTruthy();
    expect(validateCommercialConfig({ ...config, qualification: [] })).toBeNull();
  });
});
