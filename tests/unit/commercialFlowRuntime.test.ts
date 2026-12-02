import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommercialFlow } from '../../supabase/functions/ai-pipeline-agent/commercialFlow';
import { commercialConfig } from '../../supabase/functions/_shared/commercialFlowConfig';

const model = { answer: {} as Record<string, unknown> };

const now = new Date('2026-12-02T15:00:00.000Z');
const town = { city: 'Maringá', uf: 'PR' };
const facts = { name: 'Ana', bill: 350, address: 'Rua das Flores 45', ...town };
const slot = { time: '2026-12-03T14:00:00.000Z', label: 'na quinta-feira, às 11h' };

function fixture({
  stage = 'education_reply', mode = 'attendant', text = 'Sim, faz sentido.',
  job, jobPosition, selected, negative, automaticCall = false, automaticVisit = false,
}: {
  stage?: string;
  mode?: 'attendant' | 'presales';
  text?: string;
  job?: string;
  jobPosition?: number;
  selected?: typeof slot;
  negative?: boolean;
  automaticCall?: boolean;
  automaticVisit?: boolean;
} = {}) {
  const anchor = job ? 4 : 5;
  const tables: Record<string, unknown> = {
    scheduled_agent_jobs: { id: 'timer', payload: { kind: job, position: jobPosition, revision: 1, anchor: 4, instance_name: 'test' } },
    company_profile: { company_name: 'Empresa', headquarters_address: 'Rua Sede 10', headquarters_city: town.city, headquarters_state: town.uf },
    organizations: { owner_id: 'owner' },
    organization_members: [{ user_id: 'owner' }],
    appointments: [],
    ai_stage_config: { is_active: true },
  };
  const db = {
    rpc: vi.fn(async () => ({ data: [] })),
    from(table: string) {
      let fields = '';
      const result = () => ({
        data: table === 'interacoes'
          ? fields.includes('mensagem') ? [{ id: anchor, mensagem: text }] : { id: anchor, remote_jid: '5511999990000@s.whatsapp.net' }
          : tables[table],
        error: null,
      });
      const query = {
        select(columns: string) { fields = columns; return query; },
        eq() { return query; }, gt() { return query; }, gte() { return query; }, lt() { return query; },
        order() { return query; }, limit() { return query; }, in() { return query; },
        maybeSingle: async () => result(),
        then(resolve: (value: ReturnType<typeof result>) => void) { resolve(result()); },
      };
      return query;
    },
  };
  const state = {
    mode, instance: 'test', revision: 1, anchor: 4, stage, facts, negative,
    ...(selected && { selected, seller: 'owner', schedule: 'visit', slots: [selected] }),
  };
  const ctx = {
    db, now, dryRun: true, lead: { org_id: 'org', id: 1, user_id: 'owner', follow_up_enabled: true },
    settings: { timezone: 'America/Sao_Paulo', auto_schedule_call_enabled: automaticCall, auto_schedule_visit_enabled: automaticVisit,
      commercial_flow_config: { presales: { ...commercialConfig(), visitRadiusKm: 75 } } },
    instance: { commercial_agent_mode: mode }, instanceName: 'test', jobId: job ? 'timer' : undefined,
    interactionId: anchor, contactAt: (from: Date) => from,
    complete: async () => JSON.stringify(model.answer),
  };
  return () => runCommercialFlow(ctx, state as Parameters<typeof runCommercialFlow>[1]);
}

describe('commercial flow decisions with fixed effects', () => {
  beforeEach(() => {
    vi.stubGlobal('Deno', { env: { get: (key: string) => ['OPENAI_API_KEY', 'GOOGLE_GEOCODING_API_KEY'].includes(key) ? 'synthetic' : undefined } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      status: 'OK',
      results: [{
        geometry: { location_type: 'ROOFTOP', location: { lat: -23, lng: -52 } },
        address_components: [
          { types: ['locality'], long_name: town.city, short_name: town.city },
          { types: ['administrative_area_level_1'], long_name: 'Paraná', short_name: town.uf },
        ],
      }],
    })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('transfers on silence in both modes even with automatic appointments enabled', async () => {
    for (const mode of ['attendant', 'presales'] as const) {
      const result = await fixture({ mode, job: 'education_timeout', automaticCall: true, automaticVisit: true })();
      expect(result.preview?.state.stage).toBe('closed');
      expect(result.preview?.effect).toMatchObject({ seller: 'owner', task: 'Ligar para o lead' });
      expect(result.preview?.effect).not.toHaveProperty('appointmentType');
    }
  });

  it('clarifies once after a negative and stops without sending on explicit refusal', async () => {
    model.answer = { intent: 'no' };
    expect((await fixture({ text: 'Não' })()).preview?.state).toMatchObject({ stage: 'education_reply', negative: true });
    expect((await fixture({ text: 'Não', negative: true })()).preview?.state.reason).toBe('educacao_sem_avanco');
    const stopped = await fixture({ text: 'Não quero mais receber mensagens' })();
    expect(stopped.preview?.state).toMatchObject({ stage: 'closed', reason: 'recusa_explicita' });
    expect(stopped.preview?.job).toBeUndefined();
    expect(stopped.preview?.effect).toBeUndefined();
  });

  it('treats an explicit acceptance as positive when the classifier returns continue', async () => {
    model.answer = { intent: 'continue' };
    const accepted = await fixture({ text: 'Sim, faz sentido. Quero conversar com vocês.' })();
    expect(accepted.preview?.effect?.task).toBe('Ligar para o lead');
    const conditional = await fixture({ text: 'Sim, mas não quero marcar agora.' })();
    expect(conditional.preview?.effect).toBeUndefined();
  });

  it('uses distance before timing and carries the context of future leads', async () => {
    model.answer = { intent: 'yes' };
    expect((await fixture({ mode: 'presales', automaticVisit: true })()).preview?.state.stage).toBe('timing');
    model.answer = { intent: 'future' };
    const future = await fixture({ mode: 'presales', stage: 'timing', text: 'Só penso em instalar no próximo ano.' })();
    expect(future.preview?.effect?.notes).toContain('próximo ano');
    expect(future.preview?.effect).not.toHaveProperty('appointmentType');
  });

  it('offers visits and only books after confirmation from all decision makers', async () => {
    model.answer = { intent: 'soon' };
    const manual = await fixture({ mode: 'presales', stage: 'timing' })();
    expect(manual.preview?.state.stage).toBe('visit_interest');
    model.answer = { intent: 'slot', slot: 1, slotEvidence: 'A primeira opção' };
    const authority = await fixture({ mode: 'presales', stage: 'slot', text: 'A primeira opção', selected: slot, automaticVisit: true })();
    expect(authority.preview?.state.stage).toBe('authority');
    expect(authority.preview?.effect).toBeUndefined();
    model.answer = { intent: 'all_available' };
    const confirmed = await fixture({ mode: 'presales', stage: 'authority', selected: slot, automaticVisit: true })();
    expect(confirmed.preview?.effect).toMatchObject({ appointmentType: 'visita', taskDue: '2026-12-03T11:00:00.000Z' });
    model.answer = { intent: 'all_available', address: 'Rua da Praça 115' };
    const changedAddress = await fixture({ mode: 'presales', stage: 'authority', text: 'Todos podem, mas o endereço é Rua da Praça 115', selected: slot, automaticVisit: true })();
    expect(changedAddress.preview?.state.stage).toBe('timing');
    expect(changedAddress.preview?.state.selected).toBeUndefined();
    expect(changedAddress.preview?.effect).toBeUndefined();
  });

  it('waits after the last qualification follow-up instead of creating a task', async () => {
    const result = await fixture({ stage: 'qualification', job: 'qualification_followup', jobPosition: 1 })();
    expect(result.preview?.state.stage).toBe('qualification');
    expect(result.preview?.effect).toBeUndefined();
    expect(result.preview?.job?.next).toBeUndefined();
  });
});
