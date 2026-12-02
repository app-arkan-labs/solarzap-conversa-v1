import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  generateAvailableSlotsForType,
  isSlotWithinWindow,
  normalizeAppointmentTypeForWindow,
  overlapsBusyRange,
  resolveMinimumLeadSlotStart,
} from '../_shared/appointmentScheduling.ts';
import { clampBroadcastIntervalSeconds } from '../_shared/broadcastDispatch.ts';
import { resolveRequestCors } from '../_shared/cors.ts';
import {
  buildTrackingSnapshot,
  resolveOrgPrimaryUserId,
  syncInternalCrmTrackingBridge,
  syncTrackingBridgeFromDeal,
} from '../_shared/internalCrmTrackingBridge.ts';
import { validateServiceInvocationAuth } from '../_shared/invocationAuth.ts';
import { getStripeClient, resolveAppUrl } from '../_shared/stripe.ts';
import {
  extractAutomationTemplateTokens,
  mergeAutomationTemplatePayload,
  normalizeAutomationTemplateValue as normalizeTemplateValue,
  normalizeAutomationPersonFirstName,
  normalizeAutomationPersonFullName,
  renderAutomationTemplate,
} from './templatePayload.ts';

type SystemRole = 'super_admin' | 'ops' | 'support' | 'billing' | 'read_only';
type CrmRole = 'none' | 'owner' | 'sales' | 'cs' | 'finance' | 'ops' | 'read_only';

type AdminIdentity = {
  user_id: string;
  system_role: SystemRole;
  crm_role: CrmRole;
  email?: string | null;
};

type ActionPermission = {
  minCrmRole: Exclude<CrmRole, 'none'>;
  requireMfa: boolean;
  financeOnly?: boolean;
};

const SYSTEM_ROLE_LEVEL: Record<SystemRole, number> = {
  super_admin: 50,
  ops: 40,
  support: 30,
  billing: 20,
  read_only: 10,
};

const CRM_ROLE_LEVEL: Record<CrmRole, number> = {
  none: 0,
  read_only: 10,
  finance: 20,
  cs: 30,
  sales: 40,
  ops: 45,
  owner: 50,
};

const ACTION_PERMISSIONS: Record<string, ActionPermission> = {
  crm_whoami: { minCrmRole: 'read_only', requireMfa: true },
  list_crm_members: { minCrmRole: 'read_only', requireMfa: true },
  list_products: { minCrmRole: 'read_only', requireMfa: true },
  list_pipeline_stages: { minCrmRole: 'read_only', requireMfa: true },
  list_dashboard_kpis: { minCrmRole: 'read_only', requireMfa: true },
  list_clients: { minCrmRole: 'read_only', requireMfa: true },
  get_client_detail: { minCrmRole: 'read_only', requireMfa: true },
  upsert_client: { minCrmRole: 'sales', requireMfa: true },
  delete_client: { minCrmRole: 'sales', requireMfa: true },
  list_client_notes: { minCrmRole: 'read_only', requireMfa: true },
  add_client_note: { minCrmRole: 'sales', requireMfa: true },
  delete_client_note: { minCrmRole: 'sales', requireMfa: true },
  list_deals: { minCrmRole: 'read_only', requireMfa: true },
  upsert_deal: { minCrmRole: 'sales', requireMfa: true },
  move_deal_stage: { minCrmRole: 'sales', requireMfa: true },
  record_call_outcome: { minCrmRole: 'sales', requireMfa: true },
  delete_deal: { minCrmRole: 'sales', requireMfa: true },
  save_deal_notes: { minCrmRole: 'sales', requireMfa: true },
  create_deal_checkout_link: { minCrmRole: 'sales', requireMfa: true },
  list_tasks: { minCrmRole: 'read_only', requireMfa: true },
  upsert_task: { minCrmRole: 'sales', requireMfa: true },
  list_automation_rules: { minCrmRole: 'read_only', requireMfa: true },
  upsert_automation_rule: { minCrmRole: 'ops', requireMfa: true },
  list_automation_runs: { minCrmRole: 'read_only', requireMfa: true },
  test_automation_rule: { minCrmRole: 'ops', requireMfa: true },
  preview_automation_rule: { minCrmRole: 'ops', requireMfa: true },
  get_automation_settings: { minCrmRole: 'read_only', requireMfa: true },
  upsert_automation_settings: { minCrmRole: 'ops', requireMfa: true },
  update_deal_commercial_state: { minCrmRole: 'sales', requireMfa: true },
  intake_landing_lead: { minCrmRole: 'sales', requireMfa: true },
  list_instances: { minCrmRole: 'read_only', requireMfa: true },
  upsert_instance: { minCrmRole: 'ops', requireMfa: true },
  connect_instance: { minCrmRole: 'ops', requireMfa: true },
  get_instance_status: { minCrmRole: 'read_only', requireMfa: true },
  disconnect_instance: { minCrmRole: 'ops', requireMfa: true },
  delete_instance: { minCrmRole: 'ops', requireMfa: true },
  list_conversations: { minCrmRole: 'read_only', requireMfa: true },
  get_conversation_detail: { minCrmRole: 'read_only', requireMfa: true },
  append_message: { minCrmRole: 'cs', requireMfa: true },
  retry_message_media: { minCrmRole: 'read_only', requireMfa: true },
  mark_conversation_read: { minCrmRole: 'read_only', requireMfa: true },
  update_conversation_status: { minCrmRole: 'cs', requireMfa: true },
  list_campaigns: { minCrmRole: 'read_only', requireMfa: true },
  upsert_campaign: { minCrmRole: 'sales', requireMfa: true },
  update_campaign_status: { minCrmRole: 'sales', requireMfa: true },
  run_campaign_batch: { minCrmRole: 'sales', requireMfa: true },
  delete_campaign: { minCrmRole: 'sales', requireMfa: true },
  list_campaign_recipients: { minCrmRole: 'read_only', requireMfa: true },
  check_automation_health: { minCrmRole: 'read_only', requireMfa: true },
  list_ai_settings: { minCrmRole: 'read_only', requireMfa: true },
  upsert_ai_settings: { minCrmRole: 'ops', requireMfa: true },
  enqueue_agent_job: { minCrmRole: 'sales', requireMfa: true },
  run_agent_jobs: { minCrmRole: 'ops', requireMfa: true },
  list_ai_action_logs: { minCrmRole: 'read_only', requireMfa: true },
  list_appointments: { minCrmRole: 'read_only', requireMfa: true },
  upsert_appointment: { minCrmRole: 'sales', requireMfa: true },
  delete_appointment: { minCrmRole: 'sales', requireMfa: true },
  get_google_calendar_status: { minCrmRole: 'read_only', requireMfa: true },
  get_google_calendar_oauth_url: { minCrmRole: 'ops', requireMfa: true },
  disconnect_google_calendar: { minCrmRole: 'ops', requireMfa: true },
  sync_appointment_google_calendar: { minCrmRole: 'sales', requireMfa: true },
  import_google_calendar_events: { minCrmRole: 'sales', requireMfa: true },
  list_finance_summary: { minCrmRole: 'finance', requireMfa: true, financeOnly: true },
  list_orders: { minCrmRole: 'finance', requireMfa: true, financeOnly: true },
  list_customer_snapshot: { minCrmRole: 'finance', requireMfa: true, financeOnly: true },
  refresh_customer_snapshot: { minCrmRole: 'ops', requireMfa: true },
  get_linked_public_org_summary: { minCrmRole: 'read_only', requireMfa: true },
  provision_customer: { minCrmRole: 'ops', requireMfa: true },
};

const INTERNAL_ONLY_ACTIONS = new Set([
  'webhook_inbound',
  'process_agent_jobs',
  'process_automation_runs',
  'replay_failed_automation_runs',
  'preview_automation_rule',
  'lp_public_intake',
  'lp_public_list_slots',
  'lp_public_book_slot',
]);

function json(status: number, body: Record<string, unknown>, headers: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isMissingInternalNotificationWhatsappInstanceIdColumnError(error: unknown): boolean {
  const code = asString((error as Record<string, unknown>)?.code) || '';
  const message = asString((error as Record<string, unknown>)?.message) || '';
  if (code === 'PGRST204' || code === '42703') return true;
  return /column/i.test(message) && /internal_notification_whatsapp_instance_id/i.test(message);
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'sim'].includes(normalized)) return true;
    if (['false', '0', 'no', 'n', 'nao'].includes(normalized)) return false;
  }
  return fallback;
}

function normalizeBase64Url(input: string): string {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (base64.length % 4)) % 4;
  return `${base64}${'='.repeat(padLength)}`;
}

function extractAalFromToken(token: string): string {
  try {
    const segments = token.split('.');
    if (segments.length < 2) return 'aal1';
    const payloadRaw = atob(normalizeBase64Url(segments[1]));
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>;
    return typeof payload.aal === 'string' && payload.aal ? payload.aal : 'aal1';
  } catch {
    return 'aal1';
  }
}

function normalizePhone(value: unknown): string {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) {
    return `55${digits}`;
  }
  return digits;
}

function isInternalCrmGroupOrBroadcastJid(remoteJid: string | null): boolean {
  if (!remoteJid) return false;
  const normalized = remoteJid.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === 'status@broadcast') return true;
  if (normalized.endsWith('@g.us')) return true;
  if (normalized.endsWith('@broadcast')) return true;
  return false;
}

function normalizeInternalCrmRemoteJid(remoteJid: string | null): string | null {
  if (!remoteJid) return null;
  const normalized = remoteJid.trim();
  if (!normalized) return null;
  if (isInternalCrmGroupOrBroadcastJid(normalized)) return null;

  const withoutDeviceId = normalized.replace(/:\d+$/, '');
  const bareIdentifier = withoutDeviceId.replace(/@(s\.whatsapp\.net|c\.us|lid)$/i, '');
  const digits = normalizePhone(bareIdentifier);
  return digits ? `${digits}@s.whatsapp.net` : null;
}

function normalizeRemoteJid(remoteJid: string | null): string | null {
  return normalizeInternalCrmRemoteJid(remoteJid);
}

function extractInternalCrmContactPhoneFromWebhook(messageNode: Record<string, unknown>): string {
  const keyNode = asRecord(messageNode.key);
  const fallbackCandidates: Array<unknown> = [
    keyNode.remoteJid,
    messageNode.remoteJid,
    keyNode.participant,
    messageNode.participant,
    messageNode.number,
  ];

  for (const candidate of fallbackCandidates) {
    const normalized = normalizeInternalCrmRemoteJid(asString(candidate));
    if (normalized) {
      return normalizePhone(normalized);
    }
    const fromRaw = normalizePhone(candidate);
    if (fromRaw) return fromRaw;
  }

  return '';
}

function normalizeSearchToken(value: unknown): string {
  return String(value || '').trim();
}

function nowIso(): string {
  return new Date().toISOString();
}

function resolveRequestIp(req: Request): string | null {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  const first = forwarded.split(',').map((item) => item.trim()).find(Boolean);
  return first || null;
}

const INTERNAL_CRM_AUTOMATION_SCOPE_KEY = 'default';
const LEGACY_STAGE_CODE_MAP: Record<string, string> = {
  lead_entrante: 'novo_lead',
  respondeu: 'tentando_contato',
  contato_iniciado: 'tentando_contato',
  qualificado: 'mql',
  chamada_agendada: 'tentando_contato',
  chamada_realizada: 'reuniao_realizada',
  nao_compareceu: 'tentando_contato',
  negociacao: 'reuniao_realizada',
  demo_agendada: 'reuniao_marcada',
  agendou_reuniao: 'reuniao_marcada',
  reuniao_agendada: 'reuniao_marcada',
  proposta_enviada: 'reuniao_realizada',
  aguardando_pagamento: 'contrato_fechado',
  fechou: 'venda_finalizada',
  ganho: 'venda_finalizada',
  perdido: 'nao_fechou',
};
const BLUEPRINT_STAGE_DEFAULT_PROBABILITY: Record<string, number> = {
  novo_lead: 5,
  tentando_contato: 10,
  mql: 35,
  reuniao_marcada: 50,
  reuniao_realizada: 70,
  contrato_fechado: 90,
  venda_finalizada: 100,
  nao_fechou: 5,
};
const BLUEPRINT_STAGE_LABEL: Record<string, string> = {
  novo_lead: 'Novo Lead',
  tentando_contato: 'Tentando Contato',
  mql: 'MQL',
  reuniao_marcada: 'Reunião Marcada',
  reuniao_realizada: 'Reunião Realizada',
  contrato_fechado: 'Contrato Fechado',
  venda_finalizada: 'Venda Finalizada',
  nao_fechou: 'Não Fechou',
};
const BLUEPRINT_STAGE_COLOR: Record<string, string> = {
  novo_lead: '#2196F3',
  tentando_contato: '#F59E0B',
  mql: '#0EA5E9',
  reuniao_marcada: '#6366F1',
  reuniao_realizada: '#14B8A6',
  contrato_fechado: '#22C55E',
  venda_finalizada: '#15803D',
  nao_fechou: '#607D8B',
};
const MENTORSHIP_SESSION_TARGET: Record<string, number> = {
  mentoria_1000_1_encontro: 1,
  mentoria_1500_4_encontros: 4,
  mentoria_2000_premium: 5,
  mentoria_3x1000_pos_software: 3,
  mentoria_4x1200_pos_trial: 4,
};

function formatPtBrDateTime(value: unknown): string {
  const raw = asString(value);
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'America/Sao_Paulo',
  }).format(parsed);
}

function formatPtBrTime(value: unknown): string {
  const raw = asString(value);
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  }).format(parsed);
}

function humanizeToken(value: unknown): string {
  const raw = asString(value);
  if (!raw) return '';
  return raw
    .split('_')
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function resolveBlueprintStageCode(value: unknown, fallback = 'novo_lead'): string {
  const raw = asString(value);
  if (!raw) return fallback;
  return LEGACY_STAGE_CODE_MAP[raw] || raw;
}

function resolveDealStatusForStage(stageCode: unknown, fallback = 'open'): 'open' | 'won' | 'lost' {
  const resolvedStageCode = resolveBlueprintStageCode(stageCode, 'novo_lead');
  if (resolvedStageCode === 'venda_finalizada') return 'won';
  if (resolvedStageCode === 'nao_fechou') return 'lost';
  if (fallback === 'won' || fallback === 'lost') return 'open';
  return fallback === 'lost' ? 'lost' : fallback === 'won' ? 'won' : 'open';
}

function resolveLifecycleStatusForStage(
  stageCode: unknown,
  dealStatus: unknown,
  fallback = 'lead',
): 'lead' | 'customer_onboarding' | 'active_customer' | 'churn_risk' | 'churned' {
  const resolvedStageCode = resolveBlueprintStageCode(stageCode, 'novo_lead');
  const resolvedDealStatus = resolveDealStatusForStage(resolvedStageCode, asString(dealStatus) || 'open');
  if (resolvedDealStatus === 'won') return 'customer_onboarding';
  if (resolvedStageCode === 'nao_fechou' || resolvedDealStatus === 'lost') return 'lead';
  if (['lead', 'customer_onboarding', 'active_customer', 'churn_risk', 'churned'].includes(fallback)) {
    return fallback as 'lead' | 'customer_onboarding' | 'active_customer' | 'churn_risk' | 'churned';
  }
  return 'lead';
}

function resolveStageProbability(stageCode: unknown, fallback = 0): number {
  const resolvedStageCode = resolveBlueprintStageCode(stageCode, 'novo_lead');
  return BLUEPRINT_STAGE_DEFAULT_PROBABILITY[resolvedStageCode] ?? fallback;
}

function resolveBlueprintStageLabel(stageCode: unknown): string {
  const resolvedStageCode = resolveBlueprintStageCode(stageCode, 'novo_lead');
  return BLUEPRINT_STAGE_LABEL[resolvedStageCode] || humanizeToken(resolvedStageCode) || 'Novo Lead';
}

function resolveBlueprintStageColor(stageCode: unknown): string {
  const resolvedStageCode = resolveBlueprintStageCode(stageCode, 'novo_lead');
  return BLUEPRINT_STAGE_COLOR[resolvedStageCode] || '#64748b';
}

type AppointmentCommercialKind = 'meeting' | 'call' | 'visit' | 'other';

function normalizeAppointmentType(value: unknown): 'call' | 'demo' | 'meeting' | 'visit' | 'other' {
  const normalized = asString(value)?.toLowerCase() || '';
  if (normalized === 'call') return 'call';
  if (normalized === 'demo') return 'demo';
  if (normalized === 'visit') return 'visit';
  if (normalized === 'other') return 'other';
  return 'meeting';
}

function classifyAppointmentCommercialKind(value: unknown): AppointmentCommercialKind {
  const appointmentType = normalizeAppointmentType(value);
  if (appointmentType === 'meeting' || appointmentType === 'demo') return 'meeting';
  if (appointmentType === 'call') return 'call';
  if (appointmentType === 'visit') return 'visit';
  return 'other';
}

function buildAppointmentCommercialContextPatch(params: {
  appointmentType: unknown;
  appointmentStatus: unknown;
  startAt: unknown;
  eventAt?: unknown;
}) {
  const appointmentType = normalizeAppointmentType(params.appointmentType);
  const appointmentCategory = classifyAppointmentCommercialKind(appointmentType);
  const appointmentStatus = asString(params.appointmentStatus) || 'scheduled';
  const startAt = asString(params.startAt);
  const eventAt = asString(params.eventAt) || nowIso();

  const patch: Record<string, unknown> = {
    last_appointment_type: appointmentType,
    last_appointment_category: appointmentCategory,
    last_appointment_status: appointmentStatus,
    last_appointment_start_at: startAt,
    last_appointment_event_at: eventAt,
  };

  if (['scheduled', 'confirmed'].includes(appointmentStatus)) {
    patch.last_scheduled_appointment_type = appointmentType;
    patch.last_scheduled_appointment_category = appointmentCategory;
    patch.last_scheduled_appointment_status = appointmentStatus;
    patch.last_scheduled_appointment_start_at = startAt;
  }

  if (appointmentStatus === 'done') {
    patch.last_completed_appointment_type = appointmentType;
    patch.last_completed_appointment_category = appointmentCategory;
    patch.last_completed_appointment_at = eventAt;
    patch.last_completed_appointment_start_at = startAt;
  }

  if (appointmentStatus === 'no_show') {
    patch.last_no_show_appointment_type = appointmentType;
    patch.last_no_show_appointment_category = appointmentCategory;
    patch.last_no_show_appointment_at = eventAt;
  }

  return patch;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function mergeRecord(base: unknown, patch: unknown): Record<string, unknown> {
  return {
    ...asRecord(base),
    ...asRecord(patch),
  };
}

function buildInternalCrmMediaResolverMessagePayload(
  messageNode: Record<string, unknown>,
  msgObj: Record<string, unknown> | null,
  rawMsgType: string | null,
): Record<string, unknown> | null {
  if (!rawMsgType || !msgObj) return null;

  return {
    ...messageNode,
    key: asRecord(messageNode.key),
    message: msgObj,
    messageType: rawMsgType,
  };
}

function resolverErrorLooksHandled(error: unknown): boolean {
  const details = asRecord(asRecord(error).details);
  const code = asString(details.code) || asString(details.error);
  if (asString(details.messageId) || asString(details.message_id)) return true;
  return Boolean(code && [
    'FATAL_NO_BASE64',
    'STORAGE_FAIL',
    'DB_UPDATE_FAIL',
    'MAX_ATTEMPTS_EXHAUSTED',
  ].includes(code));
}

function normalizeTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
}

function buildServiceActorIdentity(userId: string | null): AdminIdentity {
  return {
    user_id: userId || '00000000-0000-0000-0000-000000000000',
    system_role: 'ops',
    crm_role: 'ops',
    email: null,
  };
}

function addMinutesIso(input: string, minutes: number): string {
  const parsed = new Date(input);
  if (Number.isNaN(parsed.getTime())) return nowIso();
  return new Date(parsed.getTime() + (minutes * 60_000)).toISOString();
}

function buildInternalCrmUrl(clientId?: string | null): string {
  const appUrl = safeAsOrigin(resolveAppUrl(), 'http://localhost:5173');
  const base = appUrl.replace(/\/$/, '');
  if (clientId) return `${base}/admin/crm/clients?client=${clientId}`;
  return `${base}/admin/crm/pipeline`;
}

function conditionMatches(expected: unknown, actual: unknown): boolean {
  if (expected == null) return actual == null;
  if (Array.isArray(expected)) {
    const expectedValues = expected.map((item) => normalizeTemplateValue(item)).filter(Boolean);
    if (Array.isArray(actual)) {
      const actualValues = actual.map((item) => normalizeTemplateValue(item));
      return expectedValues.some((value) => actualValues.includes(value));
    }
    return expectedValues.includes(normalizeTemplateValue(actual));
  }

  if (typeof expected === 'boolean') return asBoolean(actual, !expected) === expected;
  if (typeof expected === 'number') return asNumber(actual, Number.NaN) === expected;

  return normalizeTemplateValue(expected).toLowerCase() === normalizeTemplateValue(actual).toLowerCase();
}

function automationConditionMatches(condition: Record<string, unknown>, payload: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(condition)) {
    if (!conditionMatches(expected, payload[key])) return false;
  }
  return true;
}

type AutomationScheduleDecision = {
  scheduledAt: string | null;
  skipReason: string | null;
  dueNow: boolean;
};

function resolveAutomationScheduleDecision(
  rule: Record<string, unknown>,
  payload: Record<string, unknown>,
): AutomationScheduleDecision {
  const metadata = asRecord(rule.metadata);
  const anchor = asString(metadata.schedule_anchor) || 'event_time';
  const delayMinutes = asNumber(rule.delay_minutes, 0);
  const currentTimeMs = Date.now();

  let baseAt = asString(payload.event_at) || nowIso();
  if (anchor === 'appointment_start' && asString(payload.appointment_start_at)) {
    baseAt = asString(payload.appointment_start_at) || baseAt;
  }
  if (anchor === 'trial_end_at' && asString(payload.trial_ends_at)) {
    baseAt = asString(payload.trial_ends_at) || baseAt;
  }

  const baseDate = new Date(baseAt);
  if (Number.isNaN(baseDate.getTime())) {
    return { scheduledAt: nowIso(), skipReason: null, dueNow: true };
  }

  const shifted = new Date(baseDate.getTime() + (delayMinutes * 60_000));
  if (shifted.getTime() <= currentTimeMs) {
    if (anchor === 'appointment_start' && delayMinutes < 0) {
      return { scheduledAt: null, skipReason: 'skipped_due_before_creation', dueNow: false };
    }

    return { scheduledAt: nowIso(), skipReason: null, dueNow: true };
  }

  return { scheduledAt: shifted.toISOString(), skipReason: null, dueNow: false };
}

function buildAutomationEventKey(eventType: string, payload: Record<string, unknown>): string {
  const explicit = asString(payload.event_key);
  if (explicit) return explicit;

  return [
    eventType,
    asString(payload.client_id),
    asString(payload.deal_id),
    asString(payload.appointment_id),
    asString(payload.conversation_id),
    asString(payload.anchor_key),
    asString(payload.event_at),
  ].filter(Boolean).join(':');
}

function mentorshipTargetFromVariant(variant: unknown): number {
  const normalized = asString(variant);
  if (!normalized) return 0;
  return MENTORSHIP_SESSION_TARGET[normalized] || 0;
}

function getSupabaseEnv() {
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') || '';
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
    throw new Error('missing_supabase_env');
  }

  return { supabaseUrl, supabaseAnonKey, supabaseServiceRoleKey };
}

function getServiceClient() {
  const { supabaseUrl, supabaseServiceRoleKey } = getSupabaseEnv();
  return createClient(supabaseUrl, supabaseServiceRoleKey);
}

function getAuthClient(userToken: string) {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseEnv();
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${userToken}` } },
  });
}

async function resolveAuthenticatedUser(userToken: string) {
  const authClient = getAuthClient(userToken);
  const { data, error } = await authClient.auth.getUser(userToken);
  if (error || !data.user) {
    throw { status: 401, code: 'unauthorized' };
  }
  return data.user;
}

async function resolveAdminIdentity(
  serviceClient: ReturnType<typeof createClient>,
  userId: string,
  action: string,
  aal: string,
): Promise<AdminIdentity> {
  const permission = ACTION_PERMISSIONS[action];
  if (!permission) {
    throw { status: 403, code: 'action_not_allowed' };
  }

  const { data, error } = await serviceClient
    .from('_admin_system_admins')
    .select('system_role, crm_role')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw { status: 500, code: 'admin_lookup_failed' };
  }

  if (!data?.system_role) {
    throw { status: 403, code: 'not_system_admin' };
  }

  const systemRole = String(data.system_role) as SystemRole;
  const crmRole = String(data.crm_role || 'none') as CrmRole;

  if (permission.requireMfa && aal !== 'aal2' && Deno.env.get('ADMIN_MFA_EXEMPT_USER_ID') !== userId) {
    throw { status: 403, code: 'mfa_required' };
  }

  if (crmRole === 'none') {
    throw { status: 403, code: 'not_crm_member' };
  }

  if (SYSTEM_ROLE_LEVEL[systemRole] < SYSTEM_ROLE_LEVEL.read_only) {
    throw { status: 403, code: 'insufficient_role' };
  }

  if (CRM_ROLE_LEVEL[crmRole] < CRM_ROLE_LEVEL[permission.minCrmRole]) {
    throw { status: 403, code: 'insufficient_role' };
  }

  if (permission.financeOnly && !['owner', 'finance'].includes(crmRole)) {
    throw { status: 403, code: 'insufficient_role' };
  }

  return {
    user_id: userId,
    system_role: systemRole,
    crm_role: crmRole,
    email: null,
  };
}

async function writeAuditLog(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity | null,
  action: string,
  req: Request,
  payload: {
    target_type: string;
    target_id?: string | null;
    client_id?: string | null;
    deal_id?: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  },
) {
  try {
    await serviceClient.schema('internal_crm').from('audit_log').insert({
      actor_user_id: identity?.user_id ?? null,
      actor_system_role: identity?.system_role ?? null,
      actor_crm_role: identity?.crm_role ?? null,
      action,
      target_type: payload.target_type,
      target_id: payload.target_id ?? null,
      client_id: payload.client_id ?? null,
      deal_id: payload.deal_id ?? null,
      before: isRecord(payload.before) || Array.isArray(payload.before) ? payload.before : payload.before ?? null,
      after: isRecord(payload.after) || Array.isArray(payload.after) ? payload.after : payload.after ?? null,
      ip: resolveRequestIp(req),
      user_agent: req.headers.get('user-agent') || null,
      reason: payload.reason ?? null,
    });
  } catch (error) {
    console.warn('[internal-crm-api] writeAuditLog failed', error);
  }
}

function crmSchema(serviceClient: ReturnType<typeof createClient>) {
  return serviceClient.schema('internal_crm');
}

async function listProducts(serviceClient: ReturnType<typeof createClient>) {
  const now = nowIso();
  const schema = crmSchema(serviceClient);
  const [{ data: products, error: productsError }, { data: prices, error: pricesError }] = await Promise.all([
    schema
      .from('products')
      .select('product_code, name, billing_type, payment_method, is_active, sort_order, metadata')
      .order('sort_order', { ascending: true }),
    schema
      .from('product_prices')
      .select('product_code, price_cents, currency, stripe_price_id, valid_from, valid_until')
      .or(`valid_until.is.null,valid_until.gt.${now}`)
      .order('valid_from', { ascending: false }),
  ]);

  if (productsError || pricesError) {
    throw { status: 500, code: 'products_query_failed', error: productsError || pricesError };
  }

  const priceMap = new Map<string, Record<string, unknown>>();
  for (const price of prices || []) {
    const productCode = String(price.product_code || '');
    if (!productCode || priceMap.has(productCode)) continue;
    priceMap.set(productCode, price);
  }

  return (products || []).map((product) => {
    const price = priceMap.get(String(product.product_code || ''));
    return {
      ...product,
      price_cents: asNumber(price?.price_cents, 0),
      currency: asString(price?.currency) || 'BRL',
      stripe_price_id: asString(price?.stripe_price_id),
    };
  });
}

async function listCrmMembers(serviceClient: ReturnType<typeof createClient>) {
  const { data: members, error } = await serviceClient
    .from('_admin_system_admins')
    .select('user_id, system_role, crm_role')
    .neq('crm_role', 'none')
    .order('system_role', { ascending: true })
    .order('crm_role', { ascending: true })
    .order('user_id', { ascending: true });

  if (error) {
    throw { status: 500, code: 'members_query_failed', error };
  }

  const enriched = await Promise.all(
    (members || []).map(async (member) => {
      const userId = asString(member.user_id) || '';
      let email: string | null = null;
      let fullName: string | null = null;
      let displayName: string | null = null;

      if (userId) {
        const { data: userData } = await serviceClient.auth.admin.getUserById(userId);
        email = userData.user?.email ?? null;

        const metadata = userData.user?.user_metadata;
        if (isRecord(metadata)) {
          fullName = asString(metadata.full_name) || asString(metadata.name) || asString(metadata.display_name) || null;
          displayName = asString(metadata.display_name) || fullName;
        }
      }

      return {
        user_id: userId,
        system_role: String(member.system_role || 'read_only') as SystemRole,
        crm_role: String(member.crm_role || 'none') as CrmRole,
        full_name: fullName,
        email,
        display_name: displayName || email || userId,
      };
    }),
  );

  return enriched;
}

async function listPipelineStages(serviceClient: ReturnType<typeof createClient>) {
  const { data, error } = await crmSchema(serviceClient)
    .from('pipeline_stages')
    .select('stage_code, name, sort_order, is_terminal, win_probability, color_token')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) {
    throw { status: 500, code: 'pipeline_stages_query_failed', error };
  }

  return data || [];
}

async function listDashboardKpis(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const periodDays = Math.max(1, Math.min(365, asNumber(payload.period_days, 30)));
  const requestedFromDate = asString(payload.from_date);
  const requestedToDate = asString(payload.to_date);

  const fallbackFromDate = new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000);
  const fallbackToDate = new Date();

  const parsedFromDate = requestedFromDate ? new Date(requestedFromDate) : fallbackFromDate;
  const parsedToDate = requestedToDate ? new Date(requestedToDate) : fallbackToDate;

  const fromDate = Number.isNaN(parsedFromDate.getTime()) ? fallbackFromDate : parsedFromDate;
  const toDate = Number.isNaN(parsedToDate.getTime()) ? fallbackToDate : parsedToDate;
  toDate.setUTCHours(23, 59, 59, 999);

  const sinceIso = fromDate.toISOString();
  const untilIso = toDate.toISOString();
  const schema = crmSchema(serviceClient);

  const [
    leadsCount,
    formsCompleted,
    meetingsScheduled,
    meetingsDone,
    contractsClosed,
    trialAccounts,
    subscribersStart,
    subscribersPro,
    subscribersScale,
    churnedInPeriod,
    pipelineMovementRaw,
    nextActions,
  ] = await Promise.all([
    // 1. Leads no período
    schema.from('clients').select('id', { count: 'exact', head: true }).gte('created_at', sinceIso).lte('created_at', untilIso),

    // 2. Formulários preenchidos (status = 'completed')
    schema.from('landing_form_sessions').select('id', { count: 'exact', head: true }).eq('status', 'completed').gte('updated_at', sinceIso).lte('updated_at', untilIso),

    // 3. Reuniões agendadas
    schema.from('appointments').select('id', { count: 'exact', head: true }).in('appointment_type', ['meeting', 'demo']).in('status', ['scheduled', 'confirmed']).gte('created_at', sinceIso).lte('created_at', untilIso),

    // 4. Reuniões realizadas
    schema.from('appointments').select('id', { count: 'exact', head: true }).in('appointment_type', ['meeting', 'demo']).eq('status', 'done').gte('updated_at', sinceIso).lte('updated_at', untilIso),

    // 5. Contratos fechados
    schema.from('deals').select('id', { count: 'exact', head: true }).eq('status', 'won').gte('won_at', sinceIso).lte('won_at', untilIso),

    // 6. Contas em teste
    schema.from('subscriptions').select('id', { count: 'exact', head: true }).eq('status', 'trialing'),

    // 7. Assinantes Start
    schema.from('subscriptions').select('id', { count: 'exact', head: true }).eq('product_code', 'solarzap_start').in('status', ['active', 'trialing']),

    // 8. Assinantes Pro
    schema.from('subscriptions').select('id', { count: 'exact', head: true }).eq('product_code', 'solarzap_pro').in('status', ['active', 'trialing']),

    // 9. Assinantes Scale
    schema.from('subscriptions').select('id', { count: 'exact', head: true }).eq('product_code', 'solarzap_scale').in('status', ['active', 'trialing']),

    // 10. Churn no período
    schema.from('clients').select('id', { count: 'exact', head: true }).eq('lifecycle_status', 'churned').gte('updated_at', sinceIso).lte('updated_at', untilIso),

    // 11. Pipeline movement (stage_history)
    schema.from('stage_history').select('to_stage_code, created_at').gte('created_at', sinceIso).lte('created_at', untilIso).order('created_at', { ascending: true }),

    // 12. Próximas ações
    schema.from('tasks').select('id, client_id, deal_id, owner_user_id, title, notes, due_at, status, task_kind, completed_at').eq('status', 'open').order('due_at', { ascending: true, nullsFirst: false }).limit(10),
  ]);

  if (
    leadsCount.error ||
    formsCompleted.error ||
    meetingsScheduled.error ||
    meetingsDone.error ||
    contractsClosed.error ||
    trialAccounts.error ||
    subscribersStart.error ||
    subscribersPro.error ||
    subscribersScale.error ||
    churnedInPeriod.error ||
    pipelineMovementRaw.error ||
    nextActions.error
  ) {
    throw { status: 500, code: 'dashboard_query_failed' };
  }

  const leadsTotal = Number(leadsCount.count || 0);
  const formsTotal = Number(formsCompleted.count || 0);
  const meetingsSchedTotal = Number(meetingsScheduled.count || 0);
  const meetingsDoneTotal = Number(meetingsDone.count || 0);
  const contractsTotal = Number(contractsClosed.count || 0);

  const safeRate = (num: number, den: number) =>
    den > 0 ? Number(((num / den) * 100).toFixed(1)) : 0;

  // Processar pipeline_movement: agrupar por dia + stage_code
  const movementRows = pipelineMovementRaw.data || [];
  const movementMap = new Map<string, number>();
  for (const row of movementRows) {
    const dateKey = new Date(row.created_at).toISOString().slice(0, 10);
    const key = `${dateKey}|${row.to_stage_code}`;
    movementMap.set(key, (movementMap.get(key) || 0) + 1);
  }
  const pipeline_movement = Array.from(movementMap.entries()).map(([key, count]) => {
    const [date, stage_code] = key.split('|');
    return { date, stage_code, count };
  });

  const onboardingQueue = (await listClients(serviceClient, { lifecycle_status: 'customer_onboarding' })).slice(0, 8);

  return {
    leads_in_period: leadsTotal,
    forms_completed: formsTotal,
    meetings_scheduled: meetingsSchedTotal,
    meetings_done: meetingsDoneTotal,
    contracts_closed: contractsTotal,
    form_fill_rate: safeRate(formsTotal, leadsTotal),
    scheduling_rate: safeRate(meetingsSchedTotal, leadsTotal),
    attendance_rate: safeRate(meetingsDoneTotal, leadsTotal),
    closing_rate: safeRate(contractsTotal, leadsTotal),
    trial_accounts: Number(trialAccounts.count || 0),
    active_subscribers_start: Number(subscribersStart.count || 0),
    active_subscribers_pro: Number(subscribersPro.count || 0),
    active_subscribers_scale: Number(subscribersScale.count || 0),
    churned_in_period: Number(churnedInPeriod.count || 0),
    pipeline_movement,
    next_actions: nextActions.data || [],
    onboarding_queue: onboardingQueue,
  };
}

async function listClients(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  let query = schema
    .from('clients')
    .select('id, company_name, primary_contact_name, primary_phone, primary_email, source_channel, owner_user_id, current_stage_code, lifecycle_status, last_contact_at, next_action, next_action_at, linked_public_org_id, updated_at')
    .order('updated_at', { ascending: false });

  const search = normalizeSearchToken(payload.search);
  if (search) {
    query = query.or(`company_name.ilike.%${search}%,primary_contact_name.ilike.%${search}%,primary_email.ilike.%${search}%`);
  }

  const stageCode = asString(payload.stage_code);
  if (stageCode) query = query.eq('current_stage_code', stageCode);

  const lifecycleStatus = asString(payload.lifecycle_status);
  if (lifecycleStatus) query = query.eq('lifecycle_status', lifecycleStatus);

  const { data, error } = await query.limit(200);
  if (error) throw { status: 500, code: 'clients_query_failed', error };

  const clients = data || [];
  if (clients.length === 0) return [];

  const clientIds = clients.map((client) => String(client.id));
  const { data: deals, error: dealsError } = await schema
    .from('deals')
    .select('client_id, status, one_time_total_cents, mrr_cents')
    .in('client_id', clientIds);

  if (dealsError) throw { status: 500, code: 'deals_query_failed', error: dealsError };

  const aggregateMap = new Map<string, { open_deal_count: number; total_mrr_cents: number; total_one_time_cents: number }>();
  for (const deal of deals || []) {
    const clientId = String(deal.client_id || '');
    if (!clientId) continue;
    const entry = aggregateMap.get(clientId) || {
      open_deal_count: 0,
      total_mrr_cents: 0,
      total_one_time_cents: 0,
    };
    if (String(deal.status || '') === 'open') entry.open_deal_count += 1;
    entry.total_mrr_cents += asNumber(deal.mrr_cents, 0);
    entry.total_one_time_cents += asNumber(deal.one_time_total_cents, 0);
    aggregateMap.set(clientId, entry);
  }

  return clients.map((client) => ({
    ...client,
    ...aggregateMap.get(String(client.id)),
    open_deal_count: aggregateMap.get(String(client.id))?.open_deal_count || 0,
    total_mrr_cents: aggregateMap.get(String(client.id))?.total_mrr_cents || 0,
    total_one_time_cents: aggregateMap.get(String(client.id))?.total_one_time_cents || 0,
  }));
}

async function getClientDetail(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const clientId = asString(payload.client_id);
  if (!clientId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const [
    clientResult,
    contactsResult,
    dealsResult,
    tasksResult,
    appointmentsResult,
    appLinkResult,
  ] = await Promise.all([
    schema.from('clients').select('*').eq('id', clientId).maybeSingle(),
    schema.from('client_contacts').select('*').eq('client_id', clientId).order('is_primary', { ascending: false }).order('created_at', { ascending: true }),
    schema.from('deals').select('*').eq('client_id', clientId).order('updated_at', { ascending: false }),
    schema.from('tasks').select('id, client_id, deal_id, owner_user_id, title, notes, due_at, status, task_kind, completed_at').eq('client_id', clientId).order('due_at', { ascending: true, nullsFirst: false }),
    schema.from('appointments').select('*').eq('client_id', clientId).order('start_at', { ascending: false }),
    schema.from('customer_app_links').select('*').eq('client_id', clientId).maybeSingle(),
  ]);

  if (clientResult.error) throw { status: 500, code: 'client_query_failed', error: clientResult.error };
  if (!clientResult.data?.id) throw { status: 404, code: 'not_found' };
  if (contactsResult.error || dealsResult.error || tasksResult.error || appointmentsResult.error || appLinkResult.error) {
    throw { status: 500, code: 'client_detail_query_failed' };
  }

  const { data: dealItems, error: dealItemsError } = await schema
    .from('deal_items')
    .select('*')
    .in('deal_id', (dealsResult.data || []).map((deal) => deal.id).filter(Boolean));

  if (dealItemsError) throw { status: 500, code: 'deal_items_query_failed', error: dealItemsError };

  const itemsByDealId = new Map<string, Record<string, unknown>[]>();
  for (const item of dealItems || []) {
    const dealId = String(item.deal_id || '');
    if (!dealId) continue;
    const items = itemsByDealId.get(dealId) || [];
    items.push(item);
    itemsByDealId.set(dealId, items);
  }

  let linkedPublicOrgSummary = null;
  if (appLinkResult.data?.linked_public_org_id) {
    const { data: rpcData, error: rpcError } = await serviceClient.rpc('crm_bridge_org_summary', {
      p_org_id: appLinkResult.data.linked_public_org_id,
    });
    if (!rpcError) {
      linkedPublicOrgSummary = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    }
  }

  return {
    ok: true,
    client: {
      ...clientResult.data,
      open_deal_count: (dealsResult.data || []).filter((deal) => String(deal.status || '') === 'open').length,
      total_mrr_cents: (dealsResult.data || []).reduce((sum, deal) => sum + asNumber(deal.mrr_cents, 0), 0),
      total_one_time_cents: (dealsResult.data || []).reduce((sum, deal) => sum + asNumber(deal.one_time_total_cents, 0), 0),
    },
    contacts: contactsResult.data || [],
    deals: (dealsResult.data || []).map((deal) => ({
      ...deal,
      items: itemsByDealId.get(String(deal.id)) || [],
    })),
    tasks: tasksResult.data || [],
    appointments: appointmentsResult.data || [],
    app_link: appLinkResult.data || null,
    linked_public_org_summary: linkedPublicOrgSummary,
  };
}

async function upsertClient(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const clientId = asString(payload.client_id);
  const companyName = asString(payload.company_name);
  if (!companyName) throw { status: 400, code: 'invalid_payload' };

  const clientPayload = {
    id: clientId || undefined,
    company_name: companyName,
    primary_contact_name: asString(payload.primary_contact_name),
    primary_phone: normalizePhone(payload.primary_phone) || null,
    primary_email: asString(payload.primary_email),
    source_channel: asString(payload.source_channel),
    owner_user_id: asString(payload.owner_user_id) || identity.user_id,
    current_stage_code: resolveBlueprintStageCode(payload.current_stage_code, 'novo_lead'),
    lifecycle_status: asString(payload.lifecycle_status) || 'lead',
    last_contact_at: asString(payload.last_contact_at),
    next_action: asString(payload.next_action),
    next_action_at: asString(payload.next_action_at),
    notes: asString(payload.notes),
    linked_public_org_id: asString(payload.linked_public_org_id),
    linked_public_user_id: asString(payload.linked_public_user_id),
    metadata: isRecord(payload.metadata) ? payload.metadata : {},
  };

  const before = clientId
    ? (await schema.from('clients').select('*').eq('id', clientId).maybeSingle()).data
    : null;

  const { data, error } = await schema
    .from('clients')
    .upsert(clientPayload)
    .select('*')
    .single();

  if (error || !data?.id) {
    throw { status: 500, code: 'client_upsert_failed', error };
  }

  const contactName = asString(payload.primary_contact_name);
  if (contactName || asString(payload.primary_phone) || asString(payload.primary_email)) {
    const { data: existingPrimaryContact } = await schema
      .from('client_contacts')
      .select('id')
      .eq('client_id', data.id)
      .eq('is_primary', true)
      .maybeSingle();

    await schema.from('client_contacts').upsert({
      id: existingPrimaryContact?.id || undefined,
      client_id: data.id,
      name: contactName || companyName,
      phone: normalizePhone(payload.primary_phone) || null,
      email: asString(payload.primary_email),
      role_label: 'Contato principal',
      is_primary: true,
      notes: asString(payload.notes),
    });
  }

  await writeAuditLog(serviceClient, identity, 'upsert_client', req, {
    target_type: 'client',
    target_id: String(data.id),
    client_id: String(data.id),
    before,
    after: data,
  });

  return { ok: true, client: data };
}

async function deleteClient(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const clientId = asString(payload.client_id);
  if (!clientId) throw { status: 400, code: 'invalid_payload' };
  const force = payload.force === true;
  const schema = crmSchema(serviceClient);

  if (!force) {
    const { count } = await schema
      .from('deals')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', clientId)
      .eq('status', 'open');

    if ((count || 0) > 0) {
      throw { status: 400, code: 'action_not_allowed', message: 'Cliente possui deals abertos. Feche os deals antes de excluir.' };
    }
  }

  const before = (await schema.from('clients').select('*').eq('id', clientId).maybeSingle()).data;

  const { error } = await schema.from('clients').delete().eq('id', clientId);
  if (error) throw { status: 500, code: 'client_delete_failed', message: error.message || 'Falha ao excluir cliente.' };

  await writeAuditLog(serviceClient, identity, 'delete_client', req, {
    target_type: 'client',
    target_id: clientId,
    client_id: clientId,
    before,
    after: null,
  });

  return { ok: true };
}

async function listClientNotes(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const clientId = asString(payload.client_id);
  if (!clientId) throw { status: 400, code: 'invalid_payload' };
  const schema = crmSchema(serviceClient);

  const { data, error } = await schema
    .from('client_notes')
    .select('id, client_id, author_name, author_user_id, body, created_at')
    .eq('client_id', clientId)
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) throw { status: 500, code: 'client_notes_query_failed', error };
  return { ok: true, notes: data || [] };
}

async function addClientNote(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
) {
  const clientId = asString(payload.client_id);
  const body = asString(payload.body);
  if (!clientId || !body) throw { status: 400, code: 'invalid_payload' };
  const authorName = asString(payload.author_name) || identity.email || 'Admin';
  const schema = crmSchema(serviceClient);

  const { data, error } = await schema
    .from('client_notes')
    .insert({ client_id: clientId, author_name: authorName, author_user_id: identity.user_id, body })
    .select('*')
    .single();

  if (error) throw { status: 500, code: 'client_note_insert_failed', error };
  return { ok: true, note: data };
}

async function deleteClientNote(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const noteId = asString(payload.note_id);
  if (!noteId) throw { status: 400, code: 'invalid_payload' };
  const schema = crmSchema(serviceClient);

  const { error } = await schema.from('client_notes').delete().eq('id', noteId);
  if (error) throw { status: 500, code: 'client_note_delete_failed', error };
  return { ok: true };
}

async function listDeals(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  let query = schema
    .from('deals')
    .select('*')
    .order('updated_at', { ascending: false });

  const stageCode = asString(payload.stage_code);
  if (stageCode) query = query.eq('stage_code', stageCode);

  const status = asString(payload.status);
  if (status) query = query.eq('status', status);

  const { data, error } = await query.limit(250);
  if (error) throw { status: 500, code: 'deals_query_failed', error };

  const deals = data || [];
  if (deals.length === 0) return [];

  const dealIds = deals.map((deal) => deal.id).filter(Boolean);
  const clientIds = deals.map((deal) => deal.client_id).filter(Boolean);

  const [{ data: items, error: itemsError }, { data: clients, error: clientsError }] = await Promise.all([
    schema.from('deal_items').select('*').in('deal_id', dealIds),
    schema.from('clients').select('id, company_name').in('id', clientIds),
  ]);

  if (itemsError || clientsError) throw { status: 500, code: 'deal_relations_query_failed' };

  const itemsByDealId = new Map<string, Record<string, unknown>[]>();
  for (const item of items || []) {
    const key = String(item.deal_id || '');
    if (!key) continue;
    const rows = itemsByDealId.get(key) || [];
    rows.push(item);
    itemsByDealId.set(key, rows);
  }

  const clientNameById = new Map<string, string>();
  for (const client of clients || []) {
    clientNameById.set(String(client.id), String(client.company_name || ''));
  }

  const search = normalizeSearchToken(payload.search).toLowerCase();
  return deals
    .map((deal) => ({
      ...deal,
      client_company_name: clientNameById.get(String(deal.client_id || '')) || null,
      items: itemsByDealId.get(String(deal.id)) || [],
    }))
    .filter((deal) => {
      if (!search) return true;
      return (
        String(deal.title || '').toLowerCase().includes(search) ||
        String(deal.client_company_name || '').toLowerCase().includes(search)
      );
    });
}

async function upsertDeal(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const dealId = asString(payload.deal_id);
  const clientId = asString(payload.client_id);
  const title = asString(payload.title);
  if (!clientId || !title) throw { status: 400, code: 'invalid_payload' };

  const before = dealId
    ? (await schema.from('deals').select('*').eq('id', dealId).maybeSingle()).data
    : null;

  const dealPayload = {
    id: dealId || undefined,
    client_id: clientId,
    title,
    owner_user_id: asString(payload.owner_user_id) || identity.user_id,
    stage_code: resolveBlueprintStageCode(payload.stage_code, resolveBlueprintStageCode(before?.stage_code, 'novo_lead')),
    status: resolveDealStatusForStage(payload.stage_code || before?.stage_code, asString(payload.status) || before?.status || 'open'),
    probability: Math.max(0, Math.min(100, asNumber(payload.probability, resolveStageProbability(payload.stage_code || before?.stage_code, before?.probability || 0)))),
    expected_close_at: asString(payload.expected_close_at),
    notes: asString(payload.notes),
    lost_reason: asString(payload.lost_reason),
    payment_status: asString(payload.payment_status) || before?.payment_status || 'pending',
    paid_at: asString(payload.paid_at),
    won_at: asString(payload.won_at),
    closed_at: asString(payload.closed_at),
    primary_offer_code: asString(payload.primary_offer_code) || before?.primary_offer_code || null,
    closed_product_code: asString(payload.closed_product_code) || before?.closed_product_code || null,
    mentorship_variant: asString(payload.mentorship_variant) || before?.mentorship_variant || null,
    software_status: asString(payload.software_status) || before?.software_status || 'not_offered',
    landing_page_status: asString(payload.landing_page_status) || before?.landing_page_status || 'not_offered',
    traffic_status: asString(payload.traffic_status) || before?.traffic_status || 'not_offered',
    trial_status: asString(payload.trial_status) || before?.trial_status || 'not_offered',
    next_offer_code: asString(payload.next_offer_code) || before?.next_offer_code || null,
    next_offer_at: asString(payload.next_offer_at) || before?.next_offer_at || null,
    last_automation_key: asString(payload.last_automation_key) || before?.last_automation_key || null,
    commercial_context: Object.prototype.hasOwnProperty.call(payload, 'commercial_context')
      ? mergeRecord(before?.commercial_context, payload.commercial_context)
      : asRecord(before?.commercial_context),
  };

  const { data: dealData, error: dealError } = await schema
    .from('deals')
    .upsert(dealPayload)
    .select('*')
    .single();

  if (dealError || !dealData?.id) {
    throw { status: 500, code: 'deal_upsert_failed', error: dealError };
  }

  const items = Array.isArray(payload.items) ? payload.items.filter((item) => isRecord(item)) : [];
  if (items.length > 0) {
    await schema.from('deal_items').delete().eq('deal_id', dealData.id);
    const normalizedItems = items.map((item) => ({
      deal_id: dealData.id,
      product_code: asString(item.product_code),
      billing_type: asString(item.billing_type) || 'one_time',
      payment_method: asString(item.payment_method) || 'manual',
      stripe_price_id: asString(item.stripe_price_id),
      unit_price_cents: asNumber(item.unit_price_cents, 0),
      quantity: Math.max(1, asNumber(item.quantity, 1)),
      total_price_cents: Math.max(0, asNumber(item.unit_price_cents, 0) * Math.max(1, asNumber(item.quantity, 1))),
      metadata: isRecord(item.metadata) ? item.metadata : {},
    }));
    const { error: itemsInsertError } = await schema.from('deal_items').insert(normalizedItems);
    if (itemsInsertError) throw { status: 500, code: 'deal_items_upsert_failed', error: itemsInsertError };
  }

  if (!before || before.stage_code !== dealData.stage_code) {
    await schema.from('stage_history').insert({
      client_id: clientId,
      deal_id: dealData.id,
      from_stage_code: before?.stage_code ?? null,
      to_stage_code: dealData.stage_code,
      changed_by_user_id: identity.user_id,
      notes: 'deal_stage_sync',
    });
  }

  const { data: clientBeforeLifecycle } = await schema
    .from('clients')
    .select('lifecycle_status')
    .eq('id', clientId)
    .maybeSingle();

  await schema
    .from('clients')
    .update({
      current_stage_code: dealData.stage_code,
      lifecycle_status: resolveLifecycleStatusForStage(
        dealData.stage_code,
        dealData.status,
        asString(clientBeforeLifecycle?.lifecycle_status) || 'lead',
      ),
      owner_user_id: dealData.owner_user_id || identity.user_id,
      updated_at: nowIso(),
    })
    .eq('id', clientId);

  if (!before || before.stage_code !== dealData.stage_code) {
    await syncTrackingBridgeFromDeal(serviceClient, {
      internalDealId: String(dealData.id),
      stageCode: asString(dealData.stage_code),
      syncedAt: nowIso(),
    });
  }

  await writeAuditLog(serviceClient, identity, 'upsert_deal', req, {
    target_type: 'deal',
    target_id: String(dealData.id),
    client_id: clientId,
    deal_id: String(dealData.id),
    before,
    after: dealData,
  });

  return { ok: true, deal: dealData };
}

async function moveDealStage(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const dealId = asString(payload.deal_id);
  const stageCode = asString(payload.stage_code);
  if (!dealId || !stageCode) throw { status: 400, code: 'invalid_payload' };

  const { data: before, error: beforeError } = await schema.from('deals').select('*').eq('id', dealId).maybeSingle();
  if (beforeError) throw { status: 500, code: 'deal_query_failed', error: beforeError };
  if (!before?.id) throw { status: 404, code: 'not_found' };
  const data = await applyDealStageChange(schema, {
    deal: before,
    stage_code: stageCode,
    probability: Math.max(0, Math.min(100, asNumber(payload.probability, resolveStageProbability(stageCode, before.probability)))),
    notes: asString(payload.notes),
    changed_by_user_id: identity.user_id,
    closed_product_code: asString(payload.closed_product_code),
    lost_reason: asString(payload.lost_reason),
    one_time_total_cents: asNumber(payload.one_time_total_cents, before.one_time_total_cents),
  });

  await syncTrackingBridgeFromDeal(serviceClient, {
    internalDealId: dealId,
    stageCode: asString(data.stage_code),
    syncedAt: nowIso(),
  });

  if (['contrato_fechado', 'venda_finalizada'].includes(resolveBlueprintStageCode(stageCode, 'novo_lead'))) {
    await queueAutomationEvent(serviceClient, 'deal_closed', {
      client_id: String(before.client_id || ''),
      deal_id: dealId,
      closed_product_code: asString(payload.closed_product_code) || asString(data.closed_product_code),
      one_time_total_cents: asNumber(payload.one_time_total_cents, asNumber(data.one_time_total_cents, 0)),
      event_currency: asString(payload.event_currency) || 'BRL',
      event_at: nowIso(),
      event_key: `deal_closed:${dealId}:${nowIso()}`,
    }, { processDueNow: true });
  }

  if (resolveBlueprintStageCode(stageCode, 'novo_lead') === 'nao_fechou') {
    await queueAutomationEvent(serviceClient, 'deal_not_closed', {
      client_id: String(before.client_id || ''),
      deal_id: dealId,
      event_at: nowIso(),
      event_key: `deal_not_closed:${dealId}:${nowIso()}`,
    }, { processDueNow: true });
  }

  await writeAuditLog(serviceClient, identity, 'move_deal_stage', req, {
    target_type: 'deal',
    target_id: dealId,
    client_id: String(before.client_id),
    deal_id: dealId,
    before,
    after: data,
  });

  return { ok: true, deal: data };
}

async function deleteDeal(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const dealId = asString(payload.deal_id);
  if (!dealId) throw { status: 400, code: 'invalid_payload' };

  const { data: before, error: beforeError } = await schema.from('deals').select('*').eq('id', dealId).maybeSingle();
  if (beforeError) throw { status: 500, code: 'deal_query_failed', error: beforeError };
  if (!before?.id) throw { status: 404, code: 'not_found' };

  const clientId = asString(before.client_id);
  const deletedStageCode = asString(before.stage_code);
  const deleteClientWhenLastDeal = asBoolean(payload.delete_client_when_last_deal, false);

  const { data: replacementDeal, error: replacementError } = await schema
    .from('deals')
    .select('id, stage_code, owner_user_id, updated_at')
    .eq('client_id', clientId)
    .neq('id', dealId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (replacementError) throw { status: 500, code: 'deal_query_failed', error: replacementError };

  if (!replacementDeal?.id && deleteClientWhenLastDeal) {
    const { data: clientBefore } = await schema.from('clients').select('*').eq('id', clientId).maybeSingle();
    const { error: clientDeleteError } = await schema.from('clients').delete().eq('id', clientId);
    if (clientDeleteError) {
      throw {
        status: 500,
        code: 'client_delete_failed',
        message: clientDeleteError.message || 'Falha ao excluir cliente vinculado ao deal.',
        error: clientDeleteError,
      };
    }

    await writeAuditLog(serviceClient, identity, 'delete_deal', req, {
      target_type: 'deal',
      target_id: dealId,
      client_id: clientId,
      deal_id: dealId,
      before: {
        ...before,
        deleted_stage_code: deletedStageCode,
      },
      after: {
        deleted_client_id: clientId,
        replacement_deal_id: null,
        replacement_stage_code: null,
      },
    });

    await writeAuditLog(serviceClient, identity, 'delete_client', req, {
      target_type: 'client',
      target_id: clientId,
      client_id: clientId,
      before: clientBefore,
      after: null,
      reason: 'deleted_with_last_deal',
    });

    return {
      ok: true,
      deleted_deal_id: dealId,
      deleted_client_id: clientId,
      replacement_deal_id: null,
      replacement_stage_code: null,
    };
  }

  const { error } = await schema.from('deals').delete().eq('id', dealId);
  if (error) throw { status: 500, code: 'deal_delete_failed', error };

  const nextStageCode = asString(replacementDeal?.stage_code) || 'novo_lead';
  const nextOwnerUserId = asString(replacementDeal?.owner_user_id) || asString(before.owner_user_id) || identity.user_id;

  const { error: clientUpdateError } = await schema
    .from('clients')
    .update({
      current_stage_code: nextStageCode,
      lifecycle_status: resolveLifecycleStatusForStage(
        nextStageCode,
        asString(replacementDeal?.status) || 'open',
        'lead',
      ),
      owner_user_id: nextOwnerUserId,
      updated_at: nowIso(),
    })
    .eq('id', clientId);
  if (clientUpdateError) throw { status: 500, code: 'client_update_failed', error: clientUpdateError };

  await syncInternalCrmTrackingBridge({
    supabase: serviceClient,
    internalClientId: clientId,
    internalDealId: asString(replacementDeal?.id),
    ownerUserId: nextOwnerUserId,
    stageCode: nextStageCode,
    syncedAt: nowIso(),
  });

  await writeAuditLog(serviceClient, identity, 'delete_deal', req, {
    target_type: 'deal',
    target_id: dealId,
    client_id: clientId,
    deal_id: dealId,
    before: {
      ...before,
      deleted_stage_code: deletedStageCode,
    },
    after: replacementDeal
      ? {
          replacement_deal_id: asString(replacementDeal.id),
          replacement_stage_code: nextStageCode,
        }
      : {
          replacement_deal_id: null,
          replacement_stage_code: nextStageCode,
        },
  });

  return {
    ok: true,
    deleted_deal_id: dealId,
    replacement_deal_id: asString(replacementDeal?.id) || null,
    replacement_stage_code: nextStageCode,
  };
}

async function listTasks(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  let query = schema
    .from('tasks')
    .select('id, client_id, deal_id, owner_user_id, title, notes, due_at, status, task_kind, completed_at')
    .order('due_at', { ascending: true, nullsFirst: false });

  const status = asString(payload.status);
  if (status) query = query.eq('status', status);
  const clientId = asString(payload.client_id);
  if (clientId) query = query.eq('client_id', clientId);
  const dueScope = asString(payload.due_scope);
  if (dueScope === 'overdue') query = query.lt('due_at', nowIso()).eq('status', 'open');
  if (dueScope === 'today') query = query.lte('due_at', new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());

  const { data, error } = await query.limit(200);
  if (error) throw { status: 500, code: 'tasks_query_failed', error };
  return data || [];
}

async function upsertTask(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const taskId = asString(payload.task_id);
  const title = asString(payload.title);
  if (!title) throw { status: 400, code: 'invalid_payload' };

  const before = taskId
    ? (await schema.from('tasks').select('*').eq('id', taskId).maybeSingle()).data
    : null;

  const taskPayload = {
    id: taskId || undefined,
    client_id: asString(payload.client_id),
    deal_id: asString(payload.deal_id),
    owner_user_id: asString(payload.owner_user_id) || identity.user_id,
    title,
    notes: asString(payload.notes),
    due_at: asString(payload.due_at),
    status: asString(payload.status) || 'open',
    task_kind: asString(payload.task_kind) || 'generic',
    completed_at: asString(payload.status) === 'done' ? nowIso() : null,
    completed_by_user_id: asString(payload.status) === 'done' ? identity.user_id : null,
    metadata: isRecord(payload.metadata) ? payload.metadata : {},
  };

  const { data, error } = await schema.from('tasks').upsert(taskPayload).select('*').single();
  if (error || !data?.id) throw { status: 500, code: 'task_upsert_failed', error };

  if (data.client_id && (data.task_kind === 'next_action' || before?.task_kind === 'next_action')) {
    await schema.from('clients').update({
      next_action: data.status === 'open' ? data.title : null,
      next_action_at: data.status === 'open' ? data.due_at : null,
      updated_at: nowIso(),
    }).eq('id', data.client_id);
  }

  await writeAuditLog(serviceClient, identity, 'upsert_task', req, {
    target_type: 'task',
    target_id: String(data.id),
    client_id: asString(data.client_id),
    deal_id: asString(data.deal_id),
    before,
    after: data,
  });

  return { ok: true, task: data };
}

async function applyDealStageChange(
  schema: ReturnType<typeof crmSchema>,
  params: {
    deal: Record<string, unknown>;
    stage_code: string;
    probability?: number;
    notes?: string | null;
    changed_by_user_id?: string | null;
    closed_product_code?: string | null;
    lost_reason?: string | null;
    one_time_total_cents?: number | null;
  },
) {
  const before = params.deal;
  const dealId = asString(before.id);
  const clientId = asString(before.client_id);
  const { data: clientBefore } = clientId
    ? await schema.from('clients').select('lifecycle_status').eq('id', clientId).maybeSingle()
    : { data: null };
  const stageCode = resolveBlueprintStageCode(params.stage_code, resolveBlueprintStageCode(before.stage_code, 'novo_lead'));
  const status = resolveDealStatusForStage(stageCode, asString(before.status) || 'open');
  const updatePayload: Record<string, unknown> = {
    stage_code: stageCode,
    status,
    probability: Math.max(0, Math.min(100, params.probability ?? resolveStageProbability(stageCode, asNumber(before.probability, 0)))),
    updated_at: nowIso(),
  };

  if (status === 'won') {
    updatePayload.won_at = asString(before.won_at) || nowIso();
    updatePayload.closed_at = asString(before.closed_at) || nowIso();
    if (asString(before.payment_method) === 'manual') {
      updatePayload.payment_status = 'paid';
      updatePayload.paid_at = asString(before.paid_at) || nowIso();
    }
  } else if (status === 'lost') {
    updatePayload.closed_at = asString(before.closed_at) || nowIso();
  } else {
    updatePayload.closed_at = null;
  }

  if (params.closed_product_code) updatePayload.closed_product_code = params.closed_product_code;
  if (params.lost_reason) updatePayload.lost_reason = params.lost_reason;
  if (status === 'won' && params.one_time_total_cents != null && Number.isFinite(params.one_time_total_cents)) {
    updatePayload.one_time_total_cents = Math.max(0, Math.round(params.one_time_total_cents));
  }

  const { data, error } = await schema.from('deals').update(updatePayload).eq('id', dealId).select('*').single();
  if (error || !data?.id) throw { status: 500, code: 'deal_move_failed', error };

  if (clientId) {
    await schema.from('clients').update({
      current_stage_code: stageCode,
      lifecycle_status: resolveLifecycleStatusForStage(stageCode, status, asString(clientBefore?.lifecycle_status) || 'lead'),
      updated_at: nowIso(),
    }).eq('id', clientId);
  }

  if (stageCode !== asString(before.stage_code)) {
    await schema.from('stage_history').insert({
      client_id: clientId,
      deal_id: dealId,
      from_stage_code: resolveBlueprintStageCode(before.stage_code, 'novo_lead'),
      to_stage_code: stageCode,
      changed_by_user_id: params.changed_by_user_id || null,
      notes: params.notes || null,
    });
  }

  return data;
}

async function getAutomationSettingsRecord(serviceClient: ReturnType<typeof createClient>) {
  const schema = crmSchema(serviceClient);
  const { data, error } = await schema
    .from('automation_settings')
    .select('*')
    .eq('scope_key', INTERNAL_CRM_AUTOMATION_SCOPE_KEY)
    .maybeSingle();

  if (error) throw { status: 500, code: 'automation_settings_query_failed', error };

  if (data) {
    return {
      ...data,
      internal_notification_whatsapp_instance_id: asString((data as Record<string, unknown>).internal_notification_whatsapp_instance_id),
    };
  }

  return {
    scope_key: INTERNAL_CRM_AUTOMATION_SCOPE_KEY,
    internal_notification_whatsapp_instance_id: null,
    default_whatsapp_instance_id: null,
    admin_notification_numbers: [],
    notification_cooldown_minutes: 60,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
}

async function resolveAutomationContextEntities(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const dealId = asString(payload.deal_id);
  const appointmentId = asString(payload.appointment_id);
  const conversationId = asString(payload.conversation_id);

  const [dealResult, appointmentResult, conversationResult] = await Promise.all([
    dealId ? schema.from('deals').select('*').eq('id', dealId).maybeSingle() : Promise.resolve({ data: null, error: null }),
    appointmentId ? schema.from('appointments').select('*').eq('id', appointmentId).maybeSingle() : Promise.resolve({ data: null, error: null }),
    conversationId ? schema.from('conversations').select('*').eq('id', conversationId).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);

  if (dealResult.error || appointmentResult.error || conversationResult.error) {
    throw { status: 500, code: 'automation_context_query_failed' };
  }

  const effectiveClientId =
    asString(payload.client_id) ||
    asString(dealResult.data?.client_id) ||
    asString(appointmentResult.data?.client_id) ||
    asString(conversationResult.data?.client_id);

  const clientResult = effectiveClientId
    ? await schema.from('clients').select('*').eq('id', effectiveClientId).maybeSingle()
    : { data: null, error: null };

  if (clientResult.error) throw { status: 500, code: 'automation_context_client_query_failed', error: clientResult.error };

  let resolvedConversation = conversationResult.data || null;
  if (!resolvedConversation?.id && effectiveClientId) {
    resolvedConversation = await findLatestWhatsappConversationForClient(schema, effectiveClientId);
  }

  return {
    client: clientResult.data || null,
    deal: dealResult.data || null,
    appointment: appointmentResult.data || null,
    conversation: resolvedConversation,
  };
}

function buildAutomationTemplatePayload(
  context: {
    client: Record<string, unknown> | null;
    deal: Record<string, unknown> | null;
    appointment: Record<string, unknown> | null;
    conversation: Record<string, unknown> | null;
  },
  payload: Record<string, unknown>,
  eventType: string,
) {
  const client = context.client || {};
  const deal = context.deal || {};
  const appointment = context.appointment || {};
  const conversation = context.conversation || {};
  const commercialContext = asRecord(deal.commercial_context);
  const appointmentMetadata = asRecord(appointment.metadata);
  const attributionSnapshot = mergeRecord(
    commercialContext.attribution,
    payload.tracking,
  );
  const stageCode = resolveBlueprintStageCode(
    payload.stage_code || deal.stage_code || client.current_stage_code,
    'novo_lead',
  );
  const appointmentStartAt = asString(payload.appointment_start_at) || asString(appointment.start_at);
  const effectiveOfferCode = asString(payload.offer_code) || asString(deal.next_offer_code);
  const closedProductCode = asString(payload.closed_product_code) || asString(deal.closed_product_code) || asString(deal.primary_offer_code);
  const landingPageUrl =
    asString(payload.landing_page_url) ||
    asString(commercialContext.landing_page_url) ||
    asString(appointmentMetadata.landing_page_url) ||
    asString(attributionSnapshot.landing_page_url);

  const rawLeadName =
    asString(payload.nome) ||
    asString(payload.nome_completo) ||
    asString(client.primary_contact_name) ||
    asString(client.company_name) ||
    'Cliente';
  const formattedFirstName = normalizeAutomationPersonFirstName(rawLeadName, 'Cliente');
  const formattedFullName = normalizeAutomationPersonFullName(rawLeadName, formattedFirstName);

  const basePayload = {
    client_id: asString(payload.client_id) || asString(client.id),
    deal_id: asString(payload.deal_id) || asString(deal.id),
    appointment_id: asString(payload.appointment_id) || asString(appointment.id),
    conversation_id: asString(payload.conversation_id) || asString(conversation.id),
    event_type: eventType,
    event_at: asString(payload.event_at) || nowIso(),
    appointment_start_at: appointmentStartAt,
    appointment_type: asString(payload.appointment_type) || asString(appointment.appointment_type),
    whatsapp_instance_id:
      asString(payload.whatsapp_instance_id) ||
      asString(conversation.whatsapp_instance_id) ||
      asString(appointmentMetadata.whatsapp_instance_id),
    nome: formattedFirstName,
    nome_completo: formattedFullName,
    empresa: asString(payload.empresa) || asString(client.company_name) || '',
    etapa: asString(payload.etapa) || humanizeToken(stageCode),
    stage_code: stageCode,
    crm_url: asString(payload.crm_url) || buildInternalCrmUrl(asString(client.id)),
    link_agendamento:
      asString(payload.link_agendamento) ||
      asString(payload.scheduling_link) ||
      asString(commercialContext.scheduling_link) ||
      asString(appointmentMetadata.scheduling_link) ||
      '',
    link_reuniao:
      asString(payload.link_reuniao) ||
      asString(payload.meeting_link) ||
      asString(appointmentMetadata.meeting_link) ||
      asString(commercialContext.meeting_link),
    landing_page_url: landingPageUrl,
    data_hora: asString(payload.data_hora) || formatPtBrDateTime(appointmentStartAt),
    hora: asString(payload.hora) || formatPtBrTime(appointmentStartAt),
    produto_fechado: asString(payload.produto_fechado) || humanizeToken(closedProductCode),
    closed_product_code: closedProductCode,
    offer_code: effectiveOfferCode,
    trial_ends_at: asString(payload.trial_ends_at) || asString(commercialContext.trial_ends_at),
    has_scheduled_call: asBoolean(
      payload.has_scheduled_call,
      Boolean(asString(appointment.id) && ['scheduled', 'confirmed'].includes(asString(appointment.status) || 'scheduled')),
    ),
    primary_phone: asString(payload.primary_phone) || asString(client.primary_phone),
    primary_email: asString(payload.primary_email) || asString(client.primary_email),
    commercial_context: commercialContext,
    appointment_metadata: appointmentMetadata,
  };

  return mergeAutomationTemplatePayload(
    basePayload,
    commercialContext,
    appointmentMetadata,
    attributionSnapshot,
    payload,
  );
}

async function cancelPendingAutomationRunsForEvent(
  serviceClient: ReturnType<typeof createClient>,
  eventType: string,
  payload: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const appointmentId = asString(payload.appointment_id);
  const dealId = asString(payload.deal_id);
  const conversationId = asString(payload.conversation_id);
  const clientId = asString(payload.client_id);

  if (!appointmentId && !dealId && !conversationId && !clientId) return 0;

  let query = schema
    .from('automation_runs')
    .select('id, automation_id, client_id, deal_id, appointment_id, conversation_id')
    .in('status', ['pending', 'processing'])
    .order('scheduled_at', { ascending: true })
    .limit(200);

  if (dealId) query = query.eq('deal_id', dealId);
  else if (appointmentId) query = query.eq('appointment_id', appointmentId);
  else if (conversationId) query = query.eq('conversation_id', conversationId);
  else if (clientId) query = query.eq('client_id', clientId);

  const { data: runs, error } = await query;
  if (error) throw { status: 500, code: 'automation_runs_query_failed', error };
  if (!runs || runs.length === 0) return 0;

  const automationIds = Array.from(new Set(runs.map((run) => asString(run.automation_id)).filter((id): id is string => Boolean(id))));
  if (automationIds.length === 0) return 0;

  const { data: rules, error: rulesError } = await schema
    .from('automation_rules')
    .select('id, cancel_on_event_types')
    .in('id', automationIds);

  if (rulesError) throw { status: 500, code: 'automation_rules_query_failed', error: rulesError };

  const cancelableRuleIds = new Set(
    (rules || [])
      .filter((rule) => normalizeTextArray(rule.cancel_on_event_types).includes(eventType))
      .map((rule) => String(rule.id)),
  );

  const cancelIds = runs
    .filter((run) => cancelableRuleIds.has(String(run.automation_id || '')))
    .map((run) => String(run.id));

  if (cancelIds.length === 0) return 0;

  const { error: cancelError } = await schema
    .from('automation_runs')
    .update({
      status: 'canceled',
      processed_at: nowIso(),
      result_payload: { canceled_by_event: eventType },
      updated_at: nowIso(),
    })
    .in('id', cancelIds);

  if (cancelError) throw { status: 500, code: 'automation_runs_cancel_failed', error: cancelError };
  return cancelIds.length;
}

async function queueAutomationEvent(
  serviceClient: ReturnType<typeof createClient>,
  eventType: string,
  payload: Record<string, unknown>,
  options: { processDueNow?: boolean } = {},
) {
  const schema = crmSchema(serviceClient);
  const context = await resolveAutomationContextEntities(serviceClient, payload);
  const eventPayload = buildAutomationTemplatePayload(context, payload, eventType);

  await cancelPendingAutomationRunsForEvent(serviceClient, eventType, eventPayload);

  const { data: rules, error } = await schema
    .from('automation_rules')
    .select('*')
    .eq('trigger_event', eventType)
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) throw { status: 500, code: 'automation_rules_query_failed', error };

  const queuedRunIds: string[] = [];
  const dueRunIds: string[] = [];
  const skippedAutomationKeys: string[] = [];
  const skippedRunIds: string[] = [];

  for (const rule of rules || []) {
    if (!automationConditionMatches(asRecord(rule.condition), eventPayload)) {
      skippedAutomationKeys.push(String(rule.automation_key || ''));
      continue;
    }

    const scheduleDecision = resolveAutomationScheduleDecision(rule, eventPayload);
    const eventKey = buildAutomationEventKey(eventType, {
      ...eventPayload,
      anchor_key: asString(payload.anchor_key) || asString(eventPayload.offer_code) || asString(rule.automation_key),
    });
    const dedupeKey = `${asString(rule.automation_key) || String(rule.id)}:${eventKey}`;
    const templateBody = renderAutomationTemplate(asString(rule.template), eventPayload);
    const runPayload = mergeRecord(eventPayload, {
      automation_name: asString(rule.name),
      automation_key: asString(rule.automation_key),
      template_body: templateBody,
      rule_metadata: asRecord(rule.metadata),
      event_key: eventKey,
      ...(scheduleDecision.skipReason ? { skip_reason: scheduleDecision.skipReason } : {}),
    });

    if (scheduleDecision.skipReason) {
      const skippedAt = nowIso();
      const { data: skippedRun, error: skippedRunError } = await schema
        .from('automation_runs')
        .insert({
          automation_id: rule.id,
          automation_key: rule.automation_key,
          client_id: asString(eventPayload.client_id),
          deal_id: asString(eventPayload.deal_id),
          appointment_id: asString(eventPayload.appointment_id),
          conversation_id: asString(eventPayload.conversation_id),
          trigger_event: eventType,
          channel: rule.channel,
          status: 'skipped',
          scheduled_at: skippedAt,
          processed_at: skippedAt,
          dedupe_key: dedupeKey,
          payload: runPayload,
          result_payload: {
            skip_reason: scheduleDecision.skipReason,
            event_key: eventKey,
          },
        })
        .select('id')
        .single();

      if (skippedRunError) {
        if (String((skippedRunError as { code?: unknown }).code || '') !== '23505') {
          throw { status: 500, code: 'automation_run_insert_failed', error: skippedRunError };
        }
      } else if (skippedRun?.id) {
        skippedRunIds.push(String(skippedRun.id));
      }

      skippedAutomationKeys.push(`${String(rule.automation_key || rule.id)}:${scheduleDecision.skipReason}`);
      await schema
        .from('automation_rules')
        .update({ last_run_at: skippedAt, last_run_status: 'skipped', updated_at: skippedAt })
        .eq('id', rule.id);
      continue;
    }

    const scheduledAt = scheduleDecision.scheduledAt || nowIso();

    const { data: run, error: runError } = await schema
      .from('automation_runs')
      .insert({
        automation_id: rule.id,
        automation_key: rule.automation_key,
        client_id: asString(eventPayload.client_id),
        deal_id: asString(eventPayload.deal_id),
        appointment_id: asString(eventPayload.appointment_id),
        conversation_id: asString(eventPayload.conversation_id),
        trigger_event: eventType,
        channel: rule.channel,
        scheduled_at: scheduledAt,
        dedupe_key: dedupeKey,
        payload: runPayload,
      })
      .select('*')
      .single();

    if (runError) {
      if (String((runError as { code?: unknown }).code || '') === '23505') {
        skippedAutomationKeys.push(String(rule.automation_key || ''));
        continue;
      }
      throw { status: 500, code: 'automation_run_insert_failed', error: runError };
    }

    queuedRunIds.push(String(run.id));
    await schema
      .from('automation_rules')
      .update({ last_run_at: nowIso(), last_run_status: 'pending', updated_at: nowIso() })
      .eq('id', rule.id);

    if (asString(eventPayload.deal_id)) {
      await schema
        .from('deals')
        .update({ last_automation_key: asString(rule.automation_key), updated_at: nowIso() })
        .eq('id', asString(eventPayload.deal_id));
    }

    if (scheduleDecision.dueNow || new Date(scheduledAt).getTime() <= Date.now()) {
      dueRunIds.push(String(run.id));
    }
  }

  const processed = dueRunIds.length > 0 && options.processDueNow !== false
    ? await processAutomationRunsWithOptions(serviceClient, { runIds: dueRunIds, limit: dueRunIds.length })
    : null;

  return {
    queued_run_ids: queuedRunIds,
    skipped_run_ids: skippedRunIds,
    skipped_automation_keys: skippedAutomationKeys,
    processed,
  };
}

function getEvolutionEnv() {
  const baseUrl = String(Deno.env.get('EVOLUTION_API_URL') || '').trim().replace(/\/+$/, '');
  const apiKey = String(Deno.env.get('EVOLUTION_API_KEY') || '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('missing_evolution_env');
  }
  return { baseUrl, apiKey };
}

function resolveEvolutionRequestConfig() {
  const timeoutMs = clamp(asNumber(Deno.env.get('EVOLUTION_REQUEST_TIMEOUT_MS'), 20_000), 1_000, 60_000);
  const maxRetries = clamp(asNumber(Deno.env.get('EVOLUTION_REQUEST_MAX_RETRIES'), 2), 0, 5);
  const baseBackoffMs = clamp(asNumber(Deno.env.get('EVOLUTION_REQUEST_BACKOFF_MS'), 350), 100, 10_000);
  return { timeoutMs, maxRetries, baseBackoffMs };
}

function isRetryableEvolutionStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isRetryableEvolutionNetworkError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes('fetch')
    || message.includes('network')
    || message.includes('connection')
    || message.includes('timed out')
    || message.includes('econnreset')
    || message.includes('econnrefused')
    || message.includes('enotfound')
  );
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeInternalCrmMediaVariant(value: unknown): 'standard' | 'gif' | 'sticker' | 'voice_note' {
  const normalized = asString(value)?.toLowerCase();
  if (normalized === 'gif') return 'gif';
  if (normalized === 'sticker') return 'sticker';
  if (normalized === 'voice_note') return 'voice_note';
  return 'standard';
}

function buildInternalCrmAttachmentPlaceholder(messageType: unknown, metadata?: unknown): string {
  const normalizedType = asString(messageType)?.toLowerCase() || 'text';
  const mediaVariant = normalizeInternalCrmMediaVariant(asRecord(metadata).media_variant);
  if (mediaVariant === 'sticker') return 'Sticker recebido';
  if (mediaVariant === 'gif') return 'GIF recebido';
  if (normalizedType === 'image') return 'Imagem recebida';
  if (normalizedType === 'video') return 'Vídeo recebido';
  if (normalizedType === 'audio') return 'Áudio recebido';
  if (normalizedType === 'document') return 'Documento recebido';
  return '';
}

function buildInternalCrmMessagePreview(messageType: unknown, body: unknown, metadata?: unknown): string {
  const normalizedType = asString(messageType)?.toLowerCase() || 'text';
  const trimmedBody = asString(body, 1_000) || '';
  const placeholder = buildInternalCrmAttachmentPlaceholder(normalizedType, metadata);

  if (!['image', 'video', 'audio', 'document'].includes(normalizedType)) {
    return trimmedBody;
  }

  if (!trimmedBody) {
    return placeholder;
  }

  if (normalizedType === 'audio' && trimmedBody.startsWith('🎤 ')) {
    return trimmedBody;
  }

  if (trimmedBody === placeholder) {
    return placeholder;
  }

  return `${placeholder}: ${trimmedBody}`.trim();
}

function normalizeInternalCrmNameToken(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isInternalCrmPhoneLikeName(value: unknown, phone: string): boolean {
  const digits = normalizePhone(value);
  return Boolean(digits) && digits === phone;
}

function isInternalCrmPlaceholderName(value: unknown, phone: string, instanceDisplayName?: string | null): boolean {
  const normalized = normalizeInternalCrmNameToken(value);
  if (!normalized) return true;
  if (isInternalCrmPhoneLikeName(value, phone)) return true;

  const genericTokens = new Set([
    'cliente',
    'contato',
    'contato principal',
    'lead',
    'lead whatsapp',
    'crm interno',
    'sem nome',
  ]);
  if (genericTokens.has(normalized)) return true;
  if (normalized.startsWith('contato ') && isInternalCrmPhoneLikeName(normalized.replace(/^contato\s+/, ''), phone)) return true;

  const instanceName = normalizeInternalCrmNameToken(instanceDisplayName);
  return Boolean(instanceName) && normalized === instanceName;
}

function shouldPromoteInternalCrmInboundName(
  currentValue: unknown,
  nextValue: unknown,
  phone: string,
  instanceDisplayName?: string | null,
): boolean {
  const nextName = normalizeInternalCrmNameToken(nextValue);
  if (!nextName) return false;

  const currentName = normalizeInternalCrmNameToken(currentValue);
  if (currentName === nextName) return false;
  if (!currentName) return true;

  return isInternalCrmPlaceholderName(currentValue, phone, instanceDisplayName);
}

async function reconcileInternalCrmInboundIdentity(
  schema: ReturnType<typeof crmSchema>,
  input: {
    client: Record<string, unknown>;
    contact: Record<string, unknown> | null;
    inboundDisplayName: string | null;
    phone: string;
    instanceDisplayName?: string | null;
  },
) {
  const inboundDisplayName = asString(input.inboundDisplayName);
  if (!inboundDisplayName) {
    return {
      client: input.client,
      contact: input.contact,
    };
  }

  let nextClient = input.client;
  let nextContact = input.contact;

  const clientUpdatePayload: Record<string, unknown> = {};
  if (shouldPromoteInternalCrmInboundName(input.client.primary_contact_name, inboundDisplayName, input.phone, input.instanceDisplayName)) {
    clientUpdatePayload.primary_contact_name = inboundDisplayName;
  }
  if (shouldPromoteInternalCrmInboundName(input.client.company_name, inboundDisplayName, input.phone, input.instanceDisplayName)) {
    clientUpdatePayload.company_name = inboundDisplayName;
  }

  if (Object.keys(clientUpdatePayload).length > 0) {
    clientUpdatePayload.updated_at = nowIso();
    const { data: updatedClient } = await schema
      .from('clients')
      .update(clientUpdatePayload)
      .eq('id', asString(input.client.id))
      .select('*')
      .maybeSingle();

    if (updatedClient?.id) {
      nextClient = updatedClient as Record<string, unknown>;
    }
  }

  if (nextContact?.id && shouldPromoteInternalCrmInboundName(nextContact.name, inboundDisplayName, input.phone, input.instanceDisplayName)) {
    const { data: updatedContact } = await schema
      .from('client_contacts')
      .update({
        name: inboundDisplayName,
        updated_at: nowIso(),
      })
      .eq('id', asString(nextContact.id))
      .select('*')
      .maybeSingle();

    if (updatedContact?.id) {
      nextContact = updatedContact as Record<string, unknown>;
    }
  }

  return {
    client: nextClient,
    contact: nextContact,
  };
}

async function evolutionRequest(endpoint: string, options: RequestInit = {}) {
  const { baseUrl, apiKey } = getEvolutionEnv();
  const { timeoutMs, maxRetries, baseBackoffMs } = resolveEvolutionRequestConfig();

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const abortController = new AbortController();
    const timeoutHandle = setTimeout(() => abortController.abort(), timeoutMs);

    try {
      const headers = new Headers(options.headers);
      headers.set('Content-Type', 'application/json');
      headers.set('apikey', apiKey);

      const response = await fetch(`${baseUrl}${endpoint}`, {
        ...options,
        headers,
        signal: abortController.signal,
      });

      const payload = await response.json().catch(() => null);
      if (response.ok) {
        return payload;
      }

      const errorMessage = `evolution_request_failed:${response.status}:${JSON.stringify(payload)}`;
      if (attempt < maxRetries && isRetryableEvolutionStatus(response.status)) {
        console.warn('[internal-crm-api] evolution_request_retry_status', {
          endpoint,
          status: response.status,
          attempt: attempt + 1,
          maxRetries,
        });
        await wait(baseBackoffMs * (2 ** attempt));
        continue;
      }

      throw new Error(errorMessage);
    } catch (error) {
      if (attempt < maxRetries && isRetryableEvolutionNetworkError(error)) {
        console.warn('[internal-crm-api] evolution_request_retry_network', {
          endpoint,
          reason: error instanceof Error ? error.message : String(error),
          attempt: attempt + 1,
          maxRetries,
        });
        await wait(baseBackoffMs * (2 ** attempt));
        continue;
      }

      if (isAbortError(error)) {
        throw new Error(`evolution_request_timeout:${timeoutMs}`);
      }

      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  throw new Error('evolution_request_exhausted_retries');
}

function buildInternalWebhookHeaders() {
  const internalApiKey = String(Deno.env.get('EDGE_INTERNAL_API_KEY') || '').trim();
  return internalApiKey ? { 'x-internal-api-key': internalApiKey } : {};
}

function resolveInternalWebhookUrl() {
  const { supabaseUrl } = getSupabaseEnv();
  return `${supabaseUrl.replace(/\/$/, '')}/functions/v1/internal-crm-api?action=webhook_inbound`;
}

async function invokeInternalEdgeFunction(functionName: string, payload: Record<string, unknown>) {
  const { supabaseUrl, supabaseServiceRoleKey } = getSupabaseEnv();
  const internalApiKey = String(Deno.env.get('EDGE_INTERNAL_API_KEY') || '').trim();

  const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/functions/v1/${functionName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: supabaseServiceRoleKey,
      Authorization: `Bearer ${supabaseServiceRoleKey}`,
      ...(internalApiKey ? { 'x-internal-api-key': internalApiKey } : {}),
    },
    body: JSON.stringify(payload),
  });

  const responsePayload = await response.json().catch(() => null);
  if (!response.ok) {
    throw {
      status: 502,
      code: 'internal_edge_function_failed',
      details: responsePayload,
    };
  }

  if (isRecord(responsePayload) && responsePayload.ok === false) {
    throw {
      status: 502,
      code: 'internal_edge_function_failed',
      details: responsePayload,
    };
  }

  return isRecord(responsePayload) ? responsePayload : { ok: true };
}

function waitForBackgroundTask(task: Promise<unknown>) {
  const runtime = asRecord((globalThis as unknown as Record<string, unknown>).EdgeRuntime);
  const waitUntil = runtime.waitUntil;
  if (typeof waitUntil === 'function') {
    waitUntil.call(runtime, task);
    return;
  }

  void task;
}

function enqueueInternalEdgeFunction(functionName: string, payload: Record<string, unknown>, onError?: (error: unknown) => Promise<void>) {
  const task = invokeInternalEdgeFunction(functionName, payload).catch(async (error) => {
    if (onError) {
      await onError(error);
    }
  });

  waitForBackgroundTask(task);
}

type GoogleCalendarConnection = {
  user_id: string;
  account_email: string | null;
  account_name: string | null;
  access_token: string;
  refresh_token: string | null;
  token_expires_at: string | null;
  scope: string | null;
  calendar_id: string;
  connected_at: string | null;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function safeAsOrigin(value: string | null, fallbackOrigin: string): string {
  if (!value) return fallbackOrigin;
  try {
    return new URL(value).origin;
  } catch {
    return fallbackOrigin;
  }
}

function resolveGoogleProviderConfigRecord(input: unknown): Record<string, unknown> {
  if (Array.isArray(input)) {
    const first = input.find((entry) => isRecord(entry));
    return isRecord(first) ? first : {};
  }

  return isRecord(input) ? input : {};
}

async function resolveGoogleOAuthConfig(serviceClient: ReturnType<typeof createClient>) {
  const envClientId = asString(Deno.env.get('GOOGLE_CLIENT_ID')) || asString(Deno.env.get('GOOGLE_ADS_CLIENT_ID'));
  const envClientSecret =
    asString(Deno.env.get('GOOGLE_CLIENT_SECRET')) || asString(Deno.env.get('GOOGLE_ADS_CLIENT_SECRET'));

  if (envClientId && envClientSecret) {
    return {
      clientId: envClientId,
      clientSecret: envClientSecret,
    };
  }

  const { data, error } = await serviceClient.rpc('get_provider_config', { p_provider: 'google' });
  if (error) {
    throw { status: 500, code: 'google_oauth_config_failed', error };
  }

  const config = resolveGoogleProviderConfigRecord(data);
  const clientId = envClientId || asString(config.client_id) || asString(config.app_id);
  const clientSecret = envClientSecret || asString(config.client_secret) || asString(config.app_secret);

  if (!clientId || !clientSecret) {
    throw { status: 500, code: 'google_oauth_config_missing' };
  }

  return { clientId, clientSecret };
}

function normalizeGoogleCalendarConnection(row: Record<string, unknown>): GoogleCalendarConnection {
  return {
    user_id: String(row.user_id || ''),
    account_email: asString(row.account_email),
    account_name: asString(row.account_name),
    access_token: asString(row.access_token) || '',
    refresh_token: asString(row.refresh_token),
    token_expires_at: asString(row.token_expires_at),
    scope: asString(row.scope),
    calendar_id: asString(row.calendar_id) || 'primary',
    connected_at: asString(row.connected_at),
  };
}

async function getGoogleCalendarConnection(
  serviceClient: ReturnType<typeof createClient>,
  userId: string,
): Promise<GoogleCalendarConnection | null> {
  const { data, error } = await crmSchema(serviceClient)
    .from('google_calendar_connections')
    .select('user_id, account_email, account_name, access_token, refresh_token, token_expires_at, scope, calendar_id, connected_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw { status: 500, code: 'google_calendar_connection_query_failed', error };
  }

  if (!isRecord(data)) return null;
  return normalizeGoogleCalendarConnection(data);
}

async function refreshGoogleCalendarAccessToken(
  serviceClient: ReturnType<typeof createClient>,
  connection: GoogleCalendarConnection,
): Promise<GoogleCalendarConnection> {
  const now = Date.now();
  const expiresAt = connection.token_expires_at ? new Date(connection.token_expires_at).getTime() : 0;
  if (connection.access_token && expiresAt > now + 120_000) {
    return connection;
  }

  if (!connection.refresh_token) {
    throw { status: 409, code: 'google_calendar_reauth_required' };
  }

  const { clientId, clientSecret } = await resolveGoogleOAuthConfig(serviceClient);
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: connection.refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  const tokenPayload = await tokenResponse.json().catch(() => ({}));
  const refreshedAccessToken = isRecord(tokenPayload) ? asString(tokenPayload.access_token) : null;
  if (!tokenResponse.ok || !refreshedAccessToken) {
    throw {
      status: 502,
      code: 'google_calendar_token_refresh_failed',
      details: tokenPayload,
    };
  }

  const refreshedRefreshToken = isRecord(tokenPayload) ? asString(tokenPayload.refresh_token) : null;
  const expiresInSeconds = isRecord(tokenPayload) ? clamp(asNumber(tokenPayload.expires_in, 3600), 60, 86_400) : 3600;
  const nextExpiresAtIso = new Date(Date.now() + expiresInSeconds * 1000).toISOString();

  const { data, error } = await crmSchema(serviceClient)
    .from('google_calendar_connections')
    .update({
      access_token: refreshedAccessToken,
      refresh_token: refreshedRefreshToken || connection.refresh_token,
      token_expires_at: nextExpiresAtIso,
      scope: isRecord(tokenPayload) ? asString(tokenPayload.scope) || connection.scope : connection.scope,
      updated_at: nowIso(),
    })
    .eq('user_id', connection.user_id)
    .select('user_id, account_email, account_name, access_token, refresh_token, token_expires_at, scope, calendar_id, connected_at')
    .single();

  if (error || !isRecord(data)) {
    throw { status: 500, code: 'google_calendar_connection_update_failed', error };
  }

  return normalizeGoogleCalendarConnection(data);
}

async function googleCalendarRequest(
  accessToken: string,
  path: string,
  options: RequestInit = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw {
      status: 502,
      code: 'google_calendar_request_failed',
      details: payload,
    };
  }

  return isRecord(payload) ? payload : {};
}

function mapGoogleEventStatusToAppointmentStatus(
  googleStatus: string,
  endAtIso: string | null,
): 'scheduled' | 'confirmed' | 'done' | 'canceled' | 'no_show' {
  if (googleStatus === 'cancelled') return 'canceled';
  if (endAtIso) {
    const parsedEnd = new Date(endAtIso);
    if (!Number.isNaN(parsedEnd.getTime()) && parsedEnd.getTime() < Date.now()) {
      return 'done';
    }
  }
  return googleStatus === 'confirmed' ? 'confirmed' : 'scheduled';
}

function buildGoogleEventDescription(
  appointment: Record<string, unknown>,
  client: Record<string, unknown> | null,
): string {
  const chunks: string[] = [];
  const clientName = asString(client?.company_name) || asString(appointment.client_company_name);
  const contactName = asString(client?.primary_contact_name);
  const contactEmail = asString(client?.primary_email);
  const notes = asString(appointment.notes);

  if (clientName) chunks.push(`Cliente: ${clientName}`);
  if (contactName) chunks.push(`Contato: ${contactName}`);
  if (contactEmail) chunks.push(`Email: ${contactEmail}`);
  if (notes) chunks.push(`\nNotas internas:\n${notes}`);

  return chunks.join('\n').trim();
}

function extractInternalQrCodeFromRecord(source: Record<string, unknown>): string | null {
  const qrcode = source.qrcode;
  const qrCode = source.qrCode;

  return (
    asString(source.qr_code_base64) ||
    asString(source.base64) ||
    asString(source.qr_code) ||
    asString(source.code) ||
    (isRecord(qrcode) ? asString(qrcode.base64) || asString(qrcode.code) : asString(qrcode)) ||
    (isRecord(qrCode) ? asString(qrCode.base64) || asString(qrCode.code) : asString(qrCode))
  );
}

function extractInternalInstanceQrCode(payload: unknown): string | null {
  const source = asRecord(payload);
  const nested = asRecord(source.data);
  const nestedDeep = asRecord(nested.data);

  return (
    extractInternalQrCodeFromRecord(source) ||
    extractInternalQrCodeFromRecord(nested) ||
    extractInternalQrCodeFromRecord(nestedDeep)
  );
}

function extractInternalInstanceState(payload: unknown): string | null {
  const source = asRecord(payload);
  const nested = asRecord(source.data);
  const nestedDeep = asRecord(nested.data);

  return (
    asString(source.state) ||
    asString(asRecord(source.instance).state) ||
    asString(nested.state) ||
    asString(asRecord(nested.instance).state) ||
    asString(nestedDeep.state) ||
    asString(asRecord(nestedDeep.instance).state)
  );
}

function normalizeInternalCrmInstanceStatus(state: string | null | undefined): 'connected' | 'disconnected' | 'connecting' | 'error' {
  const normalized = String(state || '').trim().toLowerCase();
  if (normalized === 'open' || normalized === 'connected') return 'connected';
  if (normalized === 'connecting') return 'connecting';
  if (normalized === 'error' || normalized === 'failed') return 'error';
  return 'disconnected';
}

function extractInternalInstancePhoneNumberFromRecord(source: Record<string, unknown>): string | null {
  const instance = asRecord(source.instance);
  const wid = asRecord(source.wid);
  const instanceWid = asRecord(instance.wid);

  const rawPhone =
    asString(wid.user) ||
    asString(source.number) ||
    asString(instanceWid.user) ||
    asString(instance.wuid);

  return rawPhone ? rawPhone.replace('@s.whatsapp.net', '').trim() : null;
}

function extractInternalInstancePhoneNumber(payload: unknown): string | null {
  const source = asRecord(payload);
  const nested = asRecord(source.data);
  const nestedDeep = asRecord(nested.data);

  return (
    extractInternalInstancePhoneNumberFromRecord(source) ||
    extractInternalInstancePhoneNumberFromRecord(nested) ||
    extractInternalInstancePhoneNumberFromRecord(nestedDeep)
  );
}

function isEvolutionInstanceMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  const normalized = message.toLowerCase();
  return normalized.includes('404') || normalized.includes('not found') || normalized.includes('does not exist');
}

async function ensureInternalCrmInstanceWebhook(instanceName: string) {
  await evolutionRequest(`/webhook/set/${instanceName}`, {
    method: 'POST',
    body: JSON.stringify({
      webhook: {
        url: resolveInternalWebhookUrl(),
        enabled: true,
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'SEND_MESSAGE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
        headers: buildInternalWebhookHeaders(),
      },
    }),
  });
}

async function listInstances(serviceClient: ReturnType<typeof createClient>) {
  const { data, error } = await crmSchema(serviceClient)
    .from('whatsapp_instances')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) throw { status: 500, code: 'instances_query_failed', error };
  return data || [];
}

async function upsertInstance(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const instanceId = asString(payload.instance_id);
  const rawInstanceName = asString(payload.instance_name);
  const displayName = asString(payload.display_name);
  const before = instanceId
    ? (await crmSchema(serviceClient).from('whatsapp_instances').select('*').eq('id', instanceId).maybeSingle()).data
    : null;

  const resolvedInstanceName = rawInstanceName || asString(before?.instance_name);
  const resolvedDisplayName = displayName || asString(before?.display_name);
  if (!resolvedInstanceName || !resolvedDisplayName) throw { status: 400, code: 'invalid_payload' };

  const instanceName = resolvedInstanceName.startsWith('sz_internal_')
    ? resolvedInstanceName
    : `sz_internal_${resolvedInstanceName}`;
  const nextMetadata = {
    ...asRecord(before?.metadata),
    ...(isRecord(payload.metadata) ? payload.metadata : {}),
  };
  const explicitColor = asString(payload.color);
  if (explicitColor) {
    nextMetadata.color = explicitColor;
  }

  const hasAiEnabled = Object.prototype.hasOwnProperty.call(payload, 'ai_enabled');
  const hasAssistantIdentityName = Object.prototype.hasOwnProperty.call(payload, 'assistant_identity_name');
  const hasAssistantPromptOverride = Object.prototype.hasOwnProperty.call(payload, 'assistant_prompt_override');
  const nextOwnerUserId = asString(payload.owner_user_id) || asString(before?.owner_user_id) || identity.user_id;
  const nextLinkedPublicOrgId = asString(payload.linked_public_org_id) || asString(before?.linked_public_org_id);

  const { data, error } = await crmSchema(serviceClient)
    .from('whatsapp_instances')
    .upsert({
      id: instanceId || undefined,
      instance_name: instanceName,
      display_name: resolvedDisplayName,
      ai_enabled: hasAiEnabled ? asBoolean(payload.ai_enabled, false) : asBoolean(before?.ai_enabled, false),
      assistant_identity_name: hasAssistantIdentityName
        ? asString(payload.assistant_identity_name)
        : asString(before?.assistant_identity_name),
      assistant_prompt_override: hasAssistantPromptOverride
        ? asString(payload.assistant_prompt_override)
        : asString(before?.assistant_prompt_override),
      owner_user_id: nextOwnerUserId,
      linked_public_org_id: nextLinkedPublicOrgId,
      metadata: nextMetadata,
    })
    .select('*')
    .single();

  if (error || !data?.id) throw { status: 500, code: 'instance_upsert_failed', error };

  await writeAuditLog(serviceClient, identity, 'upsert_instance', req, {
    target_type: 'whatsapp_instance',
    target_id: String(data.id),
    before,
    after: data,
  });

  return { ok: true, instance: data };
}

async function connectInstance(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const instanceId = asString(payload.instance_id);
  if (!instanceId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: instance, error } = await schema.from('whatsapp_instances').select('*').eq('id', instanceId).maybeSingle();
  if (error) throw { status: 500, code: 'instance_query_failed', error };
  if (!instance?.id) throw { status: 404, code: 'not_found' };

  const createPayload = await evolutionRequest('/instance/create', {
    method: 'POST',
    body: JSON.stringify({
      instanceName: instance.instance_name,
      qrcode: true,
      integration: 'WHATSAPP-BAILEYS',
    }),
  }).catch(() => null);

  const qrPayload = await evolutionRequest(`/instance/connect/${instance.instance_name}`, { method: 'GET' }).catch(() => null);
  await ensureInternalCrmInstanceWebhook(instance.instance_name).catch(() => null);

  const statusPayload = await evolutionRequest(`/instance/connectionState/${instance.instance_name}`, {
    method: 'GET',
  }).catch(() => null);

  const qrCode =
    extractInternalInstanceQrCode(qrPayload) ||
    extractInternalInstanceQrCode(createPayload) ||
    extractInternalInstanceQrCode(statusPayload) ||
    asString(instance.qr_code_base64);
  const resolvedStatus = normalizeInternalCrmInstanceStatus(
    extractInternalInstanceState(statusPayload) ||
    extractInternalInstanceState(qrPayload) ||
    extractInternalInstanceState(createPayload),
  );
  const nextStatus = resolvedStatus === 'disconnected' && qrCode ? 'connecting' : resolvedStatus;
  const phoneNumber = nextStatus === 'connected' ? extractInternalInstancePhoneNumber(statusPayload) : null;

  const { data, error: updateError } = await schema
    .from('whatsapp_instances')
    .update({
      status: nextStatus,
      phone_number: phoneNumber,
      qr_code_base64: nextStatus === 'connected' ? null : qrCode,
      webhook_url: resolveInternalWebhookUrl(),
      updated_at: nowIso(),
    })
    .eq('id', instanceId)
    .select('*')
    .single();

  if (updateError) throw { status: 500, code: 'instance_connect_failed', error: updateError };

  await writeAuditLog(serviceClient, identity, 'connect_instance', req, {
    target_type: 'whatsapp_instance',
    target_id: instanceId,
    after: data,
  });

  return { ok: true, instance: data, qr_code_base64: qrCode };
}

async function getInstanceStatus(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const instanceId = asString(payload.instance_id);
  if (!instanceId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: instance, error } = await schema.from('whatsapp_instances').select('*').eq('id', instanceId).maybeSingle();
  if (error) throw { status: 500, code: 'instance_query_failed', error };
  if (!instance?.id) throw { status: 404, code: 'not_found' };

  let statusPayload: unknown;
  try {
    statusPayload = await evolutionRequest(`/instance/connectionState/${instance.instance_name}`, { method: 'GET' });
  } catch (statusError) {
    if (!isEvolutionInstanceMissing(statusError)) {
      throw { status: 500, code: 'instance_status_failed', error: statusError };
    }

    const { data: disconnectedInstance, error: disconnectedError } = await schema
      .from('whatsapp_instances')
      .update({
        status: 'disconnected',
        phone_number: null,
        qr_code_base64: null,
        updated_at: nowIso(),
      })
      .eq('id', instanceId)
      .select('*')
      .single();

    if (disconnectedError || !disconnectedInstance?.id) {
      throw { status: 500, code: 'instance_status_failed', error: disconnectedError };
    }

    return { ok: true, instance: disconnectedInstance, status: 'disconnected' };
  }

  const extractedQrCode = extractInternalInstanceQrCode(statusPayload) || asString(instance.qr_code_base64);
  const resolvedStatus = normalizeInternalCrmInstanceStatus(extractInternalInstanceState(statusPayload));
  const nextStatus = resolvedStatus === 'disconnected' && extractedQrCode ? 'connecting' : resolvedStatus;
  if (nextStatus === 'connected') {
    await ensureInternalCrmInstanceWebhook(instance.instance_name).catch(() => null);
  }

  const nextPhoneNumber = nextStatus === 'connected' ? extractInternalInstancePhoneNumber(statusPayload) : null;
  const nextQrCode = nextStatus === 'connected' ? null : extractedQrCode;

  const { data: updatedInstance, error: updateError } = await schema
    .from('whatsapp_instances')
    .update({
      status: nextStatus,
      phone_number: nextPhoneNumber,
      qr_code_base64: nextQrCode,
      webhook_url: asString(instance.webhook_url) || resolveInternalWebhookUrl(),
      updated_at: nowIso(),
    })
    .eq('id', instanceId)
    .select('*')
    .single();

  if (updateError || !updatedInstance?.id) {
    throw { status: 500, code: 'instance_status_failed', error: updateError };
  }

  return { ok: true, instance: updatedInstance, status: nextStatus };
}

async function disconnectInstance(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const instanceId = asString(payload.instance_id);
  if (!instanceId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: instance, error } = await schema.from('whatsapp_instances').select('*').eq('id', instanceId).maybeSingle();
  if (error) throw { status: 500, code: 'instance_query_failed', error };
  if (!instance?.id) throw { status: 404, code: 'not_found' };

  await evolutionRequest(`/instance/logout/${instance.instance_name}`, { method: 'DELETE' });

  const { data, error: updateError } = await schema
    .from('whatsapp_instances')
    .update({
      status: 'disconnected',
      phone_number: null,
      qr_code_base64: null,
      updated_at: nowIso(),
    })
    .eq('id', instanceId)
    .select('*')
    .single();

  if (updateError || !data?.id) throw { status: 500, code: 'instance_disconnect_failed', error: updateError };

  await writeAuditLog(serviceClient, identity, 'disconnect_instance', req, {
    target_type: 'whatsapp_instance',
    target_id: instanceId,
    before: instance,
    after: data,
  });

  return { ok: true, instance: data };
}

async function deleteInstance(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const instanceId = asString(payload.instance_id);
  if (!instanceId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: instance, error } = await schema.from('whatsapp_instances').select('*').eq('id', instanceId).maybeSingle();
  if (error) throw { status: 500, code: 'instance_query_failed', error };
  if (!instance?.id) throw { status: 404, code: 'not_found' };

  await evolutionRequest(`/instance/logout/${instance.instance_name}`, { method: 'DELETE' });
  await evolutionRequest(`/instance/delete/${instance.instance_name}`, { method: 'DELETE' });

  const { data: deletedInstance, error: deleteError } = await schema
    .from('whatsapp_instances')
    .delete()
    .eq('id', instanceId)
    .select('*')
    .single();

  if (deleteError || !deletedInstance?.id) throw { status: 500, code: 'instance_delete_failed', error: deleteError };

  await writeAuditLog(serviceClient, identity, 'delete_instance', req, {
    target_type: 'whatsapp_instance',
    target_id: instanceId,
    before: instance,
    after: { deleted: true, instance_id: instanceId },
  });

  return { ok: true, deleted_id: instanceId };
}

async function listConversations(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  let query = schema
    .from('conversations')
    .select('*')
    .is('merged_into_conversation_id', null)
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .order('updated_at', { ascending: false });

  const status = asString(payload.status);
  if (status) query = query.eq('status', status);
  const assignedToUserId = asString(payload.assigned_to_user_id);
  if (assignedToUserId) query = query.eq('assigned_to_user_id', assignedToUserId);

  const { data, error } = await query.limit(200);
  if (error) throw { status: 500, code: 'conversations_query_failed', error };

  const rows = data || [];
  if (rows.length === 0) return [];
  const clientIds = rows.map((row) => row.client_id).filter(Boolean);
  const conversationIds = rows.map((row) => String(row.id)).filter(Boolean);

  const [{ data: clients }, { data: unreadMessages, error: unreadError }, { data: openDeals }] = await Promise.all([
    schema
      .from('clients')
      .select('id, company_name, primary_contact_name, primary_phone, primary_email, current_stage_code, lifecycle_status, source_channel, next_action, next_action_at')
      .in('id', clientIds),
    conversationIds.length > 0
      ? schema
          .from('messages')
          .select('conversation_id')
          .in('conversation_id', conversationIds)
          .eq('direction', 'inbound')
          .is('read_at', null)
      : Promise.resolve({ data: [], error: null }),
    clientIds.length > 0
      ? schema
          .from('deals')
          .select('id, client_id, stage_code, status, updated_at')
          .in('client_id', clientIds)
          .eq('status', 'open')
          .order('updated_at', { ascending: false })
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (unreadError) throw { status: 500, code: 'conversation_unread_query_failed', error: unreadError };

  const clientMap = new Map<string, Record<string, unknown>>();
  for (const client of clients || []) clientMap.set(String(client.id), client);
  const unreadCountByConversationId = new Map<string, number>();
  for (const unreadMessage of unreadMessages || []) {
    const conversationId = String(unreadMessage.conversation_id || '');
    if (!conversationId) continue;
    unreadCountByConversationId.set(conversationId, (unreadCountByConversationId.get(conversationId) || 0) + 1);
  }
  const primaryOpenDealByClientId = new Map<string, Record<string, unknown>>();
  for (const deal of openDeals || []) {
    const clientId = asString(deal.client_id);
    if (!clientId || primaryOpenDealByClientId.has(clientId)) continue;
    primaryOpenDealByClientId.set(clientId, deal as Record<string, unknown>);
  }

  return rows.map((row) => {
    const client = clientMap.get(String(row.client_id || ''));
    const primaryOpenDeal = primaryOpenDealByClientId.get(String(row.client_id || ''));
    const stageCode = asString(primaryOpenDeal?.stage_code) || asString(client?.current_stage_code) || 'novo_lead';
    return {
      ...row,
      client_company_name: asString(client?.company_name),
      primary_contact_name: asString(client?.primary_contact_name),
      primary_phone: asString(client?.primary_phone),
      primary_email: asString(client?.primary_email),
      current_stage_code: stageCode,
      stage_label: resolveBlueprintStageLabel(stageCode),
      stage_color: resolveBlueprintStageColor(stageCode),
      primary_open_deal_id: asString(primaryOpenDeal?.id),
      primary_open_deal_stage_code: asString(primaryOpenDeal?.stage_code),
      lifecycle_status: asString(client?.lifecycle_status),
      source_channel: asString(client?.source_channel),
      next_action: asString(client?.next_action),
      next_action_at: asString(client?.next_action_at),
      unread_count: unreadCountByConversationId.get(String(row.id || '')) || 0,
    };
  });
}

async function getConversationDetail(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const conversationId = asString(payload.conversation_id);
  if (!conversationId) throw { status: 400, code: 'invalid_payload' };
  const schema = crmSchema(serviceClient);

  const { data: conversation, error: conversationError } = await schema.from('conversations').select('*').eq('id', conversationId).maybeSingle();
  if (conversationError) throw { status: 500, code: 'conversation_query_failed', error: conversationError };
  if (!conversation?.id) throw { status: 404, code: 'not_found' };

  const [{ data: messages, error: messagesError }, { data: client }, { data: instance }, { data: primaryOpenDeal }] = await Promise.all([
    schema.from('messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: true }),
    schema.from('clients').select('id, company_name, primary_contact_name, primary_phone, primary_email, source_channel, owner_user_id, current_stage_code, lifecycle_status, last_contact_at, next_action, next_action_at, linked_public_org_id, updated_at').eq('id', conversation.client_id).maybeSingle(),
    conversation.whatsapp_instance_id ? schema.from('whatsapp_instances').select('*').eq('id', conversation.whatsapp_instance_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
    schema
      .from('deals')
      .select('id, stage_code, status, updated_at')
      .eq('client_id', conversation.client_id)
      .eq('status', 'open')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  if (messagesError) throw { status: 500, code: 'messages_query_failed', error: messagesError };
  const stageCode =
    asString(primaryOpenDeal?.stage_code) ||
    asString(client?.current_stage_code) ||
    asString(conversation.current_stage_code) ||
    'novo_lead';

  const enrichedConversation = {
    ...conversation,
    client_company_name: asString(client?.company_name),
    primary_contact_name: asString(client?.primary_contact_name),
    primary_phone: asString(client?.primary_phone),
    primary_email: asString(client?.primary_email),
    current_stage_code: stageCode,
    stage_label: resolveBlueprintStageLabel(stageCode),
    stage_color: resolveBlueprintStageColor(stageCode),
    primary_open_deal_id: asString(primaryOpenDeal?.id),
    primary_open_deal_stage_code: asString(primaryOpenDeal?.stage_code),
    lifecycle_status: asString(client?.lifecycle_status),
    source_channel: asString(client?.source_channel),
    next_action: asString(client?.next_action),
    next_action_at: asString(client?.next_action_at),
  };

  return {
    ok: true,
    conversation: enrichedConversation,
    messages: messages || [],
    client: client || null,
    whatsapp_instance: instance || null,
  };
}

async function appendMessage(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const conversationId = asString(payload.conversation_id);
  if (!conversationId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: conversation, error: conversationError } = await schema.from('conversations').select('*').eq('id', conversationId).maybeSingle();
  if (conversationError) throw { status: 500, code: 'conversation_query_failed', error: conversationError };
  if (!conversation?.id) throw { status: 404, code: 'not_found' };

  const body = asString(payload.body);
  const messageType = asString(payload.message_type) || 'text';
  const internalOnlyNote = conversation.channel === 'manual_note' || messageType === 'note';
  const requestedInstanceId = asString(payload.whatsapp_instance_id);
  const resolvedConversationInstanceId = requestedInstanceId || asString(conversation.whatsapp_instance_id);

  if (!internalOnlyNote && !resolvedConversationInstanceId) {
    throw { status: 400, code: 'invalid_payload', message: 'Conversa sem instância para envio.' };
  }

  if (resolvedConversationInstanceId && resolvedConversationInstanceId !== asString(conversation.whatsapp_instance_id)) {
    await schema
      .from('conversations')
      .update({
        whatsapp_instance_id: resolvedConversationInstanceId,
        updated_at: nowIso(),
      })
      .eq('id', conversationId);
  }

  const attachmentUrl = asString(payload.attachment_url);
  const attachmentMimetype = asString(payload.attachment_mimetype);
  const attachmentName = asString(payload.attachment_name) || asString(payload.file_name);
  const attachmentSize = Number(payload.attachment_size);
  const metadata = mergeRecord(payload.metadata, {
    media_variant: normalizeInternalCrmMediaVariant(payload.media_variant || asRecord(payload.metadata).media_variant),
  });
  const placeholderBody = attachmentUrl ? buildInternalCrmAttachmentPlaceholder(messageType, metadata) : '';
  const persistedBody = body || placeholderBody || null;
  const previewText = buildInternalCrmMessagePreview(messageType, persistedBody, metadata);

  let waMessageId: string | null = null;
  let deliveryStatus = internalOnlyNote ? 'sent' : 'pending';
  if (!internalOnlyNote) {
    const [{ data: instance }, { data: client }] = await Promise.all([
      resolvedConversationInstanceId
        ? schema.from('whatsapp_instances').select('*').eq('id', resolvedConversationInstanceId).maybeSingle()
        : Promise.resolve({ data: null }),
      schema.from('clients').select('primary_phone').eq('id', conversation.client_id).maybeSingle(),
    ]);

    if (!instance?.instance_name || !client?.primary_phone) {
      throw { status: 400, code: 'invalid_payload', message: 'Conversa sem instância ou telefone para envio.' };
    }
    if (asString(instance.status) !== 'connected') {
      throw { status: 409, code: 'instance_not_connected', message: 'A instância selecionada não está conectada.' };
    }
    if (!body && !attachmentUrl) {
      throw { status: 400, code: 'invalid_payload', message: 'Mensagem sem corpo e sem anexo.' };
    }

    const phone = normalizePhone(client.primary_phone);
    let sendResponse: Record<string, unknown> | null = null;
    const mediaVariant = normalizeInternalCrmMediaVariant(metadata.media_variant);
    const captionBody = body && body !== placeholderBody ? body : null;

    if (attachmentUrl && (mediaVariant === 'gif' || mediaVariant === 'sticker')) {
      try {
        sendResponse = await evolutionRequest(`/message/sendSticker/${instance.instance_name}`, {
          method: 'POST',
          body: JSON.stringify({ number: phone, sticker: attachmentUrl }),
        }).catch(() => null);
      } catch {
        sendResponse = null;
      }

      if (!sendResponse) {
        const mediaBody: Record<string, unknown> = {
          number: phone,
          mediatype: 'image',
          media: attachmentUrl,
        };
        if (captionBody) mediaBody.caption = captionBody;
        if (attachmentName) mediaBody.fileName = attachmentName;
        if (attachmentMimetype) mediaBody.mimetype = attachmentMimetype;
        sendResponse = await evolutionRequest(`/message/sendMedia/${instance.instance_name}`, {
          method: 'POST',
          body: JSON.stringify(mediaBody),
        }).catch(() => null);
      }
    } else if (attachmentUrl && (messageType === 'image' || messageType === 'video' || messageType === 'document')) {
      // Send media (image/video/document) via Evolution API
      const mediaBody: Record<string, unknown> = {
        number: phone,
        mediatype: messageType,
        media: attachmentUrl,
      };
      if (captionBody) mediaBody.caption = captionBody;
      if (attachmentName) mediaBody.fileName = attachmentName;
      if (attachmentMimetype) mediaBody.mimetype = attachmentMimetype;
      if (messageType === 'document' && !mediaBody.fileName) mediaBody.fileName = 'documento';
      sendResponse = await evolutionRequest(`/message/sendMedia/${instance.instance_name}`, {
        method: 'POST',
        body: JSON.stringify(mediaBody),
      }).catch(() => null);
    } else if (attachmentUrl && messageType === 'audio') {
      // Send audio (voice note) via Evolution API
      sendResponse = await evolutionRequest(`/message/sendWhatsAppAudio/${instance.instance_name}`, {
        method: 'POST',
        body: JSON.stringify({ number: phone, audio: attachmentUrl }),
      }).catch(() => null);
    } else {
      // Send text via Evolution API
      sendResponse = await evolutionRequest(`/message/sendText/${instance.instance_name}`, {
        method: 'POST',
        body: JSON.stringify({ number: phone, text: body }),
      }).catch(() => null);
    }

    waMessageId = asString(sendResponse?.key?.id);
    deliveryStatus = sendResponse ? 'sent' : 'failed';
  }

  const insertPayload = {
    conversation_id: conversationId,
    whatsapp_instance_id: resolvedConversationInstanceId || conversation.whatsapp_instance_id,
    direction: 'outbound',
    body: persistedBody,
    message_type: messageType,
    attachment_url: asString(payload.attachment_url),
    attachment_ready: attachmentUrl ? payload.attachment_ready !== false : true,
    attachment_mimetype: attachmentMimetype,
    attachment_name: attachmentName,
    attachment_size: Number.isFinite(attachmentSize) && attachmentSize > 0 ? attachmentSize : null,
    wa_message_id: waMessageId,
    remote_jid: asString(payload.remote_jid),
    sent_by_user_id: identity.user_id,
    delivery_status: deliveryStatus,
    metadata,
  };

  const { data, error } = await schema.from('messages').insert(insertPayload).select('*').single();
  if (error || !data?.id) throw { status: 500, code: 'message_insert_failed', error };

  await schema.from('conversations').update({
    last_message_at: data.created_at,
    last_message_preview: previewText,
    updated_at: nowIso(),
  }).eq('id', conversationId);

  await schema.from('clients').update({
    last_contact_at: data.created_at,
    updated_at: nowIso(),
  }).eq('id', conversation.client_id);

  await writeAuditLog(serviceClient, identity, 'append_message', req, {
    target_type: 'conversation',
    target_id: conversationId,
    client_id: String(conversation.client_id),
    after: data,
  });

  return { ok: true, message: data };
}

async function retryMessageMedia(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const messageId = asString(payload.message_id);
  if (!messageId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: message, error } = await schema
    .from('messages')
    .select('*')
    .eq('id', messageId)
    .maybeSingle();

  if (error) throw { status: 500, code: 'message_query_failed', error };
  if (!message?.id) throw { status: 404, code: 'not_found' };

  if (!['image', 'video', 'audio', 'document'].includes(String(message.message_type || ''))) {
    return { ok: true, skipped: true, reason: 'not_media_message' };
  }

  if (!message.wa_message_id) {
    throw { status: 400, code: 'invalid_payload', message: 'Mensagem sem wa_message_id para reprocessamento.' };
  }

  await schema
    .from('messages')
    .update({
      attachment_error: false,
      attachment_error_message: 'MANUAL_RETRY_REQUESTED',
    })
    .eq('id', messageId);

  let instanceName = asString(asRecord(message.metadata).instance_name);
  if (!instanceName && asString(message.whatsapp_instance_id)) {
    const { data: instance } = await schema
      .from('whatsapp_instances')
      .select('instance_name')
      .eq('id', asString(message.whatsapp_instance_id))
      .maybeSingle();
    instanceName = asString(instance?.instance_name);
  }
  if (!instanceName) {
    throw { status: 400, code: 'invalid_payload', message: 'Mensagem sem instance_name para reprocessamento.' };
  }

  const result = await invokeInternalEdgeFunction('internal-crm-media-resolver', {
    messageId,
    waMessageId: asString(message.wa_message_id),
    instanceName,
    mimeType: asString(message.attachment_mimetype),
    fileName: asString(message.attachment_name),
    messageType: asString(message.message_type),
    mediaVariant: asString(asRecord(message.metadata).media_variant),
  });

  await writeAuditLog(serviceClient, identity, 'retry_message_media', req, {
    target_type: 'message',
    target_id: messageId,
    after: result,
  });

  return { ok: true, result };
}

async function markConversationRead(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const conversationId = asString(payload.conversation_id);
  if (!conversationId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const readAt = nowIso();
  const { data, error } = await schema
    .from('messages')
    .update({ read_at: readAt, delivery_status: 'read' })
    .eq('conversation_id', conversationId)
    .eq('direction', 'inbound')
    .is('read_at', null)
    .select('id');

  if (error) throw { status: 500, code: 'conversation_mark_read_failed', error };

  await writeAuditLog(serviceClient, identity, 'mark_conversation_read', req, {
    target_type: 'conversation',
    target_id: conversationId,
    after: {
      read_count: (data || []).length,
      read_at: readAt,
    },
  });

  return {
    ok: true,
    read_count: (data || []).length,
    read_at: readAt,
  };
}

async function updateConversationStatus(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const conversationId = asString(payload.conversation_id);
  if (!conversationId) throw { status: 400, code: 'invalid_payload' };

  const schema = crmSchema(serviceClient);
  const { data: before, error: beforeError } = await schema
    .from('conversations')
    .select('*')
    .eq('id', conversationId)
    .maybeSingle();

  if (beforeError) throw { status: 500, code: 'conversation_query_failed', error: beforeError };
  if (!before?.id) throw { status: 404, code: 'not_found' };

  const updatePayload: Record<string, unknown> = {
    updated_at: nowIso(),
  };

  const status = asString(payload.status);
  if (status) {
    if (!['open', 'resolved', 'archived'].includes(status)) throw { status: 400, code: 'invalid_payload' };
    updatePayload.status = status;
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'assigned_to_user_id')) {
    updatePayload.assigned_to_user_id = asString(payload.assigned_to_user_id);
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'subject')) {
    updatePayload.subject = asString(payload.subject);
  }

  const { data, error } = await schema
    .from('conversations')
    .update(updatePayload)
    .eq('id', conversationId)
    .select('*')
    .single();

  if (error || !data?.id) throw { status: 500, code: 'conversation_update_failed', error };

  await writeAuditLog(serviceClient, identity, 'update_conversation_status', req, {
    target_type: 'conversation',
    target_id: conversationId,
    client_id: asString(data.client_id),
    before,
    after: data,
  });

  return {
    ok: true,
    conversation: data,
  };
}

async function listCampaigns(serviceClient: ReturnType<typeof createClient>) {
  const schema = crmSchema(serviceClient);
  const { data, error } = await schema
    .from('broadcast_campaigns')
    .select('*')
    .order('updated_at', { ascending: false });

  if (error) throw { status: 500, code: 'campaigns_query_failed', error };

  const campaigns = data || [];
  if (campaigns.length === 0) return [];

  const campaignIds = campaigns.map((campaign) => String(campaign.id));
  const { data: recipients, error: recipientsError } = await schema
    .from('broadcast_recipients')
    .select('campaign_id, status')
    .in('campaign_id', campaignIds);

  if (recipientsError) throw { status: 500, code: 'campaign_recipients_query_failed', error: recipientsError };

  const counters = new Map<string, {
    total: number;
    pending: number;
    processing: number;
    sent: number;
    failed: number;
    skipped: number;
    canceled: number;
  }>();
  for (const row of recipients || []) {
    const campaignId = String(row.campaign_id || '');
    if (!campaignId) continue;
    const current = counters.get(campaignId) || {
      total: 0,
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      canceled: 0,
    };
    current.total += 1;
    const status = String(row.status || 'pending');
    if (status === 'pending') current.pending += 1;
    if (status === 'processing') current.processing += 1;
    if (status === 'sent') current.sent += 1;
    if (status === 'failed') current.failed += 1;
    if (status === 'skipped') current.skipped += 1;
    if (status === 'canceled') current.canceled += 1;
    counters.set(campaignId, current);
  }

  return campaigns.map((campaign) => {
    const count = counters.get(String(campaign.id)) || {
      total: 0,
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      canceled: 0,
    };
    return {
      ...campaign,
      messages: Array.isArray(campaign.messages) ? campaign.messages : [],
      recipients_total: count.total,
      recipients_pending: count.pending,
      recipients_processing: count.processing,
      recipients_sent: count.sent,
      recipients_failed: count.failed,
      recipients_skipped: count.skipped,
      recipients_canceled: count.canceled,
    };
  });
}

async function activateInternalCrmCampaign(
  schema: ReturnType<typeof crmSchema>,
  campaignId: string,
  startedAt?: string | null,
) {
  const { data, error } = await schema
    .from('broadcast_campaigns')
    .update({
      status: 'running',
      started_at: startedAt || nowIso(),
      finished_at: null,
      next_dispatch_at: nowIso(),
      updated_at: nowIso(),
    })
    .eq('id', campaignId)
    .select('*')
    .single();

  if (error || !data?.id) {
    throw { status: 500, code: 'campaign_status_update_failed', error };
  }

  return data;
}

async function upsertCampaign(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const campaignId = asString(payload.campaign_id);
  const name = asString(payload.name);
  if (!name) throw { status: 400, code: 'invalid_payload' };
  const before = campaignId
    ? (await crmSchema(serviceClient).from('broadcast_campaigns').select('*').eq('id', campaignId).maybeSingle()).data
    : null;

  const messages = Array.isArray(payload.messages)
    ? payload.messages.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const requestedStatus = asString(payload.status) || 'draft';
  const normalizedIntervalSeconds = clampBroadcastIntervalSeconds(payload.interval_seconds, 60);

  const { data, error } = await crmSchema(serviceClient)
    .from('broadcast_campaigns')
    .upsert({
      id: campaignId || undefined,
      name,
      whatsapp_instance_id: asString(payload.whatsapp_instance_id),
      owner_user_id: asString(payload.owner_user_id) || identity.user_id,
      target_filters: isRecord(payload.target_filters) ? payload.target_filters : {},
      messages,
      status: requestedStatus,
      interval_seconds: normalizedIntervalSeconds,
      next_dispatch_at: requestedStatus === 'running' ? nowIso() : before?.next_dispatch_at || nowIso(),
    })
    .select('*')
    .single();

  if (error || !data?.id) throw { status: 500, code: 'campaign_upsert_failed', error };

  const recipients = Array.isArray(payload.recipients) ? payload.recipients.filter((item) => isRecord(item)) : [];
  if (recipients.length > 0) {
    await crmSchema(serviceClient).from('broadcast_recipients').delete().eq('campaign_id', data.id);
    await crmSchema(serviceClient).from('broadcast_recipients').insert(
      recipients.map((recipient) => ({
        campaign_id: data.id,
        client_id: asString(recipient.client_id),
        contact_id: asString(recipient.contact_id),
        recipient_name: asString(recipient.recipient_name),
        recipient_phone: normalizePhone(recipient.recipient_phone),
        payload: isRecord(recipient.payload) ? recipient.payload : {},
      })),
    );
  }

  await writeAuditLog(serviceClient, identity, 'upsert_campaign', req, {
    target_type: 'campaign',
    target_id: String(data.id),
    before,
    after: data,
  });

  return { ok: true, campaign: data };
}

async function updateCampaignStatus(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const campaignId = asString(payload.campaign_id);
  const status = asString(payload.status);
  if (!campaignId || !status) throw { status: 400, code: 'invalid_payload' };

  const before = (await crmSchema(serviceClient).from('broadcast_campaigns').select('*').eq('id', campaignId).maybeSingle()).data;
  const { data, error } = await crmSchema(serviceClient)
    .from('broadcast_campaigns')
    .update({
      status,
      started_at: status === 'running' ? nowIso() : before?.started_at,
      finished_at: ['completed', 'canceled'].includes(status) ? nowIso() : null,
      next_dispatch_at: status === 'running' ? nowIso() : before?.next_dispatch_at,
      updated_at: nowIso(),
    })
    .eq('id', campaignId)
    .select('*')
    .single();

  if (error || !data?.id) throw { status: 500, code: 'campaign_status_update_failed', error };

  await writeAuditLog(serviceClient, identity, 'update_campaign_status', req, {
    target_type: 'campaign',
    target_id: campaignId,
    before,
    after: data,
  });

  return { ok: true, campaign: data };
}

async function deleteCampaign(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const campaignId = asString(payload.campaign_id);
  if (!campaignId) throw { status: 400, code: 'invalid_payload' };

  const before = (await crmSchema(serviceClient)
    .from('broadcast_campaigns')
    .select('*')
    .eq('id', campaignId)
    .maybeSingle()).data;

  if (!before) throw { status: 404, code: 'not_found' };

  if (before.status === 'running') {
    await crmSchema(serviceClient)
      .from('broadcast_campaigns')
      .update({ status: 'canceled', finished_at: nowIso(), updated_at: nowIso() })
      .eq('id', campaignId);
  }

  const { error } = await crmSchema(serviceClient)
    .from('broadcast_campaigns')
    .delete()
    .eq('id', campaignId);

  if (error) throw { status: 500, code: 'campaign_delete_failed', error };

  await writeAuditLog(serviceClient, identity, 'delete_campaign', req, {
    target_type: 'campaign',
    target_id: campaignId,
    before,
    after: null,
  });

  return { ok: true };
}

async function listCampaignRecipients(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const campaignId = asString(payload.campaign_id);
  if (!campaignId) throw { status: 400, code: 'invalid_payload' };

  const { data, error } = await crmSchema(serviceClient)
    .from('broadcast_recipients')
    .select('id, campaign_id, client_id, recipient_name, recipient_phone, status, attempt_count, last_error, created_at, updated_at')
    .eq('campaign_id', campaignId)
    .order('created_at', { ascending: true })
    .limit(500);

  if (error) throw { status: 500, code: 'campaign_recipients_query_failed', error };

  return { ok: true, recipients: data || [] };
}

async function runCampaignBatch(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const campaignId = asString(payload.campaign_id);
  const batchSize = Math.max(1, Math.min(200, asNumber(payload.batch_size, 20)));

  let campaignBefore: Record<string, unknown> | null = null;
  let effectiveCampaignId = campaignId;

  if (campaignId) {
    const { data: existingCampaign, error: campaignError } = await schema
      .from('broadcast_campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();

    if (campaignError) throw { status: 500, code: 'campaign_query_failed', error: campaignError };
    if (!existingCampaign?.id) throw { status: 404, code: 'not_found' };

    campaignBefore = existingCampaign;
    if (String(existingCampaign.status || '') !== 'running') {
      const { error: resetProcessingError } = await schema
        .from('broadcast_recipients')
        .update({
          status: 'pending',
          processing_started_at: null,
          next_attempt_at: nowIso(),
          last_error: null,
          updated_at: nowIso(),
        })
        .eq('campaign_id', campaignId)
        .eq('status', 'processing');

      if (resetProcessingError) {
        throw { status: 500, code: 'campaign_recipients_reset_failed', error: resetProcessingError };
      }

      const updatedCampaign = await activateInternalCrmCampaign(
        schema,
        campaignId,
        existingCampaign.started_at ? String(existingCampaign.started_at) : null,
      );
      effectiveCampaignId = String(updatedCampaign.id);
    }
  }

  const workerResult = await invokeInternalEdgeFunction('internal-crm-broadcast-worker', {
    campaign_id: effectiveCampaignId,
    batch_size: campaignId ? 1 : batchSize,
  });

  await writeAuditLog(serviceClient, identity, 'run_campaign_batch', req, {
    target_type: 'campaign',
    target_id: effectiveCampaignId,
    before: campaignBefore,
    after: {
      campaign_id: effectiveCampaignId,
      batch_size: batchSize,
      worker_result: workerResult,
    },
  });

  return {
    ok: true,
    campaign_id: effectiveCampaignId,
    batch_size: batchSize,
    worker_result: workerResult,
  };
}

async function listAppointments(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  const dateFrom = asString(payload.date_from);
  const dateTo = asString(payload.date_to);

  let query = schema.from('appointments').select('*').order('start_at', { ascending: true });

  if (dateFrom) {
    const parsedFrom = new Date(dateFrom);
    if (Number.isNaN(parsedFrom.getTime())) throw { status: 400, code: 'invalid_payload' };
    query = query.gte('start_at', parsedFrom.toISOString());
  }

  if (dateTo) {
    const parsedTo = new Date(dateTo);
    if (Number.isNaN(parsedTo.getTime())) throw { status: 400, code: 'invalid_payload' };
    parsedTo.setUTCHours(23, 59, 59, 999);
    query = query.lte('start_at', parsedTo.toISOString());
  }

  const status = asString(payload.status);
  if (status) query = query.eq('status', status);
  else if (!asBoolean(payload.include_canceled, false)) query = query.neq('status', 'canceled');

  const ownerUserId = asString(payload.owner_user_id);
  if (ownerUserId) query = query.eq('owner_user_id', ownerUserId);

  const clientId = asString(payload.client_id);
  if (clientId) query = query.eq('client_id', clientId);

  const { data, error } = await query.limit(500);
  if (error) throw { status: 500, code: 'appointments_query_failed', error };

  const appointments = data || [];
  if (appointments.length === 0) return [];

  const clientIds = Array.from(
    new Set(
      appointments
        .map((appointment) => asString(appointment.client_id))
        .filter((id): id is string => Boolean(id)),
    ),
  );

  if (clientIds.length === 0) return appointments;

  const { data: clients, error: clientsError } = await schema
    .from('clients')
    .select('id, company_name')
    .in('id', clientIds);

  if (clientsError) throw { status: 500, code: 'appointment_clients_query_failed', error: clientsError };

  const clientMap = new Map<string, string>();
  for (const client of clients || []) {
    clientMap.set(String(client.id), String(client.company_name || ''));
  }

  return appointments.map((appointment) => ({
    ...appointment,
    client_company_name: clientMap.get(String(appointment.client_id || '')) || null,
  }));
}

async function resolveLandingFormFunnel(
  serviceClient: ReturnType<typeof createClient>,
  funnelSlug: string | null,
) {
  if (!funnelSlug) throw { status: 400, code: 'invalid_payload' };

  const { data, error } = await crmSchema(serviceClient)
    .from('landing_form_funnels')
    .select('*')
    .eq('funnel_slug', funnelSlug)
    .eq('is_active', true)
    .maybeSingle();

  if (error) throw { status: 500, code: 'landing_funnel_query_failed', error };
  if (!data?.funnel_slug) throw { status: 404, code: 'landing_funnel_not_found' };
  return data as Record<string, unknown>;
}

async function resolveLandingFunnelOwnerUserId(
  serviceClient: ReturnType<typeof createClient>,
  funnel: Record<string, unknown>,
) {
  const directOwnerUserId =
    asString(funnel.owner_user_id) ||
    asString(funnel.linked_public_user_id);
  if (directOwnerUserId) return directOwnerUserId;

  const orgId = asString(funnel.linked_public_org_id);
  if (!orgId) return null;

  return resolveOrgPrimaryUserId(serviceClient, orgId);
}

const LP_PUBLIC_WEEKDAYS: Array<'mon' | 'tue' | 'wed' | 'thu' | 'fri'> = ['mon', 'tue', 'wed', 'thu', 'fri'];
const LP_PUBLIC_WINDOW_RULES: Array<{ start: string; end: string; days: Array<'mon' | 'tue' | 'wed' | 'thu' | 'fri'> }> = [
  { start: '09:00', end: '12:00', days: LP_PUBLIC_WEEKDAYS },
  { start: '14:00', end: '18:00', days: LP_PUBLIC_WEEKDAYS },
];
const LP_PUBLIC_SLOT_MINUTES = 60;
const LP_PUBLIC_LOOKAHEAD_DAYS = 7;
const LP_PUBLIC_MAX_SLOTS = 56;
const LP_PUBLIC_MIN_LEAD_BUSINESS_HOURS = 3;

function generatePublicLpSlots(params: {
  now: Date;
  timezone: string;
  busyRanges: Array<{ startMs: number; endMs: number }>;
  limit?: number;
  lookaheadDays?: number;
}) {
  const now = params.now;
  const timezone = params.timezone;
  const busyRanges = params.busyRanges;
  const limit = clamp(asNumber(params.limit, LP_PUBLIC_MAX_SLOTS), 1, LP_PUBLIC_MAX_SLOTS);
  const lookaheadDays = clamp(asNumber(params.lookaheadDays, LP_PUBLIC_LOOKAHEAD_DAYS), 1, LP_PUBLIC_LOOKAHEAD_DAYS);
  const minimumLeadSlotStart = resolveMinimumLeadSlotStart({
    now,
    timeZone: timezone,
    windowRules: LP_PUBLIC_WINDOW_RULES,
    minLeadHours: LP_PUBLIC_MIN_LEAD_BUSINESS_HOURS,
    slotMinutes: LP_PUBLIC_SLOT_MINUTES,
    lookaheadDays,
  });

  if (LP_PUBLIC_MIN_LEAD_BUSINESS_HOURS > 0 && !minimumLeadSlotStart) {
    return [];
  }

  const merged: string[] = [];
  const seen = new Set<string>();

  for (const windowRule of LP_PUBLIC_WINDOW_RULES) {
    const generated = generateAvailableSlotsForType({
      now,
      timeZone: timezone,
      windowRule,
      busyRanges,
      slotMinutes: LP_PUBLIC_SLOT_MINUTES,
      limit: LP_PUBLIC_MAX_SLOTS,
      lookaheadDays,
    });

    for (const slot of generated) {
      if (seen.has(slot)) continue;
      seen.add(slot);
      merged.push(slot);
    }
  }

  const filtered = minimumLeadSlotStart
    ? merged.filter((slot) => slot >= minimumLeadSlotStart)
    : merged;

  return filtered.sort().slice(0, limit);
}

function isPublicLpSlotWithinWindow(slotIso: string, appointmentType: string, timezone: string) {
  const type = normalizeAppointmentTypeForWindow(appointmentType);
  return LP_PUBLIC_WINDOW_RULES.some((windowRule) => {
    const config = {
      call: windowRule,
      visit: windowRule,
      meeting: windowRule,
      other: windowRule,
    };

    return isSlotWithinWindow(slotIso, type, config, timezone, LP_PUBLIC_SLOT_MINUTES);
  });
}

async function listPublicLandingSlots(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const funnel = await resolveLandingFormFunnel(serviceClient, asString(payload.funnel_slug));
  const ownerUserId = await resolveLandingFunnelOwnerUserId(serviceClient, funnel);
  if (!ownerUserId) throw { status: 409, code: 'landing_funnel_incomplete' };

  const timezone = asString(payload.timezone) || asString(funnel.timezone) || 'America/Sao_Paulo';
  const appointmentType = normalizeAppointmentTypeForWindow(payload.appointment_type || funnel.appointment_type);
  const slotDurationMinutes = LP_PUBLIC_SLOT_MINUTES;
  const slotLimit = clamp(asNumber(payload.limit, LP_PUBLIC_MAX_SLOTS), 1, LP_PUBLIC_MAX_SLOTS);
  const slotLookaheadDays = clamp(
    asNumber(payload.lookahead_days, LP_PUBLIC_LOOKAHEAD_DAYS),
    1,
    LP_PUBLIC_LOOKAHEAD_DAYS,
  );

  const busyRanges: Array<{ startMs: number; endMs: number }> = [];
  const now = new Date();
  const queryFrom = new Date(now.getTime() - (4 * 60 * 60 * 1000)).toISOString();

  const { data: appointments, error: appointmentsError } = await crmSchema(serviceClient)
    .from('appointments')
    .select('id, start_at, end_at, status')
    .eq('owner_user_id', ownerUserId)
    .in('status', ['scheduled', 'confirmed'])
    .gte('start_at', queryFrom)
    .order('start_at', { ascending: true })
    .limit(500);

  if (appointmentsError) throw { status: 500, code: 'landing_slots_query_failed', error: appointmentsError };

  for (const appointment of appointments || []) {
    const start = new Date(String(appointment.start_at || ''));
    const endRaw = asString(appointment.end_at);
    const end = endRaw
      ? new Date(endRaw)
      : new Date(start.getTime() + (slotDurationMinutes * 60_000));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
    busyRanges.push({ startMs: start.getTime(), endMs: end.getTime() });
  }

  return {
    ok: true,
    funnel_slug: asString(funnel.funnel_slug),
    owner_user_id: ownerUserId,
    timezone,
    appointment_type: appointmentType,
    duration_minutes: slotDurationMinutes,
    minimum_business_hours: LP_PUBLIC_MIN_LEAD_BUSINESS_HOURS,
    slots: generatePublicLpSlots({
      now,
      timezone,
      busyRanges,
      limit: slotLimit,
      lookaheadDays: slotLookaheadDays,
    }),
  };
}

async function syncTrackingBridgeBestEffort(input: {
  serviceClient: ReturnType<typeof createClient>;
  internalClientId: string;
  internalDealId?: string | null;
  stageCode: string;
  linkedPublicOrgId: string;
  linkedPublicUserId: string;
  ownerUserId: string;
  attributionSnapshot: Record<string, unknown>;
}) {
  try {
    return await syncInternalCrmTrackingBridge({
      supabase: input.serviceClient,
      internalClientId: input.internalClientId,
      internalDealId: input.internalDealId,
      stageCode: input.stageCode,
      linkedPublicOrgId: input.linkedPublicOrgId,
      linkedPublicUserId: input.linkedPublicUserId,
      ownerUserId: input.ownerUserId,
      attributionSnapshot: input.attributionSnapshot,
    });
  } catch (error) {
    return {
      ok: false,
      bridge: null,
      publicLeadId: null,
      skippedReason: 'bridge_sync_failed',
      error_code: asString((error as Record<string, unknown>)?.code) || 'bridge_sync_failed',
    };
  }
}

async function handlePublicLpIntake(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
  req: Request,
) {
  const funnel = await resolveLandingFormFunnel(serviceClient, asString(payload.funnel_slug));
  const ownerUserId = await resolveLandingFunnelOwnerUserId(serviceClient, funnel);
  if (!ownerUserId) throw { status: 409, code: 'landing_funnel_incomplete' };

  const linkedPublicOrgId = asString(payload.linked_public_org_id) || asString(funnel.linked_public_org_id);
  const formSessionId = asString(payload.form_session_id);
  const linkedPublicUserId =
    asString(payload.linked_public_user_id) ||
    asString(funnel.linked_public_user_id) ||
    ownerUserId;

  let existingSession: Record<string, unknown> | null = null;
  if (formSessionId) {
    const { data, error } = await crmSchema(serviceClient)
      .from('landing_form_sessions')
      .select('internal_client_id, internal_deal_id')
      .eq('form_session_id', formSessionId)
      .maybeSingle();

    if (error) throw { status: 500, code: 'landing_session_query_failed', error };
    existingSession = data;
  }

  const identity = buildServiceActorIdentity(ownerUserId);
  const trackingSnapshot = buildTrackingSnapshot(isRecord(payload.tracking) ? payload.tracking : null);
  const intakeResult = await intakeLandingLead(serviceClient, identity, {
    ...payload,
    owner_user_id: ownerUserId,
    linked_public_org_id: linkedPublicOrgId,
    linked_public_user_id: linkedPublicUserId,
    existing_internal_client_id: asString(payload.existing_internal_client_id) || asString(existingSession?.internal_client_id),
    existing_deal_id: asString(payload.existing_deal_id) || asString(existingSession?.internal_deal_id),
    tracking: trackingSnapshot,
    form_payload: mergeRecord(payload.form_payload, {
      form_session_id: formSessionId,
      funnel_slug: asString(payload.funnel_slug),
    }),
  }, req);

  const resolvedLinkedPublicOrgId = linkedPublicOrgId || asString(intakeResult.client?.linked_public_org_id);
  const resolvedLinkedPublicUserId =
    linkedPublicUserId ||
    asString(intakeResult.client?.linked_public_user_id) ||
    ownerUserId;

  const bridge = resolvedLinkedPublicOrgId && intakeResult.client?.id
    ? await syncTrackingBridgeBestEffort({
        serviceClient,
        internalClientId: String(intakeResult.client.id),
        internalDealId: asString(intakeResult.deal?.id),
        stageCode: asString(intakeResult.deal?.stage_code) || 'novo_lead',
        linkedPublicOrgId: resolvedLinkedPublicOrgId,
        linkedPublicUserId: resolvedLinkedPublicUserId,
        ownerUserId,
        attributionSnapshot: trackingSnapshot,
      })
    : { ok: true, bridge: null, publicLeadId: null, skippedReason: 'missing_linked_org' };

  return {
    ...intakeResult,
    bridge,
    linked_public_org_id: resolvedLinkedPublicOrgId,
    linked_public_user_id: resolvedLinkedPublicUserId,
  };
}

async function handlePublicLpBookSlot(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
  req: Request,
) {
  const funnel = await resolveLandingFormFunnel(serviceClient, asString(payload.funnel_slug));
  const ownerUserId = await resolveLandingFunnelOwnerUserId(serviceClient, funnel);
  if (!ownerUserId) throw { status: 409, code: 'landing_funnel_incomplete' };

  const clientId = asString(payload.client_id);
  const dealId = asString(payload.deal_id);
  const appointmentStartAtRaw = asString(payload.appointment_start_at);
  if (!clientId || !dealId || !appointmentStartAtRaw) throw { status: 400, code: 'invalid_payload' };

  const formSessionId = asString(payload.form_session_id);
  const replaceExistingAppointment = asBoolean(payload.replace_existing_appointment, false);
  const existingAppointmentId = asString(payload.existing_appointment_id) || asString(payload.appointment_id);
  let existingSessionAppointment: Record<string, unknown> | null = null;

  if (existingAppointmentId) {
    const { data, error } = await crmSchema(serviceClient)
      .from('appointments')
      .select('*')
      .eq('id', existingAppointmentId)
      .eq('client_id', clientId)
      .maybeSingle();

    if (error) throw { status: 500, code: 'landing_existing_appointment_query_failed', error };
    existingSessionAppointment = data;
  }

  if (!existingSessionAppointment?.id && formSessionId) {
    const { data, error } = await crmSchema(serviceClient)
      .from('appointments')
      .select('*')
      .eq('client_id', clientId)
      .contains('metadata', { form_session_id: formSessionId })
      .in('status', ['scheduled', 'confirmed'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw { status: 500, code: 'landing_existing_appointment_query_failed', error };
    existingSessionAppointment = data;
  }

  if (existingSessionAppointment?.id && !asString(existingSessionAppointment.deal_id)) {
    const { data: patchedAppointment } = await crmSchema(serviceClient)
      .from('appointments')
      .update({ deal_id: dealId, updated_at: nowIso() })
      .eq('id', String(existingSessionAppointment.id))
      .select('*')
      .maybeSingle();

    existingSessionAppointment = patchedAppointment || existingSessionAppointment;
  }

  if (existingSessionAppointment?.id && !replaceExistingAppointment) {
    const existingStageCode = classifyAppointmentCommercialKind(existingSessionAppointment.appointment_type) === 'meeting'
      ? 'reuniao_marcada'
      : 'novo_lead';
    return {
      ok: true,
      appointment: existingSessionAppointment,
      stage_code: existingStageCode,
      meeting_link:
        asString(asRecord(existingSessionAppointment.metadata).meeting_link) ||
        asString(existingSessionAppointment.location) ||
        asString(funnel.meeting_link),
      bridge: { ok: true, bridge: null, publicLeadId: null, skippedReason: 'existing_appointment' },
    };
  }

  const appointmentStartAt = new Date(appointmentStartAtRaw);
  if (Number.isNaN(appointmentStartAt.getTime()) || appointmentStartAt.getTime() <= Date.now()) {
    throw { status: 400, code: 'invalid_payload' };
  }

  const timezone = asString(payload.timezone) || asString(funnel.timezone) || 'America/Sao_Paulo';
  const appointmentTypeRaw = asString(payload.appointment_type) || asString(funnel.appointment_type) || 'call';
  const bookedStageCode = classifyAppointmentCommercialKind(appointmentTypeRaw) === 'meeting' ? 'reuniao_marcada' : 'novo_lead';
  const durationMinutes = LP_PUBLIC_SLOT_MINUTES;

  if (!isPublicLpSlotWithinWindow(appointmentStartAt.toISOString(), appointmentTypeRaw, timezone)) {
    throw { status: 409, code: 'slot_unavailable' };
  }

  const appointmentEndAt = new Date(appointmentStartAt.getTime() + (durationMinutes * 60_000));
  const queryFrom = new Date(Date.now() - (4 * 60 * 60 * 1000)).toISOString();
  const { data: appointments, error: appointmentsError } = await crmSchema(serviceClient)
    .from('appointments')
    .select('id, start_at, end_at, status')
    .eq('owner_user_id', ownerUserId)
    .in('status', ['scheduled', 'confirmed'])
    .gte('start_at', queryFrom)
    .order('start_at', { ascending: true })
    .limit(500);

  if (appointmentsError) throw { status: 500, code: 'landing_slots_query_failed', error: appointmentsError };

  const ignoredBusyAppointmentId = replaceExistingAppointment
    ? asString(existingSessionAppointment?.id)
    : null;
  const busyRanges = (appointments || []).filter((appointment) => {
    return !ignoredBusyAppointmentId || asString(appointment.id) !== ignoredBusyAppointmentId;
  }).map((appointment) => {
    const start = new Date(String(appointment.start_at || ''));
    const endRaw = asString(appointment.end_at);
    const end = endRaw
      ? new Date(endRaw)
      : new Date(start.getTime() + (durationMinutes * 60_000));
    return { startMs: start.getTime(), endMs: end.getTime() };
  }).filter((range) => Number.isFinite(range.startMs) && Number.isFinite(range.endMs));

  if (overlapsBusyRange(appointmentStartAt.getTime(), appointmentEndAt.getTime(), busyRanges)) {
    throw { status: 409, code: 'slot_unavailable' };
  }

  const availableSlots = generatePublicLpSlots({
    now: new Date(),
    timezone,
    busyRanges,
    limit: LP_PUBLIC_MAX_SLOTS,
    lookaheadDays: LP_PUBLIC_LOOKAHEAD_DAYS,
  });

  if (!availableSlots.includes(appointmentStartAt.toISOString())) {
    throw { status: 409, code: 'slot_unavailable' };
  }

  const identity = buildServiceActorIdentity(ownerUserId);
  const trackingSnapshot = buildTrackingSnapshot(isRecord(payload.tracking) ? payload.tracking : null);
  const client = (await crmSchema(serviceClient)
    .from('clients')
    .select('company_name, primary_contact_name')
    .eq('id', clientId)
    .maybeSingle()).data;

  const title = asString(payload.title) || `Chamada ARKAN - ${asString(client?.company_name) || asString(client?.primary_contact_name) || 'Lead LP'}`;
  const meetingLink = asString(payload.meeting_link) || asString(funnel.meeting_link);
  let appointmentResult;
  try {
    appointmentResult = await upsertAppointment(serviceClient, identity, {
      appointment_id: replaceExistingAppointment ? asString(existingSessionAppointment?.id) : undefined,
      client_id: clientId,
      deal_id: dealId,
      owner_user_id: ownerUserId,
      title,
      appointment_type: appointmentTypeRaw,
      status: 'scheduled',
      start_at: appointmentStartAt.toISOString(),
      end_at: appointmentEndAt.toISOString(),
      location: meetingLink,
      process_automation_due_now: false,
      move_pipeline_on_save: bookedStageCode === 'reuniao_marcada',
      metadata: {
        meeting_link: meetingLink,
        form_session_id: asString(payload.form_session_id),
        funnel_slug: asString(payload.funnel_slug),
        timezone,
      },
    }, req);
  } catch (error) {
    const { data: existingAppointment } = await crmSchema(serviceClient)
      .from('appointments')
      .select('*')
      .eq('owner_user_id', ownerUserId)
      .eq('client_id', clientId)
      .eq('deal_id', dealId)
      .eq('start_at', appointmentStartAt.toISOString())
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!existingAppointment?.id) {
      throw error;
    }

    appointmentResult = {
      ok: true,
      appointment: existingAppointment,
    };
  }

  let syncedAppointment = appointmentResult.appointment;
  let syncedEventLink: string | null = null;
  try {
    const connection = await getGoogleCalendarConnection(serviceClient, ownerUserId);
    if (connection) {
      const syncResult = await syncAppointmentGoogleCalendar(serviceClient, identity, {
        appointment_id: String(appointmentResult.appointment.id),
      }, req);
      syncedAppointment = syncResult.appointment;
      syncedEventLink = asString(syncResult.event?.html_link);
    }
  } catch {
    // Best-effort sync: the internal appointment remains valid even if Google sync fails.
  }

  const linkedPublicOrgId = asString(payload.linked_public_org_id) || asString(funnel.linked_public_org_id);
  const linkedPublicUserId =
    asString(payload.linked_public_user_id) ||
    asString(funnel.linked_public_user_id) ||
    ownerUserId;

  const bridge = linkedPublicOrgId
    ? await syncTrackingBridgeBestEffort({
        serviceClient,
        internalClientId: clientId,
        internalDealId: dealId,
        stageCode: bookedStageCode,
        linkedPublicOrgId,
        linkedPublicUserId,
        ownerUserId,
        attributionSnapshot: trackingSnapshot,
      })
    : { ok: true, bridge: null, publicLeadId: null, skippedReason: 'missing_linked_org' };

  return {
    ok: true,
    appointment: syncedAppointment,
    stage_code: bookedStageCode,
    meeting_link: syncedEventLink || meetingLink,
    bridge,
  };
}

async function upsertAppointment(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const appointmentId = asString(payload.appointment_id);
  const clientId = asString(payload.client_id);
  const title = asString(payload.title);
  const startAtRaw = asString(payload.start_at);
  const endAtRaw = asString(payload.end_at);

  if (!clientId || !title || !startAtRaw) throw { status: 400, code: 'invalid_payload' };

  const parsedStartAt = new Date(startAtRaw);
  if (Number.isNaN(parsedStartAt.getTime())) throw { status: 400, code: 'invalid_payload' };

  let parsedEndAt: Date | null = null;
  if (endAtRaw) {
    parsedEndAt = new Date(endAtRaw);
    if (Number.isNaN(parsedEndAt.getTime())) throw { status: 400, code: 'invalid_payload' };
  }

  const normalizedAppointmentType = normalizeAppointmentType(payload.appointment_type);

  const before = appointmentId
    ? (await schema.from('appointments').select('*').eq('id', appointmentId).maybeSingle()).data
    : null;
  const latestWhatsappConversation = await findLatestWhatsappConversationForClient(schema, clientId);
  const incomingMetadata = isRecord(payload.metadata) ? payload.metadata : {};
  const resolvedAppointmentWhatsappInstanceId =
    asString(payload.whatsapp_instance_id) ||
    asString(asRecord(incomingMetadata).whatsapp_instance_id) ||
    asString(asRecord(before?.metadata).whatsapp_instance_id) ||
    asString(latestWhatsappConversation?.whatsapp_instance_id);
  const appointmentMetadata = mergeRecord(
    before?.metadata,
    mergeRecord(
      incomingMetadata,
      resolvedAppointmentWhatsappInstanceId ? { whatsapp_instance_id: resolvedAppointmentWhatsappInstanceId } : {},
    ),
  );

  const { data, error } = await schema.from('appointments').upsert({
    id: appointmentId || undefined,
    client_id: clientId,
    deal_id: asString(payload.deal_id),
    owner_user_id: asString(payload.owner_user_id) || identity.user_id,
    title,
    appointment_type: normalizedAppointmentType,
    status: asString(payload.status) || 'scheduled',
    start_at: parsedStartAt.toISOString(),
    end_at: parsedEndAt ? parsedEndAt.toISOString() : null,
    location: asString(payload.location),
    notes: asString(payload.notes),
    metadata: appointmentMetadata,
  }).select('*').single();

  if (error || !data?.id) {
    if (
      asString((error as Record<string, unknown>)?.code) === '23P01' ||
      String((error as Record<string, unknown>)?.message || '').includes('internal_crm_appointments_owner_no_active_overlap')
    ) {
      throw {
        status: 409,
        code: 'slot_unavailable',
        message: 'Este horário já possui um compromisso ativo.',
        error,
      };
    }

    throw { status: 500, code: 'appointment_upsert_failed', error };
  }

  await schema.from('clients').update({ updated_at: nowIso() }).eq('id', clientId);

  let dealForAppointment = data.deal_id
    ? (await schema.from('deals').select('*').eq('id', data.deal_id).maybeSingle()).data
    : null;

  if (dealForAppointment?.id) {
    const commercialContextPatch = buildAppointmentCommercialContextPatch({
      appointmentType: data.appointment_type,
      appointmentStatus: data.status,
      startAt: data.start_at,
      eventAt: nowIso(),
    });

    const { data: updatedDeal, error: dealUpdateError } = await schema
      .from('deals')
      .update({
        commercial_context: mergeRecord(dealForAppointment.commercial_context, commercialContextPatch),
        updated_at: nowIso(),
      })
      .eq('id', dealForAppointment.id)
      .select('*')
      .single();

    if (dealUpdateError || !updatedDeal?.id) {
      throw { status: 500, code: 'deal_context_update_failed', error: dealUpdateError };
    }

    dealForAppointment = updatedDeal;
  }

  const shouldMovePipelineOnSave = asBoolean(payload.move_pipeline_on_save, false);
  const appointmentKind = classifyAppointmentCommercialKind(data.appointment_type);
  const appointmentStageCode =
    shouldMovePipelineOnSave && appointmentKind === 'meeting' && data.status === 'done' ? 'reuniao_realizada' :
    shouldMovePipelineOnSave && appointmentKind === 'meeting' && ['scheduled', 'confirmed'].includes(String(data.status || '')) ? 'reuniao_marcada' :
    null;

  if (dealForAppointment?.id && appointmentStageCode) {
    await applyDealStageChange(schema, {
      deal: dealForAppointment,
      stage_code: appointmentStageCode,
      notes: `appointment_status:${String(data.status || '')}`,
      changed_by_user_id: identity.user_id,
    });
  }

  const appointmentEventAt = nowIso();
  const appointmentEventBase = {
    client_id: clientId,
    deal_id: asString(data.deal_id),
    appointment_id: String(data.id),
    conversation_id: asString(payload.conversation_id) || asString(latestWhatsappConversation?.id),
    appointment_type: asString(data.appointment_type) || 'call',
    appointment_start_at: asString(data.start_at),
    whatsapp_instance_id: resolvedAppointmentWhatsappInstanceId,
    link_reuniao: asString(asRecord(data.metadata).meeting_link),
    link_agendamento: asString(asRecord(data.metadata).scheduling_link),
  };

  const beforeStartAt = asString(before?.start_at);
  const isRescheduled = Boolean(before?.id) && beforeStartAt !== asString(data.start_at);
  const statusChanged = Boolean(before?.id) && asString(before?.status) !== asString(data.status);
  const shouldProcessAutomationDueNow = asBoolean(payload.process_automation_due_now, true);
  const appointmentStartEventKey = asString(data.start_at) || appointmentEventAt;

  if (!before?.id || isRescheduled || (statusChanged && ['scheduled', 'confirmed'].includes(String(data.status || '')))) {
    if (isRescheduled) {
      await queueAutomationEvent(serviceClient, 'appointment_rescheduled', {
        ...appointmentEventBase,
        event_at: appointmentEventAt,
        event_key: `appointment_rescheduled:${String(data.id)}:${appointmentStartEventKey}`,
      }, { processDueNow: shouldProcessAutomationDueNow });
    }

    await queueAutomationEvent(serviceClient, 'appointment_scheduled', {
      ...appointmentEventBase,
      event_at: appointmentEventAt,
      event_key: `appointment_scheduled:${String(data.id)}:${appointmentStartEventKey}`,
    }, { processDueNow: shouldProcessAutomationDueNow });
  }

  if (statusChanged && String(data.status || '') === 'canceled') {
    await queueAutomationEvent(serviceClient, 'appointment_canceled', {
      ...appointmentEventBase,
      event_at: nowIso(),
      event_key: `appointment_canceled:${String(data.id)}`,
    }, { processDueNow: shouldProcessAutomationDueNow });
  }

  if (statusChanged && String(data.status || '') === 'done') {
    await queueAutomationEvent(serviceClient, 'appointment_done', {
      ...appointmentEventBase,
      event_at: nowIso(),
      event_key: `appointment_done:${String(data.id)}`,
    }, { processDueNow: shouldProcessAutomationDueNow });
  }

  if (statusChanged && String(data.status || '') === 'no_show') {
    await queueAutomationEvent(serviceClient, 'appointment_no_show', {
      ...appointmentEventBase,
      event_at: nowIso(),
      event_key: `appointment_no_show:${String(data.id)}`,
    }, { processDueNow: shouldProcessAutomationDueNow });
  }

  if (dealForAppointment?.id && appointmentStageCode) {
    try {
      await syncTrackingBridgeFromDeal(serviceClient, {
        internalDealId: String(dealForAppointment.id),
        stageCode: appointmentStageCode,
        syncedAt: nowIso(),
      });
    } catch (error) {
      console.warn('[internal-crm-api] appointment_bridge_sync_failed', {
        appointment_id: String(data.id),
        deal_id: String(dealForAppointment.id),
        stage_code: appointmentStageCode,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await writeAuditLog(serviceClient, identity, 'upsert_appointment', req, {
    target_type: 'appointment',
    target_id: String(data.id),
    client_id: clientId,
    deal_id: asString(data.deal_id),
    before,
    after: data,
  });

  return { ok: true, appointment: data };
}

function resolveArkanCadenceAfterCall(step: string | null, outcome: string) {
  if (outcome !== 'no_answer') {
    return { nextStep: step || 'initial_5m', nextCallAt: null as string | null, messageKey: null as string | null, status: outcome };
  }

  const currentStep = step || 'initial_5m';
  if (currentStep === 'initial_5m') {
    return {
      nextStep: '2h',
      nextCallAt: addMinutesIso(nowIso(), 120),
      messageKey: 'arkan_contact_message_1',
      status: 'active',
    };
  }
  if (currentStep === '2h') {
    return {
      nextStep: '24h',
      nextCallAt: addMinutesIso(nowIso(), 24 * 60),
      messageKey: null,
      status: 'active',
    };
  }
  if (currentStep === '24h') {
    return {
      nextStep: '48h',
      nextCallAt: addMinutesIso(nowIso(), 24 * 60),
      messageKey: 'arkan_contact_message_24h',
      status: 'active',
    };
  }
  if (currentStep === '48h') {
    return {
      nextStep: '72h',
      nextCallAt: addMinutesIso(nowIso(), 24 * 60),
      messageKey: 'arkan_contact_message_48h',
      status: 'active',
    };
  }
  if (currentStep === '72h') {
    return {
      nextStep: 'recovery_15d',
      nextCallAt: addMinutesIso(nowIso(), 15 * 24 * 60),
      messageKey: 'arkan_contact_message_72h',
      status: 'closed_door',
    };
  }
  if (currentStep === 'recovery_15d') {
    return {
      nextStep: 'recovery_30d',
      nextCallAt: addMinutesIso(nowIso(), 15 * 24 * 60),
      messageKey: null,
      status: 'recovery_30d',
    };
  }
  return {
    nextStep: 'lost_no_response',
    nextCallAt: null,
    messageKey: null,
    status: 'lost_no_response',
  };
}

async function recordCallOutcome(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const clientId = asString(payload.client_id);
  const dealId = asString(payload.deal_id);
  const appointmentId = asString(payload.appointment_id);
  const outcome = asString(payload.outcome) || 'no_answer';
  const method = asString(payload.method) || 'phone';
  if (!clientId || !dealId) throw { status: 400, code: 'invalid_payload' };

  if (!['no_answer', 'answered', 'reschedule', 'invalid_number', 'no_interest'].includes(outcome)) {
    throw { status: 400, code: 'invalid_payload' };
  }

  const { data: deal, error: dealError } = await schema.from('deals').select('*').eq('id', dealId).maybeSingle();
  if (dealError) throw { status: 500, code: 'deal_query_failed', error: dealError };
  if (!deal?.id) throw { status: 404, code: 'not_found' };

  const { data: client, error: clientError } = await schema.from('clients').select('*').eq('id', clientId).maybeSingle();
  if (clientError) throw { status: 500, code: 'client_query_failed', error: clientError };
  if (!client?.id) throw { status: 404, code: 'not_found' };

  const beforeAppointment = appointmentId
    ? (await schema.from('appointments').select('*').eq('id', appointmentId).maybeSingle()).data
    : null;

  const existingContext = asRecord(deal.commercial_context);
  const existingArkanContext = asRecord(existingContext.arkan);
  const existingCadence = asRecord(existingArkanContext.contact_cadence);
  const providedCadenceStep = asString(payload.cadence_step) || asString(existingCadence.current_step) || 'initial_5m';
  const attemptCount = Math.max(1, Math.min(10, asNumber(payload.attempt_count, 1)));
  const now = nowIso();
  const qualification = asRecord(payload.qualification);
  const mqlGradeRaw = payload.mql_grade ?? qualification.mql_grade;
  const mqlGrade = mqlGradeRaw == null || mqlGradeRaw === ''
    ? null
    : Math.trunc(asNumber(mqlGradeRaw, 0));

  if (mqlGrade != null && ![1, 2, 3, 4].includes(mqlGrade)) {
    throw { status: 400, code: 'invalid_payload', message: 'mql_grade deve ser 1, 2, 3 ou 4.' };
  }

  let nextCallAt = asString(payload.next_call_at);
  let messageKey: string | null = null;
  let nextStep = providedCadenceStep;
  let cadenceStatus = outcome;

  if (outcome === 'no_answer') {
    const cadence = resolveArkanCadenceAfterCall(providedCadenceStep, outcome);
    nextStep = cadence.nextStep;
    nextCallAt = cadence.nextCallAt;
    messageKey = cadence.messageKey;
    cadenceStatus = cadence.status;
  } else if (outcome === 'answered') {
    cadenceStatus = asBoolean(payload.move_to_mql, false) ? 'qualified' : 'responded';
    nextCallAt = null;
  } else if (outcome === 'reschedule') {
    cadenceStatus = 'paused';
    if (!nextCallAt) throw { status: 400, code: 'invalid_payload', message: 'next_call_at obrigatorio para reagendamento.' };
  } else {
    cadenceStatus = outcome === 'invalid_number' ? 'stopped' : 'stopped';
    nextCallAt = null;
  }

  let updatedAppointment = beforeAppointment;
  if (beforeAppointment?.id) {
    const nextAppointmentMetadata = mergeRecord(beforeAppointment.metadata, {
      commercial_kind: 'call',
      call_method: method,
      call_outcome: outcome,
      call_attempt_count: attemptCount,
      cadence_step: providedCadenceStep,
      recorded_at: now,
    });
    const { data, error } = await schema
      .from('appointments')
      .update({
        status: outcome === 'reschedule' ? 'scheduled' : outcome === 'invalid_number' || outcome === 'no_interest' ? 'canceled' : 'done',
        notes: asString(payload.notes) || asString(beforeAppointment.notes),
        metadata: nextAppointmentMetadata,
        updated_at: now,
      })
      .eq('id', beforeAppointment.id)
      .select('*')
      .single();
    if (error || !data?.id) throw { status: 500, code: 'appointment_update_failed', error };
    updatedAppointment = data;
  }

  let nextAppointment = null;
  if (nextCallAt) {
    const parsedNextCallAt = new Date(nextCallAt);
    if (Number.isNaN(parsedNextCallAt.getTime())) throw { status: 400, code: 'invalid_payload' };
    const endAt = new Date(parsedNextCallAt.getTime() + 30 * 60_000).toISOString();
    const companyName = asString(client.company_name) || asString(client.primary_contact_name) || 'Lead';
    const { data, error } = await schema.from('appointments').insert({
      client_id: clientId,
      deal_id: dealId,
      owner_user_id: asString(deal.owner_user_id) || asString(client.owner_user_id) || identity.user_id,
      title: `Chamada ARKAN - ${companyName}`,
      appointment_type: 'call',
      status: 'scheduled',
      start_at: parsedNextCallAt.toISOString(),
      end_at: endAt,
      metadata: {
        commercial_kind: 'call',
        cadence_step: nextStep,
        created_by_flow: 'arkan_contact_cadence',
        previous_call_outcome: outcome,
      },
    }).select('*').single();
    if (error || !data?.id) throw { status: 500, code: 'next_call_insert_failed', error };
    nextAppointment = data;
  }

  const nextQualification = mqlGrade
    ? mergeRecord(asRecord(existingArkanContext.qualification), {
        ...qualification,
        mql_grade: mqlGrade,
        updated_at: now,
      })
    : mergeRecord(asRecord(existingArkanContext.qualification), qualification);

  const nextCommercialContext = mergeRecord(existingContext, {
    arkan: mergeRecord(existingArkanContext, {
      contact_cadence: mergeRecord(existingCadence, {
        status: cadenceStatus,
        current_step: nextStep,
        last_call_result: outcome,
        last_call_method: method,
        call_attempt_count: asNumber(existingCadence.call_attempt_count, 0) + attemptCount,
        last_message_key: messageKey || asString(existingCadence.last_message_key),
        last_call_at: now,
        next_call_at: nextCallAt,
      }),
      ...(Object.keys(nextQualification).length > 0 ? { qualification: nextQualification } : {}),
    }),
  });

  const { data: updatedDeal, error: updateDealError } = await schema
    .from('deals')
    .update({
      commercial_context: nextCommercialContext,
      updated_at: now,
    })
    .eq('id', dealId)
    .select('*')
    .single();
  if (updateDealError || !updatedDeal?.id) throw { status: 500, code: 'deal_context_update_failed', error: updateDealError };

  let finalDeal = updatedDeal;
  const currentStage = resolveBlueprintStageCode(updatedDeal.stage_code, 'novo_lead');
  const shouldMoveToTrying = outcome === 'no_answer' && currentStage === 'novo_lead' && asBoolean(payload.move_to_tentando_contato, true);
  const shouldMoveToMql = outcome === 'answered' && asBoolean(payload.move_to_mql, false);

  if (shouldMoveToTrying || shouldMoveToMql) {
    finalDeal = await applyDealStageChange(schema, {
      deal: updatedDeal,
      stage_code: shouldMoveToMql ? 'mql' : 'tentando_contato',
      notes: shouldMoveToMql ? 'call_outcome:qualified_mql' : 'call_outcome:no_answer',
      changed_by_user_id: identity.user_id,
    });
  }

  const latestWhatsappConversation = await findLatestWhatsappConversationForClient(schema, clientId);
  const eventBase = {
    client_id: clientId,
    deal_id: dealId,
    appointment_id: asString(updatedAppointment?.id) || appointmentId,
    conversation_id: asString(payload.conversation_id) || asString(latestWhatsappConversation?.id),
    cadence_step: providedCadenceStep,
    next_cadence_step: nextStep,
    cadence_message_key: messageKey,
    nome: asString(client.primary_contact_name) || asString(client.company_name),
    empresa: asString(client.company_name),
    primary_phone: asString(client.primary_phone),
    whatsapp_instance_id:
      asString(payload.whatsapp_instance_id) ||
      asString(asRecord(latestWhatsappConversation?.metadata).whatsapp_instance_id) ||
      asString(latestWhatsappConversation?.whatsapp_instance_id),
    event_at: now,
  };

  const automation: unknown[] = [];
  if (messageKey) {
    automation.push(await queueAutomationEvent(serviceClient, 'call_no_answer', {
      ...eventBase,
      event_key: `call_no_answer:${dealId}:${providedCadenceStep}:${now}`,
    }, { processDueNow: true }));
  }

  if (outcome === 'answered') {
    automation.push(await queueAutomationEvent(serviceClient, 'call_answered', {
      ...eventBase,
      event_key: `call_answered:${dealId}:${now}`,
    }, { processDueNow: true }));
  }

  await writeAuditLog(serviceClient, identity, 'record_call_outcome', req, {
    target_type: 'deal',
    target_id: dealId,
    client_id: clientId,
    deal_id: dealId,
    before: {
      deal,
      appointment: beforeAppointment,
    },
    after: {
      deal: finalDeal,
      appointment: updatedAppointment,
      next_appointment: nextAppointment,
      outcome,
    },
  });

  return {
    ok: true,
    deal: finalDeal,
    appointment: updatedAppointment,
    next_appointment: nextAppointment,
    automation,
  };
}

async function deleteAppointment(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const appointmentId = asString(payload.appointment_id);
  if (!appointmentId) throw { status: 400, code: 'missing_appointment_id' };

  const schema = crmSchema(serviceClient);
  const { data: existing } = await schema
    .from('appointments')
    .select('id, title, client_id')
    .eq('id', appointmentId)
    .maybeSingle();

  if (!existing) throw { status: 404, code: 'appointment_not_found' };

  const { error } = await schema.from('appointments').delete().eq('id', appointmentId);
  if (error) throw { status: 500, code: 'delete_appointment_failed', error };

  await writeAuditLog(serviceClient, identity, 'delete_appointment', req, {
    appointment_id: appointmentId,
    title: existing.title,
  });

  return { ok: true, deleted_appointment_id: appointmentId };
}

async function getGoogleCalendarStatus(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
) {
  const connection = await getGoogleCalendarConnection(serviceClient, identity.user_id);
  return {
    ok: true,
    connected: Boolean(connection),
    connection: connection
      ? {
          account_email: connection.account_email,
          account_name: connection.account_name,
          calendar_id: connection.calendar_id,
          token_expires_at: connection.token_expires_at,
          connected_at: connection.connected_at,
        }
      : null,
  };
}

async function getGoogleCalendarOAuthUrl(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
) {
  const { clientId } = await resolveGoogleOAuthConfig(serviceClient);
  const { supabaseUrl } = getSupabaseEnv();
  const appOriginFallback = safeAsOrigin(resolveAppUrl(), 'http://localhost:5173');
  const redirectOrigin = safeAsOrigin(asString(payload.redirect_url), appOriginFallback);
  const redirectUri = `${supabaseUrl.replace(/\/$/, '')}/functions/v1/internal-crm-google-callback`;

  const scope = [
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'openid',
  ].join(' ');

  const state = btoa(
    JSON.stringify({
      source: 'internal_crm_google_calendar',
      user_id: identity.user_id,
      redirect_url: redirectOrigin,
      nonce: crypto.randomUUID(),
      issued_at: nowIso(),
    }),
  );

  const authUrl =
    `https://accounts.google.com/o/oauth2/v2/auth?` +
    `client_id=${encodeURIComponent(clientId)}&` +
    `redirect_uri=${encodeURIComponent(redirectUri)}&` +
    `response_type=code&` +
    `scope=${encodeURIComponent(scope)}&` +
    `access_type=offline&` +
    `prompt=consent&` +
    `state=${encodeURIComponent(state)}`;

  return {
    ok: true,
    auth_url: authUrl,
    redirect_uri: redirectUri,
  };
}

async function disconnectGoogleCalendar(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const before = await getGoogleCalendarConnection(serviceClient, identity.user_id);

  const { error } = await schema
    .from('google_calendar_connections')
    .delete()
    .eq('user_id', identity.user_id);

  if (error) throw { status: 500, code: 'google_calendar_disconnect_failed', error };

  await schema
    .from('appointments')
    .update({
      google_sync_status: 'disconnected',
      google_sync_error: 'calendar_disconnected',
      google_last_synced_at: nowIso(),
      updated_at: nowIso(),
    })
    .eq('owner_user_id', identity.user_id)
    .not('google_event_id', 'is', null);

  await writeAuditLog(serviceClient, identity, 'disconnect_google_calendar', req, {
    target_type: 'google_calendar_connection',
    target_id: identity.user_id,
    after: { disconnected: Boolean(before) },
  });

  return {
    ok: true,
    disconnected: Boolean(before),
  };
}

async function syncAppointmentGoogleCalendar(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const appointmentId = asString(payload.appointment_id);
  if (!appointmentId) throw { status: 400, code: 'invalid_payload' };

  const { data: appointment, error: appointmentError } = await schema
    .from('appointments')
    .select('*')
    .eq('id', appointmentId)
    .maybeSingle();

  if (appointmentError) throw { status: 500, code: 'appointment_query_failed', error: appointmentError };
  if (!appointment?.id) throw { status: 404, code: 'not_found' };

  const connection = await getGoogleCalendarConnection(serviceClient, identity.user_id);
  if (!connection) throw { status: 409, code: 'google_calendar_not_connected' };

  let refreshedConnection = connection;
  try {
    refreshedConnection = await refreshGoogleCalendarAccessToken(serviceClient, connection);
  } catch (error) {
    await schema
      .from('appointments')
      .update({
        google_sync_status: 'error',
        google_sync_error: 'google_calendar_reauth_required',
        google_last_synced_at: nowIso(),
        updated_at: nowIso(),
      })
      .eq('id', appointmentId);
    throw error;
  }

  const { data: client } = await schema
    .from('clients')
    .select('id, company_name, primary_contact_name, primary_email')
    .eq('id', appointment.client_id)
    .maybeSingle();

  const calendarId = asString(payload.calendar_id) || refreshedConnection.calendar_id || 'primary';
  const notifyAttendees = asBoolean(payload.notify_attendees, false);
  const createMeet = asBoolean(payload.create_meet, false);
  const summary = asString(payload.summary) || asString(appointment.title) || 'Compromisso CRM Interno';
  const startAtIso = asString(appointment.start_at);
  const endAtIso = asString(appointment.end_at) ||
    (startAtIso ? new Date(new Date(startAtIso).getTime() + 60 * 60 * 1000).toISOString() : null);

  if (!startAtIso || !endAtIso) throw { status: 400, code: 'invalid_payload' };

  const eventPayload: Record<string, unknown> = {
    summary,
    description: buildGoogleEventDescription(appointment, isRecord(client) ? client : null),
    location: asString(appointment.location),
    start: {
      dateTime: startAtIso,
      timeZone: 'America/Sao_Paulo',
    },
    end: {
      dateTime: endAtIso,
      timeZone: 'America/Sao_Paulo',
    },
    attendees: asString(client?.primary_email) ? [{ email: asString(client?.primary_email) }] : [],
    extendedProperties: {
      private: {
        internal_crm_appointment_id: String(appointment.id),
        internal_crm_client_id: String(appointment.client_id),
      },
    },
  };

  if (createMeet) {
    eventPayload.conferenceData = {
      createRequest: {
        requestId: crypto.randomUUID(),
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    };
  }

  const sendUpdates = notifyAttendees ? 'all' : 'none';
  const conferenceParam = createMeet ? '&conferenceDataVersion=1' : '';

  try {
    const existingEventId = asString(appointment.google_event_id);
    const eventResponse = existingEventId
      ? await googleCalendarRequest(
          refreshedConnection.access_token,
          `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(existingEventId)}?sendUpdates=${sendUpdates}${conferenceParam}`,
          {
            method: 'PATCH',
            body: JSON.stringify(eventPayload),
          },
        )
      : await googleCalendarRequest(
          refreshedConnection.access_token,
          `/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=${sendUpdates}${conferenceParam}`,
          {
            method: 'POST',
            body: JSON.stringify(eventPayload),
          },
        );

    const googleEventId = asString(eventResponse.id);
    if (!googleEventId) {
      throw { status: 502, code: 'google_calendar_event_id_missing', details: eventResponse };
    }

    const { data: updatedAppointment, error: updateError } = await schema
      .from('appointments')
      .update({
        owner_user_id: asString(appointment.owner_user_id) || identity.user_id,
        source: asString(appointment.source) || 'internal',
        google_event_id: googleEventId,
        google_calendar_id: calendarId,
        google_sync_status: 'synced',
        google_last_synced_at: nowIso(),
        google_sync_error: null,
        updated_at: nowIso(),
      })
      .eq('id', appointmentId)
      .select('*')
      .single();

    if (updateError || !updatedAppointment?.id) {
      throw { status: 500, code: 'appointment_google_sync_update_failed', error: updateError };
    }

    await writeAuditLog(serviceClient, identity, 'sync_appointment_google_calendar', req, {
      target_type: 'appointment',
      target_id: appointmentId,
      client_id: asString(updatedAppointment.client_id),
      deal_id: asString(updatedAppointment.deal_id),
      after: {
        google_event_id: googleEventId,
        google_calendar_id: calendarId,
        html_link: asString(eventResponse.htmlLink),
      },
    });

    return {
      ok: true,
      appointment: updatedAppointment,
      event: {
        id: googleEventId,
        html_link: asString(eventResponse.htmlLink),
        status: asString(eventResponse.status),
      },
    };
  } catch (error) {
    const syncError = asString((error as Record<string, unknown>)?.message) || 'google_calendar_sync_failed';
    await schema
      .from('appointments')
      .update({
        google_sync_status: 'error',
        google_sync_error: syncError,
        google_last_synced_at: nowIso(),
        updated_at: nowIso(),
      })
      .eq('id', appointmentId);

    throw error;
  }
}

async function importGoogleCalendarEvents(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const connection = await getGoogleCalendarConnection(serviceClient, identity.user_id);
  if (!connection) throw { status: 409, code: 'google_calendar_not_connected' };

  const refreshedConnection = await refreshGoogleCalendarAccessToken(serviceClient, connection);
  const calendarId = asString(payload.calendar_id) || refreshedConnection.calendar_id || 'primary';

  const now = new Date();
  const fallbackFrom = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const fallbackTo = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
  const fromDate = asString(payload.date_from) ? new Date(String(payload.date_from)) : fallbackFrom;
  const toDate = asString(payload.date_to) ? new Date(String(payload.date_to)) : fallbackTo;
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw { status: 400, code: 'invalid_payload' };
  }

  const maxResults = clamp(asNumber(payload.max_results, 100), 10, 250);
  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy: 'startTime',
    timeMin: fromDate.toISOString(),
    timeMax: toDate.toISOString(),
    maxResults: String(maxResults),
  });

  const googleEventsPayload = await googleCalendarRequest(
    refreshedConnection.access_token,
    `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
    { method: 'GET' },
  );

  const eventItems = Array.isArray(googleEventsPayload.items)
    ? googleEventsPayload.items.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];

  const defaultClientId = asString(payload.default_client_id);
  const { data: clientsByEmail } = await schema
    .from('clients')
    .select('id, primary_email')
    .not('primary_email', 'is', null)
    .limit(1000);

  const emailToClientId = new Map<string, string>();
  for (const client of clientsByEmail || []) {
    const email = asString(client.primary_email);
    if (!email) continue;
    emailToClientId.set(email.toLowerCase(), String(client.id));
  }

  let importedCount = 0;
  let updatedCount = 0;
  let canceledCount = 0;
  let skippedCount = 0;

  for (const event of eventItems) {
    const eventId = asString(event.id);
    if (!eventId) {
      skippedCount += 1;
      continue;
    }

    const { data: existingAppointment } = await schema
      .from('appointments')
      .select('*')
      .eq('owner_user_id', identity.user_id)
      .eq('google_calendar_id', calendarId)
      .eq('google_event_id', eventId)
      .maybeSingle();

    const eventStatus = asString(event.status) || 'confirmed';
    if (eventStatus === 'cancelled') {
      if (existingAppointment?.id) {
        await schema
          .from('appointments')
          .update({
            status: 'canceled',
            google_sync_status: 'synced',
            google_last_synced_at: nowIso(),
            google_sync_error: null,
            updated_at: nowIso(),
          })
          .eq('id', existingAppointment.id);
        canceledCount += 1;
      } else {
        skippedCount += 1;
      }
      continue;
    }

    const start = isRecord(event.start) ? event.start : {};
    const end = isRecord(event.end) ? event.end : {};
    const startAt = asString(start.dateTime);
    const endAt = asString(end.dateTime);
    if (!startAt) {
      skippedCount += 1;
      continue;
    }

    let clientId = defaultClientId || asString(existingAppointment?.client_id);
    if (!clientId) {
      const attendees = Array.isArray(event.attendees) ? event.attendees : [];
      for (const attendee of attendees) {
        if (!isRecord(attendee)) continue;
        const attendeeEmail = asString(attendee.email);
        if (!attendeeEmail) continue;
        const matchedClientId = emailToClientId.get(attendeeEmail.toLowerCase());
        if (matchedClientId) {
          clientId = matchedClientId;
          break;
        }
      }
    }

    if (!clientId) {
      skippedCount += 1;
      continue;
    }

    const normalizedEndAt = endAt || new Date(new Date(startAt).getTime() + 60 * 60 * 1000).toISOString();
    const appointmentStatus = mapGoogleEventStatusToAppointmentStatus(eventStatus, normalizedEndAt);

    const upsertPayload = {
      id: asString(existingAppointment?.id) || undefined,
      client_id: clientId,
      deal_id: asString(existingAppointment?.deal_id),
      owner_user_id: identity.user_id,
      title: asString(event.summary) || 'Compromisso Google Calendar',
      appointment_type: asString(payload.default_appointment_type) || asString(existingAppointment?.appointment_type) || 'meeting',
      status: appointmentStatus,
      start_at: new Date(startAt).toISOString(),
      end_at: new Date(normalizedEndAt).toISOString(),
      location: asString(event.location),
      notes: asString(event.description),
      source: 'google',
      google_event_id: eventId,
      google_calendar_id: calendarId,
      google_sync_status: 'synced',
      google_last_synced_at: nowIso(),
      google_sync_error: null,
    };

    const { data: appointment, error: upsertError } = await schema
      .from('appointments')
      .upsert(upsertPayload)
      .select('*')
      .single();

    if (upsertError || !appointment?.id) {
      skippedCount += 1;
      continue;
    }

    if (existingAppointment?.id) {
      updatedCount += 1;
    } else {
      importedCount += 1;
    }
  }

  await writeAuditLog(serviceClient, identity, 'import_google_calendar_events', req, {
    target_type: 'google_calendar_connection',
    target_id: identity.user_id,
    after: {
      calendar_id: calendarId,
      imported_count: importedCount,
      updated_count: updatedCount,
      canceled_count: canceledCount,
      skipped_count: skippedCount,
    },
  });

  return {
    ok: true,
    calendar_id: calendarId,
    total_events: eventItems.length,
    imported_count: importedCount,
    updated_count: updatedCount,
    canceled_count: canceledCount,
    skipped_count: skippedCount,
  };
}

async function enqueueAgentJob(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const jobType = asString(payload.job_type);
  const allowedJobTypes = new Set(['qualification', 'follow_up', 'broadcast_assistant', 'onboarding']);
  if (!jobType || !allowedJobTypes.has(jobType)) throw { status: 400, code: 'invalid_payload' };

  const scheduledAtRaw = asString(payload.scheduled_at) || nowIso();
  const parsedScheduledAt = new Date(scheduledAtRaw);
  if (Number.isNaN(parsedScheduledAt.getTime())) throw { status: 400, code: 'invalid_payload' };

  const { data, error } = await schema.from('scheduled_agent_jobs').insert({
    job_type: jobType,
    client_id: asString(payload.client_id),
    conversation_id: asString(payload.conversation_id),
    deal_id: asString(payload.deal_id),
    status: 'pending',
    scheduled_at: parsedScheduledAt.toISOString(),
    payload: isRecord(payload.payload) ? payload.payload : {},
  }).select('*').single();

  if (error || !data?.id) throw { status: 500, code: 'agent_job_insert_failed', error };

  await writeAuditLog(serviceClient, identity, 'enqueue_agent_job', req, {
    target_type: 'agent_job',
    target_id: String(data.id),
    client_id: asString(data.client_id),
    deal_id: asString(data.deal_id),
    after: data,
  });

  return { ok: true, job: data };
}

async function listAiSettings(serviceClient: ReturnType<typeof createClient>) {
  const schema = crmSchema(serviceClient);
  const [{ data: settings }, { data: stageConfigs }, { data: pendingJobs }] = await Promise.all([
    schema.from('ai_settings').select('*').order('created_at', { ascending: true }).limit(1).maybeSingle(),
    schema.from('ai_stage_config').select('*').order('stage_code', { ascending: true }),
    schema.from('scheduled_agent_jobs').select('id, job_type, status, scheduled_at, client_id').eq('status', 'pending').order('scheduled_at', { ascending: true }).limit(20),
  ]);

  return {
    ...(settings || {
      id: 'default',
      is_enabled: false,
      qualification_enabled: false,
      follow_up_enabled: false,
      broadcast_assistant_enabled: false,
      onboarding_assistant_enabled: false,
      model: null,
      timezone: 'America/Sao_Paulo',
      default_prompt: null,
      metadata: {},
    }),
    stage_configs: stageConfigs || [],
    pending_jobs: pendingJobs || [],
  };
}

async function listAiActionLogs(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  const limit = clamp(asNumber(payload.limit, 50), 1, 200);

  const { data, error } = await schema
    .from('ai_action_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) throw { status: 500, code: 'ai_action_logs_query_failed', error };

  const rows = data || [];
  if (rows.length === 0) return [];

  const clientIds = Array.from(
    new Set(rows.map((row) => asString(row.client_id)).filter((id): id is string => Boolean(id))),
  );

  let clientNameById = new Map<string, string>();
  if (clientIds.length > 0) {
    const { data: clients } = await schema.from('clients').select('id, company_name').in('id', clientIds);
    clientNameById = new Map((clients || []).map((client) => [String(client.id), String(client.company_name || '')]));
  }

  return rows.map((row) => ({
    ...row,
    client_company_name: asString(row.client_id) ? clientNameById.get(String(row.client_id)) || null : null,
  }));
}

async function upsertAiSettings(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const existing = await schema.from('ai_settings').select('*').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const settingsId = asString(payload.id) || existing.data?.id;

  const { data, error } = await schema.from('ai_settings').upsert({
    id: settingsId || undefined,
    is_enabled: asBoolean(payload.is_enabled, false),
    qualification_enabled: asBoolean(payload.qualification_enabled, false),
    follow_up_enabled: asBoolean(payload.follow_up_enabled, false),
    broadcast_assistant_enabled: asBoolean(payload.broadcast_assistant_enabled, false),
    onboarding_assistant_enabled: asBoolean(payload.onboarding_assistant_enabled, false),
    model: asString(payload.model),
    timezone: asString(payload.timezone) || 'America/Sao_Paulo',
    default_prompt: asString(payload.default_prompt),
    metadata: isRecord(payload.metadata) ? payload.metadata : {},
  }).select('*').single();

  if (error || !data?.id) throw { status: 500, code: 'ai_settings_upsert_failed', error };

  if (Array.isArray(payload.stage_configs)) {
    await schema.from('ai_stage_config').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    const stageConfigs = payload.stage_configs.filter((item) => isRecord(item));
    if (stageConfigs.length > 0) {
      await schema.from('ai_stage_config').insert(stageConfigs.map((item) => ({
        stage_code: asString(item.stage_code),
        is_enabled: asBoolean(item.is_enabled, true),
        system_prompt: asString(item.system_prompt),
        prompt_version: Math.max(1, asNumber(item.prompt_version, 1)),
        metadata: isRecord(item.metadata) ? item.metadata : {},
      })));
    }
  }

  await writeAuditLog(serviceClient, identity, 'upsert_ai_settings', req, {
    target_type: 'ai_settings',
    target_id: String(data.id),
    after: data,
  });

  return { ok: true, settings: await listAiSettings(serviceClient) };
}

function deriveOfferReadyEvents(
  beforeDeal: Record<string, unknown>,
  afterDeal: Record<string, unknown>,
  payload: Record<string, unknown>,
) {
  const events: Array<{ offer_code: string; event_at: string }> = [];
  const beforeContext = asRecord(beforeDeal.commercial_context);
  const afterContext = asRecord(afterDeal.commercial_context);
  const now = nowIso();

  const explicitOfferCode = asString(payload.offer_code) || asString(payload.next_offer_code);
  if (explicitOfferCode) {
    events.push({
      offer_code: explicitOfferCode,
      event_at: asString(payload.offer_at) || asString(payload.next_offer_at) || now,
    });
  }

  const beforeSessions = asNumber(beforeContext.mentorship_sessions_completed, 0);
  const afterSessions = asNumber(afterContext.mentorship_sessions_completed, 0);
  const mentorshipVariant = asString(afterDeal.mentorship_variant);
  const targetSessions = mentorshipTargetFromVariant(mentorshipVariant);
  if (mentorshipVariant === 'mentoria_1000_1_encontro' && afterSessions >= 1 && beforeSessions < 1) {
    events.push({ offer_code: 'upgrade_mentoria_500', event_at: now });
  }
  if (targetSessions > 0 && afterSessions >= targetSessions && beforeSessions < targetSessions) {
    events.push({ offer_code: 'solarzap_plan', event_at: now });
  }

  const beforeSoftware = asString(beforeDeal.software_status) || 'not_offered';
  const afterSoftware = asString(afterDeal.software_status) || beforeSoftware;
  if (['accepted', 'signed'].includes(afterSoftware) && !['accepted', 'signed'].includes(beforeSoftware)) {
    events.push({ offer_code: 'landing_page', event_at: now });
    events.push({ offer_code: 'mentoria_3x1000', event_at: addMinutesIso(now, 7 * 24 * 60) });
  }

  const beforeLanding = asString(beforeDeal.landing_page_status) || 'not_offered';
  const afterLanding = asString(afterDeal.landing_page_status) || beforeLanding;
  if (afterLanding === 'delivered' && beforeLanding !== 'delivered') {
    events.push({ offer_code: 'trafego_pago', event_at: now });
  }
  if (afterLanding === 'declined' && beforeLanding !== 'declined') {
    events.push({ offer_code: 'trafego_after_lp_declined', event_at: addMinutesIso(now, 7 * 24 * 60) });
  }

  const beforeTrial = asString(beforeDeal.trial_status) || 'not_offered';
  const afterTrial = asString(afterDeal.trial_status) || beforeTrial;
  if (afterTrial === 'accepted' && beforeTrial !== 'accepted') {
    events.push({
      offer_code: 'mentoria_4x1200',
      event_at: asString(afterContext.trial_ends_at) || addMinutesIso(now, 7 * 24 * 60),
    });
  }

  const beforeDeclinedOffer = asString(beforeContext.last_declined_offer_code);
  const afterDeclinedOffer = asString(afterContext.last_declined_offer_code);
  if (afterDeclinedOffer === 'mentoria_3x1000' && beforeDeclinedOffer !== 'mentoria_3x1000') {
    events.push({
      offer_code: 'landing_page_after_mentoria_declined',
      event_at: addMinutesIso(now, 3 * 24 * 60),
    });
  }

  const unique = new Map<string, { offer_code: string; event_at: string }>();
  for (const event of events) {
    unique.set(`${event.offer_code}:${event.event_at}`, event);
  }

  return Array.from(unique.values()).sort((left, right) => {
    const leftTime = new Date(left.event_at).getTime();
    const rightTime = new Date(right.event_at).getTime();
    return leftTime - rightTime;
  });
}

async function listAutomationRules(serviceClient: ReturnType<typeof createClient>) {
  const { data, error } = await crmSchema(serviceClient)
    .from('automation_rules')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });

  if (error) throw { status: 500, code: 'automation_rules_query_failed', error };
  return data || [];
}

async function upsertAutomationRule(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const automationId = asString(payload.automation_id) || asString(payload.id);
  const automationKey = asString(payload.automation_key);
  const before = automationId
    ? (await schema.from('automation_rules').select('*').eq('id', automationId).maybeSingle()).data
    : automationKey
      ? (await schema.from('automation_rules').select('*').eq('automation_key', automationKey).maybeSingle()).data
      : null;

  const effectiveAutomationKey = automationKey || asString(before?.automation_key) || `custom_${crypto.randomUUID()}`;
  const triggerEvent = asString(payload.trigger_event) || asString(before?.trigger_event);
  const channel = asString(payload.channel) || asString(before?.channel);
  const name = asString(payload.name) || asString(before?.name);
  if (!effectiveAutomationKey || !triggerEvent || !channel || !name) throw { status: 400, code: 'invalid_payload' };

  const { data, error } = await schema.from('automation_rules').upsert({
    id: automationId || asString(before?.id) || undefined,
    automation_key: effectiveAutomationKey,
    name,
    description: Object.prototype.hasOwnProperty.call(payload, 'description') ? asString(payload.description) : asString(before?.description),
    trigger_event: triggerEvent,
    condition: Object.prototype.hasOwnProperty.call(payload, 'condition') ? asRecord(payload.condition) : asRecord(before?.condition),
    channel,
    delay_minutes: Object.prototype.hasOwnProperty.call(payload, 'delay_minutes') ? asNumber(payload.delay_minutes, 0) : asNumber(before?.delay_minutes, 0),
    template: Object.prototype.hasOwnProperty.call(payload, 'template') ? asString(payload.template) : asString(before?.template),
    is_active: Object.prototype.hasOwnProperty.call(payload, 'is_active') ? asBoolean(payload.is_active, true) : asBoolean(before?.is_active, true),
    is_system: Object.prototype.hasOwnProperty.call(payload, 'is_system') ? asBoolean(payload.is_system, false) : asBoolean(before?.is_system, false),
    sort_order: Object.prototype.hasOwnProperty.call(payload, 'sort_order') ? asNumber(payload.sort_order, 0) : asNumber(before?.sort_order, 0),
    cancel_on_event_types: Object.prototype.hasOwnProperty.call(payload, 'cancel_on_event_types')
      ? normalizeTextArray(payload.cancel_on_event_types)
      : normalizeTextArray(before?.cancel_on_event_types),
    metadata: Object.prototype.hasOwnProperty.call(payload, 'metadata') ? asRecord(payload.metadata) : asRecord(before?.metadata),
  }).select('*').single();

  if (error || !data?.id) throw { status: 500, code: 'automation_rule_upsert_failed', error };

  await writeAuditLog(serviceClient, identity, 'upsert_automation_rule', req, {
    target_type: 'automation_rule',
    target_id: String(data.id),
    before,
    after: data,
  });

  return { ok: true, rule: data };
}

async function listAutomationRuns(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  let query = schema
    .from('automation_runs')
    .select('*')
    .order('created_at', { ascending: false });

  const status = asString(payload.status);
  if (status) query = query.eq('status', status);
  const clientId = asString(payload.client_id);
  if (clientId) query = query.eq('client_id', clientId);
  const dealId = asString(payload.deal_id);
  if (dealId) query = query.eq('deal_id', dealId);

  const limit = clamp(asNumber(payload.limit, 100), 1, 200);
  const { data, error } = await query.limit(limit);
  if (error) throw { status: 500, code: 'automation_runs_query_failed', error };

  const rows = data || [];
  if (rows.length === 0) return [];

  const automationIds = Array.from(new Set(rows.map((row) => asString(row.automation_id)).filter((id): id is string => Boolean(id))));
  const clientIds = Array.from(new Set(rows.map((row) => asString(row.client_id)).filter((id): id is string => Boolean(id))));
  const [{ data: rules }, { data: clients }] = await Promise.all([
    automationIds.length > 0
      ? schema.from('automation_rules').select('id, name').in('id', automationIds)
      : Promise.resolve({ data: [], error: null }),
    clientIds.length > 0
      ? schema.from('clients').select('id, company_name').in('id', clientIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const ruleNameById = new Map((rules || []).map((rule) => [String(rule.id), asString(rule.name)]));
  const clientNameById = new Map((clients || []).map((client) => [String(client.id), asString(client.company_name)]));

  return rows.map((row) => ({
    ...row,
    automation_name: ruleNameById.get(String(row.automation_id || '')) || null,
    client_company_name: clientNameById.get(String(row.client_id || '')) || null,
  }));
}

async function getAutomationSettings(serviceClient: ReturnType<typeof createClient>) {
  return getAutomationSettingsRecord(serviceClient);
}

async function upsertAutomationSettings(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const before = await getAutomationSettingsRecord(serviceClient);
  const upsertPayload = {
    scope_key: INTERNAL_CRM_AUTOMATION_SCOPE_KEY,
    internal_notification_whatsapp_instance_id: Object.prototype.hasOwnProperty.call(payload, 'internal_notification_whatsapp_instance_id')
      ? asString(payload.internal_notification_whatsapp_instance_id)
      : asString(before.internal_notification_whatsapp_instance_id),
    default_whatsapp_instance_id: Object.prototype.hasOwnProperty.call(payload, 'default_whatsapp_instance_id')
      ? asString(payload.default_whatsapp_instance_id)
      : asString(before.default_whatsapp_instance_id),
    admin_notification_numbers: Object.prototype.hasOwnProperty.call(payload, 'admin_notification_numbers')
      ? normalizeTextArray(payload.admin_notification_numbers).map((value) => normalizePhone(value)).filter(Boolean)
      : normalizeTextArray(before.admin_notification_numbers),
    notification_cooldown_minutes: Object.prototype.hasOwnProperty.call(payload, 'notification_cooldown_minutes')
      ? clamp(asNumber(payload.notification_cooldown_minutes, 60), 1, 1440)
      : clamp(asNumber(before.notification_cooldown_minutes, 60), 1, 1440),
  };

  let { data, error } = await schema.from('automation_settings').upsert(upsertPayload).select('*').single();

  if (error && isMissingInternalNotificationWhatsappInstanceIdColumnError(error)) {
    const legacyPayload: Record<string, unknown> = { ...upsertPayload };
    delete legacyPayload.internal_notification_whatsapp_instance_id;
    const legacyResult = await schema
      .from('automation_settings')
      .upsert(legacyPayload)
      .select('*')
      .single();
    data = legacyResult.data;
    error = legacyResult.error;
  }

  if (error || !data?.scope_key) throw { status: 500, code: 'automation_settings_upsert_failed', error };

  const normalizedData = {
    ...data,
    internal_notification_whatsapp_instance_id: asString((data as Record<string, unknown>).internal_notification_whatsapp_instance_id),
  };

  await writeAuditLog(serviceClient, identity, 'upsert_automation_settings', req, {
    target_type: 'automation_settings',
    target_id: String(normalizedData.scope_key),
    before,
    after: normalizedData,
  });

  return { ok: true, settings: normalizedData };
}

async function updateDealCommercialState(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const dealId = asString(payload.deal_id);
  if (!dealId) throw { status: 400, code: 'invalid_payload' };

  const { data: before, error: beforeError } = await schema.from('deals').select('*').eq('id', dealId).maybeSingle();
  if (beforeError) throw { status: 500, code: 'deal_query_failed', error: beforeError };
  if (!before?.id) throw { status: 404, code: 'not_found' };

  const commercialContext = Object.prototype.hasOwnProperty.call(payload, 'commercial_context')
    ? mergeRecord(before.commercial_context, payload.commercial_context)
    : asRecord(before.commercial_context);

  const patch: Record<string, unknown> = {
    updated_at: nowIso(),
    commercial_context: commercialContext,
  };
  if (Object.prototype.hasOwnProperty.call(payload, 'primary_offer_code')) patch.primary_offer_code = asString(payload.primary_offer_code);
  if (Object.prototype.hasOwnProperty.call(payload, 'closed_product_code')) patch.closed_product_code = asString(payload.closed_product_code);
  if (Object.prototype.hasOwnProperty.call(payload, 'mentorship_variant')) patch.mentorship_variant = asString(payload.mentorship_variant);
  if (Object.prototype.hasOwnProperty.call(payload, 'software_status')) patch.software_status = asString(payload.software_status) || 'not_offered';
  if (Object.prototype.hasOwnProperty.call(payload, 'landing_page_status')) patch.landing_page_status = asString(payload.landing_page_status) || 'not_offered';
  if (Object.prototype.hasOwnProperty.call(payload, 'traffic_status')) patch.traffic_status = asString(payload.traffic_status) || 'not_offered';
  if (Object.prototype.hasOwnProperty.call(payload, 'trial_status')) patch.trial_status = asString(payload.trial_status) || 'not_offered';
  if (Object.prototype.hasOwnProperty.call(payload, 'last_automation_key')) patch.last_automation_key = asString(payload.last_automation_key);

  if (Object.prototype.hasOwnProperty.call(payload, 'next_offer_code')) {
    patch.next_offer_code = asString(payload.next_offer_code);
    patch.next_offer_at = asString(payload.next_offer_at);
  }

  const { data: updatedDeal, error } = await schema.from('deals').update(patch).eq('id', dealId).select('*').single();
  if (error || !updatedDeal?.id) throw { status: 500, code: 'deal_commercial_update_failed', error };

  const derivedOffers = deriveOfferReadyEvents(before, updatedDeal, payload);
  let finalDeal = updatedDeal;

  if (!Object.prototype.hasOwnProperty.call(payload, 'next_offer_code') && derivedOffers.length > 0) {
    const nextOffer = derivedOffers[0];
    const { data: nextOfferDeal, error: nextOfferError } = await schema
      .from('deals')
      .update({
        next_offer_code: nextOffer.offer_code,
        next_offer_at: nextOffer.event_at,
        updated_at: nowIso(),
      })
      .eq('id', dealId)
      .select('*')
      .single();

    if (nextOfferError || !nextOfferDeal?.id) throw { status: 500, code: 'deal_next_offer_update_failed', error: nextOfferError };
    finalDeal = nextOfferDeal;
  }

  const automationResults = [];
  for (const offer of derivedOffers) {
    automationResults.push(await queueAutomationEvent(serviceClient, 'offer_ready', {
      client_id: asString(finalDeal.client_id),
      deal_id: String(finalDeal.id),
      offer_code: offer.offer_code,
      event_at: offer.event_at,
      event_key: `offer_ready:${dealId}:${offer.offer_code}:${offer.event_at}`,
      anchor_key: offer.offer_code,
    }, { processDueNow: true }));
  }

  await writeAuditLog(serviceClient, identity, 'update_deal_commercial_state', req, {
    target_type: 'deal',
    target_id: dealId,
    client_id: String(finalDeal.client_id || ''),
    deal_id: dealId,
    before,
    after: finalDeal,
  });

  return {
    ok: true,
    deal: finalDeal,
    automation: automationResults,
  };
}

async function testAutomationRule(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const automationId = asString(payload.automation_id);
  const automationKey = asString(payload.automation_key);

  const { data: rule, error: ruleError } = automationId
    ? await schema.from('automation_rules').select('*').eq('id', automationId).maybeSingle()
    : await schema.from('automation_rules').select('*').eq('automation_key', automationKey).maybeSingle();

  if (ruleError) throw { status: 500, code: 'automation_rule_query_failed', error: ruleError };
  if (!rule?.id) throw { status: 404, code: 'not_found' };

  const context = await resolveAutomationContextEntities(serviceClient, payload);
  const templatePayload = buildAutomationTemplatePayload(context, payload, asString(rule.trigger_event) || 'manual_test');

  const { data: run, error } = await schema.from('automation_runs').insert({
    automation_id: rule.id,
    automation_key: rule.automation_key,
    client_id: asString(templatePayload.client_id),
    deal_id: asString(templatePayload.deal_id),
    appointment_id: asString(templatePayload.appointment_id),
    conversation_id: asString(templatePayload.conversation_id),
    trigger_event: rule.trigger_event,
    channel: rule.channel,
    scheduled_at: nowIso(),
    dedupe_key: `test:${String(rule.id)}:${crypto.randomUUID()}`,
    payload: mergeRecord(templatePayload, {
      automation_name: asString(rule.name),
      automation_key: asString(rule.automation_key),
      template_body: renderAutomationTemplate(asString(rule.template), templatePayload),
      event_key: `test:${String(rule.id)}`,
      rule_metadata: asRecord(rule.metadata),
    }),
  }).select('*').single();

  if (error || !run?.id) throw { status: 500, code: 'automation_test_insert_failed', error };

  const processed = await processAutomationRunsWithOptions(serviceClient, { runIds: [String(run.id)], limit: 1 });
  const { data: finalRun } = await schema.from('automation_runs').select('*').eq('id', run.id).maybeSingle();

  await writeAuditLog(serviceClient, identity, 'test_automation_rule', req, {
    target_type: 'automation_rule',
    target_id: String(rule.id),
    client_id: asString(finalRun?.client_id),
    deal_id: asString(finalRun?.deal_id),
    after: finalRun,
  });

  return {
    ok: true,
    rule,
    run: finalRun || run,
    processed,
  };
}

async function previewAutomationRule(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const automationId = asString(payload.automation_id);
  const automationKey = asString(payload.automation_key);

  const { data: rule, error: ruleError } = automationId
    ? await schema.from('automation_rules').select('*').eq('id', automationId).maybeSingle()
    : await schema.from('automation_rules').select('*').eq('automation_key', automationKey).maybeSingle();

  if (ruleError) throw { status: 500, code: 'automation_rule_query_failed', error: ruleError };
  if (!rule?.id) throw { status: 404, code: 'not_found' };

  const context = await resolveAutomationContextEntities(serviceClient, payload);
  const templatePayload = buildAutomationTemplatePayload(context, payload, asString(rule.trigger_event) || 'manual_preview');
  const renderedBody = renderAutomationTemplate(asString(rule.template), templatePayload);
  const tokens = extractAutomationTemplateTokens(asString(rule.template));
  const missingTokens = tokens.filter((token) => normalizeTemplateValue(templatePayload[token]).trim().length < 1);

  await writeAuditLog(serviceClient, identity, 'preview_automation_rule', req, {
    target_type: 'automation_rule',
    target_id: String(rule.id),
    client_id: asString(templatePayload.client_id),
    deal_id: asString(templatePayload.deal_id),
    after: {
      rendered_body: renderedBody,
      missing_tokens: missingTokens,
      token_count: tokens.length,
    },
  });

  return {
    ok: true,
    rule: {
      id: rule.id,
      automation_key: rule.automation_key,
      name: rule.name,
      trigger_event: rule.trigger_event,
      channel: rule.channel,
      template: rule.template,
    },
    rendered_body: renderedBody,
    template_payload: templatePayload,
    tokens,
    missing_tokens: missingTokens,
  };
}

function compareRecordsByUpdatedAtDesc(left: Record<string, unknown>, right: Record<string, unknown>) {
  const leftUpdatedAt = Date.parse(String(left.updated_at || '')) || 0;
  const rightUpdatedAt = Date.parse(String(right.updated_at || '')) || 0;
  return rightUpdatedAt - leftUpdatedAt;
}

function isClientInScope(
  client: Record<string, unknown> | null,
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  if (!client?.id) return false;

  const clientLinkedPublicOrgId = asString(client.linked_public_org_id);
  const clientOwnerUserId = asString(client.owner_user_id);

  if (linkedPublicOrgId) {
    if (clientLinkedPublicOrgId === linkedPublicOrgId) return true;
    return !clientLinkedPublicOrgId && Boolean(ownerUserId) && clientOwnerUserId === ownerUserId;
  }

  if (ownerUserId) {
    return clientOwnerUserId === ownerUserId;
  }

  return false;
}

async function findScopedClientById(
  schema: ReturnType<typeof crmSchema>,
  clientId: string | null,
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  if (!clientId) return null;

  const { data, error } = await schema.from('clients').select('*').eq('id', clientId).maybeSingle();
  if (error) throw { status: 500, code: 'scoped_client_query_failed', error };

  return isClientInScope(data as Record<string, unknown> | null, linkedPublicOrgId, ownerUserId)
    ? (data as Record<string, unknown>)
    : null;
}

async function queryScopedClientsByPrimaryField(
  schema: ReturnType<typeof crmSchema>,
  field: 'primary_phone' | 'primary_email',
  value: string | null,
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  const normalizedValue = asString(value);
  if (!normalizedValue) return [] as Array<Record<string, unknown>>;

  if (linkedPublicOrgId) {
    const { data, error } = await schema
      .from('clients')
      .select('*')
      .eq(field, normalizedValue)
      .eq('linked_public_org_id', linkedPublicOrgId)
      .order('updated_at', { ascending: false })
      .limit(10);

    if (error) throw { status: 500, code: 'scoped_client_query_failed', error };
    if ((data || []).length > 0) return (data || []) as Array<Record<string, unknown>>;
  }

  if (ownerUserId) {
    let query = schema
      .from('clients')
      .select('*')
      .eq(field, normalizedValue)
      .eq('owner_user_id', ownerUserId);

    if (linkedPublicOrgId) {
      query = query.is('linked_public_org_id', null);
    }

    const { data, error } = await query
      .order('updated_at', { ascending: false })
      .limit(10);

    if (error) throw { status: 500, code: 'scoped_client_query_failed', error };
    return (data || []) as Array<Record<string, unknown>>;
  }

  return [] as Array<Record<string, unknown>>;
}

async function findScopedClientByPrimaryField(
  schema: ReturnType<typeof crmSchema>,
  field: 'primary_phone' | 'primary_email',
  value: string | null,
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  const candidates = await queryScopedClientsByPrimaryField(schema, field, value, linkedPublicOrgId, ownerUserId);
  return candidates.sort(compareRecordsByUpdatedAtDesc)[0] || null;
}

async function findScopedClientsByIds(
  schema: ReturnType<typeof crmSchema>,
  clientIds: string[],
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  const uniqueClientIds = Array.from(new Set(clientIds.filter(Boolean)));
  if (uniqueClientIds.length === 0) return [] as Array<Record<string, unknown>>;

  const { data, error } = await schema.from('clients').select('*').in('id', uniqueClientIds);
  if (error) throw { status: 500, code: 'scoped_client_query_failed', error };

  return ((data || []) as Array<Record<string, unknown>>)
    .filter((client) => isClientInScope(client, linkedPublicOrgId, ownerUserId))
    .sort(compareRecordsByUpdatedAtDesc);
}

async function findScopedClientByContactPhone(
  schema: ReturnType<typeof crmSchema>,
  phone: string | null,
  linkedPublicOrgId: string | null,
  ownerUserId: string | null,
) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return null;

  const { data, error } = await schema
    .from('client_contacts')
    .select('client_id')
    .eq('phone', normalizedPhone)
    .order('updated_at', { ascending: false })
    .limit(25);

  if (error) throw { status: 500, code: 'scoped_client_query_failed', error };

  const clientIds = (data || [])
    .map((row) => asString(row.client_id))
    .filter((value): value is string => Boolean(value));
  const clients = await findScopedClientsByIds(schema, clientIds, linkedPublicOrgId, ownerUserId);
  return clients[0] || null;
}

async function resolveScopedClient(
  schema: ReturnType<typeof crmSchema>,
  options: {
    linkedPublicOrgId?: string | null;
    ownerUserId?: string | null;
    existingInternalClientId?: string | null;
    primaryPhone?: string | null;
    primaryEmail?: string | null;
  },
) {
  const linkedPublicOrgId = asString(options.linkedPublicOrgId);
  const ownerUserId = asString(options.ownerUserId);
  const existingInternalClientId = asString(options.existingInternalClientId);
  const primaryPhone = normalizePhone(options.primaryPhone);
  const primaryEmail = asString(options.primaryEmail);

  const clientById = await findScopedClientById(schema, existingInternalClientId, linkedPublicOrgId, ownerUserId);
  if (clientById?.id) return clientById;

  const clientByContactPhone = await findScopedClientByContactPhone(schema, primaryPhone, linkedPublicOrgId, ownerUserId);
  if (clientByContactPhone?.id) return clientByContactPhone;

  const clientByPrimaryPhone = await findScopedClientByPrimaryField(
    schema,
    'primary_phone',
    primaryPhone,
    linkedPublicOrgId,
    ownerUserId,
  );
  if (clientByPrimaryPhone?.id) return clientByPrimaryPhone;

  const clientByPrimaryEmail = await findScopedClientByPrimaryField(
    schema,
    'primary_email',
    primaryEmail,
    linkedPublicOrgId,
    ownerUserId,
  );
  if (clientByPrimaryEmail?.id) return clientByPrimaryEmail;

  return null;
}

async function intakeLandingLead(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const funnelSlug = asString(payload.funnel_slug);
  const funnel = funnelSlug
    ? await resolveLandingFormFunnel(serviceClient, funnelSlug)
    : null;
  const companyName = asString(payload.company_name) || asString(payload.nome_empresa) || asString(payload.nome) || 'Lead LP';
  const primaryContactName = asString(payload.primary_contact_name) || asString(payload.nome) || companyName;
  const primaryPhone = normalizePhone(payload.primary_phone || payload.phone || payload.whatsapp);
  const primaryEmail = asString(payload.primary_email) || asString(payload.email);
  const linkedPublicOrgId = asString(payload.linked_public_org_id);
  const linkedPublicUserId = asString(payload.linked_public_user_id);
  const ownerUserId = asString(payload.owner_user_id) || identity.user_id;
  const trackingSnapshot = buildTrackingSnapshot(isRecord(payload.tracking) ? payload.tracking : null);
  const suppressAutomation = asBoolean(payload.suppress_automation, false);
  if (!companyName || !primaryPhone) throw { status: 400, code: 'invalid_payload' };

  const hasScheduledCall = asBoolean(payload.has_scheduled_call, Boolean(asString(payload.scheduled_at) || asString(payload.appointment_start_at)));
  const appointmentStartAt = asString(payload.scheduled_at) || asString(payload.appointment_start_at);
  const incomingAppointmentType = normalizeAppointmentType(payload.appointment_type);
  const isScheduledMeeting = hasScheduledCall && classifyAppointmentCommercialKind(incomingAppointmentType) === 'meeting';
  const intakeStageCode = isScheduledMeeting ? 'reuniao_marcada' : 'novo_lead';
  const resolvedAppointmentStartAtRaw = hasScheduledCall && appointmentStartAt
    ? appointmentStartAt
    : addMinutesIso(nowIso(), 5);
  const resolvedAppointmentType = isScheduledMeeting ? incomingAppointmentType : 'call';

  let client = await resolveScopedClient(schema, {
    linkedPublicOrgId,
    ownerUserId,
    existingInternalClientId: asString(payload.existing_internal_client_id),
    primaryPhone,
    primaryEmail,
  });
  let shouldUpdateExistingClient = Boolean(client?.id);
  if (!client?.id && !shouldUpdateExistingClient) {
    const { data: createdClient, error: createClientError } = await schema.from('clients').insert({
      company_name: companyName,
      primary_contact_name: primaryContactName,
      primary_phone: primaryPhone,
      primary_email: primaryEmail,
      source_channel: 'landing_page',
      owner_user_id: ownerUserId,
      current_stage_code: intakeStageCode,
      lifecycle_status: 'lead',
      last_contact_at: nowIso(),
      linked_public_org_id: linkedPublicOrgId,
      linked_public_user_id: linkedPublicUserId,
      metadata: asRecord(payload.client_metadata),
    }).select('*').single();

    if (createClientError && !createdClient?.id) {
      const recoveredClient = await resolveScopedClient(schema, {
        linkedPublicOrgId,
        ownerUserId,
        existingInternalClientId: asString(payload.existing_internal_client_id),
        primaryPhone,
        primaryEmail,
      });

      if (recoveredClient?.id) {
        client = recoveredClient;
        shouldUpdateExistingClient = true;
      } else {
        throw { status: 500, code: 'landing_lead_client_upsert_failed', error: createClientError };
      }
    } else {
      client = createdClient;
    }
  }

  if (client?.id && shouldUpdateExistingClient) {
    client = (await schema.from('clients').update({
      company_name: companyName,
      primary_contact_name: primaryContactName,
      primary_phone: primaryPhone,
      primary_email: primaryEmail,
      source_channel: 'landing_page',
      owner_user_id: ownerUserId || asString(client.owner_user_id) || identity.user_id,
      current_stage_code: isScheduledMeeting ? intakeStageCode : resolveBlueprintStageCode(client.current_stage_code, 'novo_lead'),
      linked_public_org_id: linkedPublicOrgId || asString(client.linked_public_org_id),
      linked_public_user_id: linkedPublicUserId || asString(client.linked_public_user_id),
      updated_at: nowIso(),
      metadata: mergeRecord(client.metadata, payload.client_metadata),
    }).eq('id', client.id).select('*').single()).data;
  }

  if (!client?.id) throw { status: 500, code: 'landing_lead_client_upsert_failed' };

  await ensurePrimaryContactForClient(schema, client);
  const latestWhatsappConversation = await findLatestWhatsappConversationForClient(schema, String(client.id));

  const preferredDealId = asString(payload.existing_deal_id);
  const preferredDeal = preferredDealId
    ? (await schema
      .from('deals')
      .select('*')
      .eq('id', preferredDealId)
      .eq('client_id', client.id)
      .maybeSingle()).data
    : null;
  const existingDeal = preferredDeal?.id && asString(preferredDeal.status) === 'open'
    ? preferredDeal
    : (await schema
      .from('deals')
      .select('*')
      .eq('client_id', client.id)
      .eq('status', 'open')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle()).data;

  const resolvedSchedulingLink =
    asString(payload.link_agendamento) ||
    asString(payload.scheduling_link);
  const resolvedMeetingLink =
    asString(payload.link_reuniao) ||
    asString(payload.meeting_link) ||
    asString(funnel?.meeting_link);
  const funnelMetadata = asRecord(funnel?.metadata);
  const inferredOfferCode =
    asString(payload.primary_offer_code) ||
    asString(existingDeal?.primary_offer_code) ||
    asString(funnelMetadata.default_offer_code) ||
    asString(funnelMetadata.entry_intent_code);
  const existingArkanContext = asRecord(asRecord(existingDeal?.commercial_context).arkan);
  const existingCadenceContext = asRecord(existingArkanContext.contact_cadence);
  const dealCommercialContext = mergeRecord(existingDeal?.commercial_context, {
    source: 'landing_page',
    funnel_slug: funnelSlug || asString(funnel?.funnel_slug),
    ...(resolvedSchedulingLink ? { scheduling_link: resolvedSchedulingLink } : {}),
    ...(resolvedMeetingLink ? { meeting_link: resolvedMeetingLink } : {}),
    ...(asString(trackingSnapshot.landing_page_url) ? { landing_page_url: asString(trackingSnapshot.landing_page_url) } : {}),
    form_payload: asRecord(payload.form_payload),
    attribution: trackingSnapshot,
    arkan: mergeRecord(existingArkanContext, isScheduledMeeting
      ? {
          contact_cadence: mergeRecord(existingCadenceContext, {
            status: 'meeting_booked',
            current_step: asString(existingCadenceContext.current_step) || 'initial_5m',
            next_call_at: null,
          }),
          meeting_booked_at: nowIso(),
          meeting_start_at: resolvedAppointmentStartAtRaw,
          meeting_source: 'landing_page',
        }
      : {
          contact_cadence: mergeRecord(existingCadenceContext, {
            status: 'not_started',
            current_step: 'initial_5m',
            call_attempt_count: asNumber(existingCadenceContext.call_attempt_count, 0),
            next_call_at: resolvedAppointmentStartAtRaw,
          }),
        }),
  });

  const dealStageCode = intakeStageCode;
  const { data: deal, error: dealError } = await schema.from('deals').upsert({
    id: asString(payload.deal_id) || asString(existingDeal?.id) || undefined,
    client_id: client.id,
    title: asString(payload.deal_title) || `Oportunidade ARKAN - ${companyName}`,
    owner_user_id: ownerUserId || asString(existingDeal?.owner_user_id) || identity.user_id,
    stage_code: dealStageCode,
    status: resolveDealStatusForStage(dealStageCode, asString(existingDeal?.status) || 'open'),
    probability: resolveStageProbability(dealStageCode, asNumber(existingDeal?.probability, 0)),
    expected_close_at: isScheduledMeeting ? resolvedAppointmentStartAtRaw : null,
    primary_offer_code: inferredOfferCode || null,
    commercial_context: dealCommercialContext,
    updated_at: nowIso(),
  }).select('*').single();

  if (dealError || !deal?.id) throw { status: 500, code: 'landing_lead_deal_upsert_failed', error: dealError };

  await schema.from('clients').update({
    current_stage_code: dealStageCode,
    updated_at: nowIso(),
  }).eq('id', client.id);

  let appointment = null;
  if (resolvedAppointmentStartAtRaw) {
    const parsedAppointmentAt = new Date(resolvedAppointmentStartAtRaw);
    if (Number.isNaN(parsedAppointmentAt.getTime())) throw { status: 400, code: 'invalid_payload' };
    const resolvedLeadWhatsappInstanceId =
      asString(payload.whatsapp_instance_id) ||
      asString(asRecord(payload.client_metadata).whatsapp_instance_id) ||
      asString(latestWhatsappConversation?.whatsapp_instance_id);

    const { data: appointmentData, error: appointmentError } = await schema.from('appointments').insert({
      client_id: client.id,
      deal_id: deal.id,
      owner_user_id: ownerUserId,
      title: asString(payload.appointment_title) || (resolvedAppointmentType === 'call' ? `Chamada ARKAN - ${companyName}` : `Reunião ARKAN - ${companyName}`),
      appointment_type: resolvedAppointmentType,
      status: 'scheduled',
      start_at: parsedAppointmentAt.toISOString(),
      location: resolvedMeetingLink,
      metadata: {
        commercial_kind: classifyAppointmentCommercialKind(resolvedAppointmentType),
        ...(resolvedAppointmentType === 'call' ? {
          cadence_step: 'initial_5m',
          created_by_flow: 'arkan_contact_cadence',
          attempt_group: 1,
        } : {
          created_by_flow: 'arkan_meeting_booking',
        }),
        ...(resolvedMeetingLink ? { meeting_link: resolvedMeetingLink } : {}),
        ...(resolvedSchedulingLink ? { scheduling_link: resolvedSchedulingLink } : {}),
        ...(asString(trackingSnapshot.landing_page_url) ? { landing_page_url: asString(trackingSnapshot.landing_page_url) } : {}),
        ...(resolvedLeadWhatsappInstanceId ? { whatsapp_instance_id: resolvedLeadWhatsappInstanceId } : {}),
      },
    }).select('*').single();

    if (appointmentError || !appointmentData?.id) throw { status: 500, code: 'landing_lead_appointment_insert_failed', error: appointmentError };
    appointment = appointmentData;
  }

  const intakePayload = {
    client_id: String(client.id),
    deal_id: String(deal.id),
    appointment_id: asString(appointment?.id),
    conversation_id: asString(latestWhatsappConversation?.id),
    nome: primaryContactName,
    empresa: companyName,
    primary_phone: primaryPhone,
    primary_email: primaryEmail,
    whatsapp_instance_id:
      asString(payload.whatsapp_instance_id) ||
      asString(asRecord(payload.client_metadata).whatsapp_instance_id) ||
      asString(latestWhatsappConversation?.whatsapp_instance_id),
    has_scheduled_call: hasScheduledCall,
    appointment_type: resolvedAppointmentType,
    ...(resolvedSchedulingLink ? { link_agendamento: resolvedSchedulingLink } : {}),
    ...(resolvedMeetingLink ? { link_reuniao: resolvedMeetingLink } : {}),
    ...(asString(trackingSnapshot.landing_page_url) ? { landing_page_url: asString(trackingSnapshot.landing_page_url) } : {}),
    appointment_start_at: appointment?.start_at,
    event_at: nowIso(),
    event_key: `lp_form_submitted:${String(client.id)}:${nowIso()}`,
  };

  const automation = suppressAutomation
    ? []
    : [
        await queueAutomationEvent(serviceClient, 'lp_form_submitted', intakePayload, { processDueNow: false }),
      ];

  if (!suppressAutomation && appointment?.id) {
    automation.push(await queueAutomationEvent(serviceClient, 'appointment_scheduled', {
      ...intakePayload,
      appointment_id: String(appointment.id),
      appointment_type: asString(appointment.appointment_type) || 'call',
      appointment_start_at: appointment.start_at,
      event_at: nowIso(),
      event_key: `appointment_scheduled:${String(appointment.id)}:${appointment.start_at}`,
    }, { processDueNow: false }));
  }

  await writeAuditLog(serviceClient, identity, 'intake_landing_lead', req, {
    target_type: 'client',
    target_id: String(client.id),
    client_id: String(client.id),
    deal_id: String(deal.id),
    after: {
      client,
      deal,
      appointment,
    },
  });

  return {
    ok: true,
    client,
    deal,
    appointment,
    automation,
  };
}

async function listFinanceSummary(serviceClient: ReturnType<typeof createClient>) {
  const schema = crmSchema(serviceClient);
  const [ordersResult, subscriptionsResult, paymentEventsResult, dealsResult] = await Promise.all([
    schema.from('orders').select('*').order('created_at', { ascending: false }).limit(50),
    schema.from('subscriptions').select('*').order('created_at', { ascending: false }).limit(50),
    schema.from('payment_events').select('*').order('created_at', { ascending: false }).limit(100),
    schema.from('deals').select('status, payment_status, one_time_total_cents, mrr_cents'),
  ]);

  if (ordersResult.error || subscriptionsResult.error || paymentEventsResult.error || dealsResult.error) {
    throw { status: 500, code: 'finance_query_failed' };
  }

  const orders = ordersResult.data || [];
  const subscriptions = subscriptionsResult.data || [];
  const paymentEvents = paymentEventsResult.data || [];
  const deals = dealsResult.data || [];

  return {
    revenue_one_time_cents:
      orders.reduce((sum, row) => sum + (String(row.status) === 'paid' ? asNumber(row.total_cents, 0) : 0), 0) ||
      deals.reduce((sum, row) => sum + (String(row.status) === 'won' ? asNumber(row.one_time_total_cents, 0) : 0), 0),
    mrr_sold_cents: deals.reduce((sum, row) => sum + (String(row.status) === 'won' ? asNumber(row.mrr_cents, 0) : 0), 0),
    mrr_active_cents: subscriptions.reduce((sum, row) => sum + (['active', 'trialing'].includes(String(row.status)) ? asNumber(row.mrr_cents, 0) : 0), 0),
    pending_payments_count: deals.filter((row) => String(row.payment_status || '') === 'pending').length,
    churned_count: subscriptions.filter((row) => String(row.status || '') === 'canceled').length,
    orders,
    subscriptions,
    payment_events: paymentEvents,
  };
}

async function listCustomerSnapshot(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const clientId = asString(payload.client_id);

  let query = schema
    .from('customer_app_snapshot')
    .select('*')
    .order('updated_at', { ascending: false })
    .limit(100);

  if (clientId) {
    query = query.eq('client_id', clientId);
  }

  const { data: snapshots, error } = await query;
  if (error) throw { status: 500, code: 'snapshot_query_failed', error };

  const rows = snapshots || [];
  const clientIds = rows.map((row) => asString(row.client_id)).filter(Boolean) as string[];

  let companyByClientId = new Map<string, string | null>();
  if (clientIds.length > 0) {
    const { data: clients } = await schema
      .from('clients')
      .select('id, company_name')
      .in('id', clientIds);

    companyByClientId = new Map((clients || []).map((row) => [String(row.id), asString(row.company_name)]));
  }

  return rows.map((row) => ({
    ...row,
    company_name: companyByClientId.get(String(row.client_id)) || null,
  }));
}

async function refreshCustomerSnapshot(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const schema = crmSchema(serviceClient);
  const clientId = asString(payload.client_id);

  let linksQuery = schema
    .from('customer_app_links')
    .select('client_id, linked_public_org_id')
    .not('linked_public_org_id', 'is', null)
    .order('updated_at', { ascending: false })
    .limit(200);

  if (clientId) {
    linksQuery = linksQuery.eq('client_id', clientId);
  }

  const { data: links, error: linksError } = await linksQuery;
  if (linksError) throw { status: 500, code: 'snapshot_links_query_failed', error: linksError };

  const failures: Array<{ client_id: string; reason: string }> = [];
  const updatedClientIds: string[] = [];

  for (const link of links || []) {
    const linkedOrgId = asString(link.linked_public_org_id);
    const linkedClientId = asString(link.client_id);
    if (!linkedOrgId || !linkedClientId) continue;

    try {
      const { data, error } = await serviceClient.rpc('crm_bridge_org_summary', { p_org_id: linkedOrgId });
      if (error) {
        failures.push({ client_id: linkedClientId, reason: 'bridge_query_failed' });
        continue;
      }

      const payloadData = Array.isArray(data) ? data[0] : data;
      const found = isRecord(payloadData) && asBoolean(payloadData.found, false);
      const org = isRecord(payloadData) && isRecord(payloadData.org) ? payloadData.org : {};
      const stats = isRecord(payloadData) && isRecord(payloadData.stats) ? payloadData.stats : {};

      const { error: upsertError } = await schema.from('customer_app_snapshot').upsert({
        client_id: linkedClientId,
        plan_key: found ? asString(org.plan) : null,
        subscription_status: found ? asString(org.subscription_status) : null,
        trial_ends_at: found ? asString(org.trial_ends_at) : null,
        grace_ends_at: found ? asString(org.grace_ends_at) : null,
        current_period_end: found ? asString(org.current_period_end) : null,
        member_count: found ? asNumber(stats.member_count, 0) : 0,
        whatsapp_instance_count: found ? asNumber(stats.instance_count, 0) : 0,
        lead_count: found ? asNumber(stats.lead_count, 0) : 0,
        proposal_count: found ? asNumber(stats.proposal_count, 0) : 0,
        last_synced_at: nowIso(),
        payload: isRecord(payloadData) ? payloadData : {},
      }, { onConflict: 'client_id' });

      if (upsertError) {
        failures.push({ client_id: linkedClientId, reason: 'snapshot_upsert_failed' });
        continue;
      }

      updatedClientIds.push(linkedClientId);
    } catch {
      failures.push({ client_id: linkedClientId, reason: 'snapshot_refresh_failed' });
    }
  }

  await writeAuditLog(serviceClient, identity, 'refresh_customer_snapshot', req, {
    target_type: 'snapshot',
    target_id: clientId || null,
    client_id: clientId || null,
    after: {
      updated_count: updatedClientIds.length,
      failed_count: failures.length,
    },
  });

  return {
    ok: true,
    updated_count: updatedClientIds.length,
    failed_count: failures.length,
    failures,
  };
}

async function getLinkedPublicOrgSummary(serviceClient: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const orgId = asString(payload.org_id);
  const clientId = asString(payload.client_id);
  let resolvedOrgId = orgId;

  if (!resolvedOrgId && clientId) {
    const { data: appLink } = await crmSchema(serviceClient).from('customer_app_links').select('linked_public_org_id').eq('client_id', clientId).maybeSingle();
    resolvedOrgId = asString(appLink?.linked_public_org_id);
  }

  if (!resolvedOrgId) throw { status: 400, code: 'invalid_payload' };
  const { data, error } = await serviceClient.rpc('crm_bridge_org_summary', { p_org_id: resolvedOrgId });
  if (error) throw { status: 500, code: 'bridge_query_failed', error };
  return Array.isArray(data) ? data[0] : data;
}

async function saveDealNotes(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const dealId = asString(payload.deal_id);
  const notes = asString(payload.notes);
  if (!dealId) throw { status: 400, code: 'invalid_payload' };

  const { error } = await crmSchema(serviceClient)
    .from('deals')
    .update({ notes, updated_at: new Date().toISOString() })
    .eq('id', dealId);
  if (error) throw { status: 500, code: 'save_notes_failed', error };

  await writeAuditLog(serviceClient, identity, 'save_deal_notes', req, {
    target_type: 'deal',
    target_id: dealId,
    deal_id: dealId,
    after: { notes },
  });
  return { ok: true };
}

async function createDealCheckoutLink(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const dealId = asString(payload.deal_id);
  if (!dealId) throw { status: 400, code: 'invalid_payload' };
  const schema = crmSchema(serviceClient);
  const stripe = getStripeClient();

  const requestedClientId = asString(payload.client_id);
  const [{ data: deal }, { data: items }, { data: client }] = await Promise.all([
    schema.from('deals').select('*').eq('id', dealId).maybeSingle(),
    schema.from('deal_items').select('*').eq('deal_id', dealId),
    requestedClientId
      ? schema.from('clients').select('*').eq('id', requestedClientId).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  const effectiveDeal = deal;
  if (!effectiveDeal?.id) throw { status: 404, code: 'not_found' };
  const effectiveClient = client?.id
    ? client
    : (await schema.from('clients').select('*').eq('id', effectiveDeal.client_id).maybeSingle()).data;
  if (!effectiveClient?.id) throw { status: 404, code: 'not_found' };

  const productCodes = Array.from(
    new Set((items || []).map((item) => asString(item.product_code)).filter(Boolean)),
  );
  const { data: productRows } = productCodes.length > 0
    ? await schema.from('products').select('product_code, name').in('product_code', productCodes)
    : { data: [] };
  const productNameMap = new Map((productRows || []).map((product) => [asString(product.product_code), asString(product.name)]));

  const lineItems = (items || []).filter((item) => Math.max(0, asNumber(item.unit_price_cents, 0)) > 0);
  if (lineItems.length === 0) {
    throw { status: 400, code: 'invalid_payload', message: 'Deal sem itens válidos para gerar checkout.' };
  }

  const customer = await stripe.customers.create({
    name: String(effectiveClient.company_name || effectiveClient.primary_contact_name || 'Cliente CRM'),
    email: asString(effectiveClient.primary_email) || undefined,
    phone: normalizePhone(effectiveClient.primary_phone || '') || undefined,
    metadata: {
      internal_crm_client_id: String(effectiveClient.id),
      internal_crm_deal_id: String(effectiveDeal.id),
    },
  });

  const mode = lineItems.some((item) => String(item.billing_type || '') === 'recurring') ? 'subscription' : 'payment';
  const stripeLineItems = lineItems.map((item) => {
    const stripePriceId = asString(item.stripe_price_id);
    if (stripePriceId) {
      return { price: stripePriceId, quantity: Math.max(1, asNumber(item.quantity, 1)) };
    }

    const isCustomDealProduct = ['custom_deal_one_time', 'custom_deal_recurring'].includes(asString(item.product_code));
    return {
      price_data: {
        currency: 'brl',
        unit_amount: asNumber(item.unit_price_cents, 0),
        ...(String(item.billing_type || '') === 'recurring' ? { recurring: { interval: 'month' } } : {}),
        product_data: {
          name:
            (isCustomDealProduct ? asString(effectiveDeal.title) : '') ||
            productNameMap.get(asString(item.product_code)) ||
            humanizeToken(item.product_code) ||
            'Produto CRM',
        },
      },
      quantity: Math.max(1, asNumber(item.quantity, 1)),
    };
  });

  const appUrl = resolveAppUrl();
  const session = await stripe.checkout.sessions.create({
    mode,
    customer: customer.id,
    success_url: `${appUrl}/admin/crm/clients?checkout=success&deal=${effectiveDeal.id}`,
    cancel_url: `${appUrl}/admin/crm/clients?checkout=cancel&deal=${effectiveDeal.id}`,
    line_items: stripeLineItems as never,
    metadata: {
      internal_crm_client_id: String(effectiveClient.id),
      internal_crm_deal_id: String(effectiveDeal.id),
      internal_crm_actor_user_id: identity.user_id,
    },
    ...(mode === 'subscription'
      ? {
          subscription_data: {
            metadata: {
              internal_crm_client_id: String(effectiveClient.id),
              internal_crm_deal_id: String(effectiveDeal.id),
            },
          },
        }
      : {}),
  });

  const { data, error } = await schema.from('deals').update({
    payment_method: 'stripe',
    checkout_url: session.url,
    stripe_checkout_session_id: session.id,
    payment_status: 'pending',
    updated_at: nowIso(),
  }).eq('id', effectiveDeal.id).select('*').single();

  if (error || !data?.id) throw { status: 500, code: 'deal_checkout_update_failed', error };

  await writeAuditLog(serviceClient, identity, 'create_deal_checkout_link', req, {
    target_type: 'deal',
    target_id: String(data.id),
    client_id: String(effectiveClient.id),
    deal_id: String(data.id),
    after: { stripe_checkout_session_id: session.id, checkout_url: session.url },
  });

  return {
    ok: true,
    checkout_url: session.url,
    stripe_checkout_session_id: session.id,
    deal: data,
  };
}

async function provisionCustomer(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
  userToken: string,
) {
  const clientId = asString(payload.client_id);
  if (!clientId) throw { status: 400, code: 'invalid_payload' };
  const schema = crmSchema(serviceClient);

  const [{ data: client }, { data: existingLink }, { data: deal }] = await Promise.all([
    schema.from('clients').select('*').eq('id', clientId).maybeSingle(),
    schema.from('customer_app_links').select('*').eq('client_id', clientId).maybeSingle(),
    payload.deal_id ? schema.from('deals').select('*').eq('id', asString(payload.deal_id)).maybeSingle() : Promise.resolve({ data: null }),
  ]);

  if (!client?.id) throw { status: 404, code: 'not_found' };

  const recurringPlanCode = deal?.mrr_cents > 0
    ? (await schema.from('deal_items').select('product_code').eq('deal_id', deal.id).eq('billing_type', 'recurring').limit(1).maybeSingle()).data?.product_code
    : null;

  const requestedPlan =
    String(payload.plan || recurringPlanCode || '').trim() ||
    (deal?.mrr_cents > 0 ? 'start' : 'free');

  const { supabaseUrl, supabaseAnonKey } = getSupabaseEnv();
  const adminApiResponse = await fetch(`${supabaseUrl.replace(/\/$/, '')}/functions/v1/admin-api`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${supabaseAnonKey}`,
    },
    body: JSON.stringify({
      action: 'create_org_with_user',
      _admin_access_token: userToken,
      email: client.primary_email,
      org_name: client.company_name,
      plan: requestedPlan,
      start_trial: requestedPlan !== 'free',
    }),
  });

  const adminApiPayload = await adminApiResponse.json().catch(() => null);
  if (!adminApiResponse.ok || !isRecord(adminApiPayload) || adminApiPayload.ok === false) {
    await schema.from('customer_app_links').upsert({
      id: existingLink?.id || undefined,
      client_id: clientId,
      provisioning_status: 'failed',
      last_error: isRecord(adminApiPayload) ? String(adminApiPayload.error || adminApiPayload.message || 'admin_api_failed') : 'admin_api_failed',
    }, { onConflict: 'client_id' });
    throw { status: 500, code: 'provisioning_failed', details: adminApiPayload };
  }

  const orgId = asString(adminApiPayload.org_id);
  const ownerUserId = asString(adminApiPayload.user_id);

  const { data: linkData, error: linkError } = await schema.from('customer_app_links').upsert({
    id: existingLink?.id || undefined,
    client_id: clientId,
    linked_public_org_id: orgId,
    linked_public_owner_user_id: ownerUserId,
    provisioned_at: nowIso(),
    provisioning_status: 'provisioned',
    last_error: null,
    metadata: {
      requested_plan: requestedPlan,
      provisioned_by: identity.user_id,
    },
  }, { onConflict: 'client_id' }).select('*').single();

  if (linkError || !linkData?.id) throw { status: 500, code: 'customer_link_upsert_failed', error: linkError };

  await schema.from('clients').update({
    linked_public_org_id: orgId,
    linked_public_user_id: ownerUserId,
    lifecycle_status: 'customer_onboarding',
    updated_at: nowIso(),
  }).eq('id', clientId);

  if (deal?.id) {
    await schema.from('deals').update({
      status: 'won',
      won_at: deal.won_at || nowIso(),
      closed_at: deal.closed_at || nowIso(),
      payment_status: deal.payment_method === 'manual' ? 'paid' : deal.payment_status,
      paid_at: deal.payment_method === 'manual' && !deal.paid_at ? nowIso() : deal.paid_at,
      updated_at: nowIso(),
    }).eq('id', deal.id);
  }

  await writeAuditLog(serviceClient, identity, 'provision_customer', req, {
    target_type: 'client',
    target_id: clientId,
    client_id: clientId,
    deal_id: deal?.id ? String(deal.id) : null,
    after: linkData,
  });

  return {
    ok: true,
    app_link: linkData,
    linked_public_org_summary: orgId ? await getLinkedPublicOrgSummary(serviceClient, { org_id: orgId }) : null,
  };
}

async function getInternalCrmAdminNotificationPhones(schema: ReturnType<typeof crmSchema>) {
  const { data, error } = await schema
    .from('automation_settings')
    .select('admin_notification_numbers')
    .eq('scope_key', INTERNAL_CRM_AUTOMATION_SCOPE_KEY)
    .maybeSingle();

  if (error) return new Set<string>();

  return new Set(
    normalizeTextArray(data?.admin_notification_numbers)
      .map((value) => normalizePhone(value))
      .filter(Boolean),
  );
}

async function logIgnoredInternalCrmWebhookEvent(
  schema: ReturnType<typeof crmSchema>,
  payload: {
    instance_id: string;
    event: string;
    reason: string;
    raw_remote_jid?: string | null;
    normalized_remote_jid?: string | null;
    phone?: string | null;
    wa_message_id?: string | null;
    from_me?: boolean | null;
    raw_payload?: Record<string, unknown>;
  },
) {
  try {
    await schema.from('webhook_ignored_events').insert({
      instance_id: payload.instance_id,
      event: payload.event,
      reason: payload.reason,
      raw_remote_jid: payload.raw_remote_jid || null,
      normalized_remote_jid: payload.normalized_remote_jid || null,
      phone: payload.phone || null,
      wa_message_id: payload.wa_message_id || null,
      from_me: payload.from_me ?? null,
      raw_payload: payload.raw_payload || {},
    });
  } catch {
    // no-op: ignored events logging must not break webhook processing
  }
}

async function handleWebhookInbound(serviceClient: ReturnType<typeof createClient>, body: Record<string, unknown>) {
  const schema = crmSchema(serviceClient);
  const event = (
    asString(body.event) ||
    asString(asRecord(body.data).event) ||
    ''
  ).toUpperCase();
  const instanceName =
    asString(body.instance) ||
    asString(body.instanceName) ||
    asString((body.data as Record<string, unknown> | undefined)?.instance) ||
    asString((body.data as Record<string, unknown> | undefined)?.instanceName);

  if (!instanceName) {
    return { ok: true, ignored: true, reason: 'missing_instance_name' };
  }

  const { data: instance } = await schema.from('whatsapp_instances').select('*').eq('instance_name', instanceName).maybeSingle();
  if (!instance?.id) {
    return { ok: true, ignored: true, reason: 'instance_not_found' };
  }

  const eventData = isRecord(body.data) ? body.data : body;
  const ignore = async (
    reason: string,
    extra: {
      rawRemoteJid?: string | null;
      normalizedRemoteJid?: string | null;
      phone?: string | null;
      waMessageId?: string | null;
      fromMe?: boolean | null;
      includePayload?: boolean;
    } = {},
  ) => {
    await logIgnoredInternalCrmWebhookEvent(schema, {
      instance_id: String(instance.id),
      event,
      reason,
      raw_remote_jid: extra.rawRemoteJid || null,
      normalized_remote_jid: extra.normalizedRemoteJid || null,
      phone: extra.phone || null,
      wa_message_id: extra.waMessageId || null,
      from_me: extra.fromMe ?? null,
      raw_payload: extra.includePayload ? body : undefined,
    });
    return { ok: true, ignored: true, reason };
  };

  if (event === 'QRCODE_UPDATED') {
    const qrCode = extractInternalInstanceQrCode(eventData) || extractInternalInstanceQrCode(body);

    await schema
      .from('whatsapp_instances')
      .update({
        qr_code_base64: qrCode,
        status: 'connecting',
        updated_at: nowIso(),
      })
      .eq('id', instance.id);

    return { ok: true, event, instance_id: instance.id };
  }

  if (event === 'CONNECTION_UPDATE') {
    const nextStatus = normalizeInternalCrmInstanceStatus(
      extractInternalInstanceState(eventData) || extractInternalInstanceState(body),
    );
    const phoneNumber = nextStatus === 'connected'
      ? extractInternalInstancePhoneNumber(eventData) || extractInternalInstancePhoneNumber(body)
      : null;
    const nextQrCode = nextStatus === 'connecting'
      ? extractInternalInstanceQrCode(eventData) || extractInternalInstanceQrCode(body) || asString(instance.qr_code_base64)
      : null;

    await schema
      .from('whatsapp_instances')
      .update({
        status: nextStatus,
        phone_number: phoneNumber,
        qr_code_base64: nextQrCode,
        updated_at: nowIso(),
      })
      .eq('id', instance.id);

    return { ok: true, event, instance_id: instance.id, status: nextStatus };
  }

  // --- Handle SEND_MESSAGE ack from Evolution (outbound already saved by append_message) ---
  if (event === 'SEND_MESSAGE') {
    return { ok: true, ignored: true, reason: 'send_message_ack' };
  }

  // --- Handle MESSAGES_UPDATE for delivery status tracking ---
  if (event === 'MESSAGES_UPDATE') {
    const updateNode = isRecord(body.data) ? body.data : body;
    const updateWaMessageId =
      asString((updateNode.key as Record<string, unknown> | undefined)?.id) ||
      asString((updateNode as Record<string, unknown>).id);
    // Evolution sends status as a number: 2=sent/SERVER_ACK, 3=delivered/DELIVERY_ACK, 4=read/READ, 5=played
    const rawStatus = (updateNode as Record<string, unknown>).status;
    const statusNum = typeof rawStatus === 'number' ? rawStatus : parseInt(String(rawStatus), 10);
    let mappedStatus: string | null = null;
    if (statusNum === 2) mappedStatus = 'sent';
    else if (statusNum === 3) mappedStatus = 'delivered';
    else if (statusNum === 4 || statusNum === 5) mappedStatus = 'read';

    if (updateWaMessageId && mappedStatus) {
      await schema
        .from('messages')
        .update({ delivery_status: mappedStatus, ...(mappedStatus === 'read' ? { read_at: nowIso() } : {}) })
        .eq('whatsapp_instance_id', instance.id)
        .eq('wa_message_id', updateWaMessageId);
      return { ok: true, event, wa_message_id: updateWaMessageId, delivery_status: mappedStatus };
    }
    return { ok: true, ignored: true, reason: 'messages_update_no_match' };
  }

  const messageNode = isRecord(body.data) ? body.data : body;

  // --- Resolve fromMe flag (outbound messages sent from WhatsApp phone or CRM) ---
  const fromMe =
    (messageNode.key as Record<string, unknown> | undefined)?.fromMe === true ||
    (messageNode as Record<string, unknown>).fromMe === true;
  const inboundPushName = !fromMe
    ? (
      asString((messageNode as Record<string, unknown>).pushName) ||
      asString(((messageNode as Record<string, unknown>).key as Record<string, unknown> | undefined)?.pushName) ||
      asString(body.pushName) ||
      asString((body.data as Record<string, unknown> | undefined)?.pushName)
    )
    : null;

  const rawRemoteJid =
    asString(messageNode.remoteJid) ||
    asString((messageNode.key as Record<string, unknown> | undefined)?.remoteJid) ||
    asString(messageNode.number);
  if (isInternalCrmGroupOrBroadcastJid(rawRemoteJid)) {
    return await ignore('group_or_broadcast_jid', { rawRemoteJid, includePayload: false });
  }

  const remoteJid = normalizeInternalCrmRemoteJid(rawRemoteJid);
  const phone = extractInternalCrmContactPhoneFromWebhook(messageNode);
  const waMessageId =
    asString((messageNode.key as Record<string, unknown> | undefined)?.id) ||
    asString(messageNode.id);

  if (!phone) {
    return await ignore('missing_contact_phone', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      waMessageId,
      fromMe,
    });
  }

  if (!waMessageId) {
    return await ignore('missing_wa_message_id', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      phone,
      fromMe,
    });
  }

  const adminNotificationNumbers = await getInternalCrmAdminNotificationPhones(schema);
  if (adminNotificationNumbers.has(phone)) {
    return await ignore('admin_notification_number', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      phone,
      waMessageId,
      fromMe,
    });
  }

  const existingMessage = await schema
    .from('messages')
    .select('id')
    .eq('whatsapp_instance_id', instance.id)
    .eq('wa_message_id', waMessageId)
    .limit(1)
    .maybeSingle();
  if (existingMessage.error) {
    throw { status: 500, code: 'webhook_message_query_failed', error: existingMessage.error };
  }
  if (existingMessage.data?.id) {
    return { ok: true, duplicate: true, wa_message_id: waMessageId };
  }

  // --- Resolve message type and text content (support media + text) ---
  const msg = messageNode as Record<string, unknown>;
  const msgObj = isRecord(msg.message) ? (msg.message as Record<string, unknown>) : null;
  const rawMsgType =
    asString(msg.messageType) ||
    asString(msg.type) ||
    (msgObj ? Object.keys(msgObj).find((k) =>
      ['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage',
       'audioMessage', 'documentMessage', 'stickerMessage', 'contactMessage',
       'locationMessage'].includes(k)
    ) || null : null);

  // Map Evolution message type to internal CRM message_type
  let dbMessageType: 'text' | 'image' | 'video' | 'audio' | 'document' = 'text';
  const isMediaMessage = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'].includes(rawMsgType || '');
  if (rawMsgType === 'imageMessage' || rawMsgType === 'stickerMessage') dbMessageType = 'image';
  else if (rawMsgType === 'videoMessage') dbMessageType = 'video';
  else if (rawMsgType === 'audioMessage') dbMessageType = 'audio';
  else if (rawMsgType === 'documentMessage') dbMessageType = 'document';

  const mediaNode = rawMsgType && msgObj ? asRecord(msgObj[rawMsgType]) : {};
  const mediaMimeType =
    asString(mediaNode.mimetype) ||
    asString(mediaNode.mimeType) ||
    asString(mediaNode.fileMimetype);
  const mediaFileName =
    asString(mediaNode.fileName) ||
    asString(mediaNode.filename) ||
    asString(mediaNode.title);
  const mediaVariant =
    rawMsgType === 'stickerMessage'
      ? 'sticker'
      : (rawMsgType === 'videoMessage' && asBoolean(mediaNode.gifPlayback))
        ? 'gif'
        : (rawMsgType === 'audioMessage' && asBoolean(mediaNode.ptt))
          ? 'voice_note'
          : 'standard';
  const mediaResolverMessagePayload = isMediaMessage
    ? buildInternalCrmMediaResolverMessagePayload(msg, msgObj, rawMsgType || null)
    : null;

  // Extract text body — support text, captions, and media placeholders
  let bodyText =
    asString((msgObj as Record<string, unknown> | null)?.conversation) ||
    asString(((msgObj as Record<string, unknown> | null)?.extendedTextMessage as Record<string, unknown> | undefined)?.text) ||
    asString(msg.text) ||
    asString(msg.body);

  // For media messages: extract caption or generate placeholder
  if (!bodyText && isMediaMessage && msgObj) {
    const typeNode = msgObj[rawMsgType!] as Record<string, unknown> | undefined;
    bodyText =
      asString(typeNode?.caption) ||
      asString(typeNode?.fileName) ||
      buildInternalCrmAttachmentPlaceholder(dbMessageType, { media_variant: mediaVariant });
  }

  if (!bodyText && !isMediaMessage) {
    return await ignore('missing_body', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      phone,
      waMessageId,
      fromMe,
    });
  }

  const { data: threadData, error: threadError } = await schema
    .rpc('get_or_create_whatsapp_thread', {
      p_instance_id: String(instance.id),
      p_remote_jid: remoteJid,
      p_phone: phone,
      p_display_name: inboundPushName || phone,
      p_from_me: fromMe,
      p_allow_create: !fromMe,
    })
    .maybeSingle();

  if (threadError) {
    const threadErrorMessage = asString(threadError.message) || asString(threadError.code) || 'thread_resolution_failed';
    const ignoredThreadErrors = new Set([
      'instance_scope_missing',
      'from_me_client_not_found',
      'missing_contact_phone',
      'instance_not_found',
    ]);
    const ignoredReason = Array.from(ignoredThreadErrors).find((reason) => threadErrorMessage.includes(reason));
    if (ignoredReason) {
      return await ignore(ignoredReason, {
        rawRemoteJid,
        normalizedRemoteJid: remoteJid,
        phone,
        waMessageId,
        fromMe,
        includePayload: ignoredReason === 'instance_scope_missing',
      });
    }
    throw { status: 500, code: 'webhook_thread_resolution_failed', error: threadError };
  }

  const thread = isRecord(threadData) ? threadData : {};
  const threadClientId = asString(thread.client_id);
  const threadContactId = asString(thread.contact_id);
  const threadConversationId = asString(thread.conversation_id);

  if (!threadClientId || !threadConversationId) {
    return await ignore('thread_resolution_missing_ids', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      phone,
      waMessageId,
      fromMe,
    });
  }

  const [
    { data: clientData, error: clientError },
    { data: contactData, error: contactError },
    { data: conversationData, error: conversationError },
  ] = await Promise.all([
    schema.from('clients').select('*').eq('id', threadClientId).maybeSingle(),
    threadContactId
      ? schema.from('client_contacts').select('*').eq('id', threadContactId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    schema.from('conversations').select('*').eq('id', threadConversationId).maybeSingle(),
  ]);

  if (clientError) throw { status: 500, code: 'webhook_client_query_failed', error: clientError };
  if (contactError) throw { status: 500, code: 'webhook_contact_query_failed', error: contactError };
  if (conversationError) throw { status: 500, code: 'webhook_conversation_query_failed', error: conversationError };

  let client = clientData as Record<string, unknown> | null;
  let contact = contactData as Record<string, unknown> | null;
  const conversation = conversationData as Record<string, unknown> | null;

  if (!client?.id || !conversation?.id) {
    return await ignore('thread_entities_not_available', {
      rawRemoteJid,
      normalizedRemoteJid: remoteJid,
      phone,
      waMessageId,
      fromMe,
    });
  }

  if (!fromMe && inboundPushName) {
    const reconciledIdentity = await reconcileInternalCrmInboundIdentity(schema, {
      client: client as Record<string, unknown>,
      contact: contact as Record<string, unknown> | null,
      inboundDisplayName: inboundPushName,
      phone,
      instanceDisplayName: asString((instance as Record<string, unknown>).display_name),
    });
    client = reconciledIdentity.client;
    contact = reconciledIdentity.contact;
  }

  // Determine direction: fromMe → outbound (sent from WhatsApp phone), else inbound
  const direction = fromMe ? 'outbound' : 'inbound';
  const messageMetadata = mergeRecord(body, {
    instance_name: instanceName,
    media_variant: mediaVariant,
    attachment_mimetype: mediaMimeType,
    attachment_name: mediaFileName,
    ...(mediaResolverMessagePayload ? { media_resolver_message: mediaResolverMessagePayload } : {}),
  });
  const previewText = buildInternalCrmMessagePreview(dbMessageType, bodyText || '', messageMetadata);

  const canonicalRemoteJid = asString(conversation.remote_jid) || remoteJid || `${phone}@s.whatsapp.net`;

  const { data: message, error: messageError } = await schema.from('messages').insert({
    conversation_id: conversation.id,
    whatsapp_instance_id: instance.id,
    direction,
    body: bodyText || '',
    message_type: dbMessageType,
    attachment_url: null,
    attachment_ready: isMediaMessage ? false : true,
    attachment_mimetype: isMediaMessage ? mediaMimeType : null,
    attachment_name: isMediaMessage ? mediaFileName : null,
    attachment_error_message: isMediaMessage ? 'MEDIA_RESOLVER_QUEUED' : null,
    wa_message_id: waMessageId || null,
    remote_jid: canonicalRemoteJid,
    delivery_status: fromMe ? 'sent' : 'delivered',
    metadata: messageMetadata,
  }).select('*').single();

  if (messageError || !message?.id) {
    if (asString(messageError?.code) === '23505') {
      return { ok: true, duplicate: true, wa_message_id: waMessageId };
    }
    throw { status: 500, code: 'webhook_message_insert_failed', error: messageError };
  }

  await schema.from('conversations').update({
    last_message_at: message.created_at,
    last_message_preview: previewText,
    remote_jid: canonicalRemoteJid,
    contact_phone: phone,
    updated_at: nowIso(),
  }).eq('id', conversation.id);

  if (isMediaMessage && message?.id) {
    enqueueInternalEdgeFunction(
      'internal-crm-media-resolver',
      {
        messageId: String(message.id),
        waMessageId,
        instanceName,
        mimeType: mediaMimeType,
        fileName: mediaFileName,
        messageType: dbMessageType,
        mediaVariant,
        evolutionMessage: mediaResolverMessagePayload,
      },
      async (resolverError) => {
        if (resolverErrorLooksHandled(resolverError)) return;
        await schema.from('messages').update({
          attachment_ready: false,
          attachment_error: true,
          attachment_error_message: `RESOLVER_DISPATCH_FAILED:${shortErrorMessage(resolverError)}`,
        }).eq('id', message.id);
      },
    );
  }

  const clientUpdatePayload: Record<string, unknown> = {
    primary_phone: client.primary_phone || phone,
    last_contact_at: message.created_at,
    updated_at: nowIso(),
  };
  // Inbound WhatsApp only updates contact context. Pipeline movement stays explicit.
  if (!fromMe) {
    const { data: primaryOpenDeal } = await schema
      .from('deals')
      .select('id, commercial_context')
      .eq('client_id', client.id)
      .eq('status', 'open')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (primaryOpenDeal?.id) {
      const dealContext = asRecord(primaryOpenDeal.commercial_context);
      const arkanContext = asRecord(dealContext.arkan);
      const cadenceContext = asRecord(arkanContext.contact_cadence);
      await schema
        .from('deals')
        .update({
          commercial_context: mergeRecord(dealContext, {
            arkan: mergeRecord(arkanContext, {
              contact_cadence: mergeRecord(cadenceContext, {
                status: 'responded',
                last_whatsapp_reply_at: message.created_at,
              }),
            }),
          }),
          updated_at: nowIso(),
        })
        .eq('id', primaryOpenDeal.id);
    }
  }
  await schema.from('clients').update(clientUpdatePayload).eq('id', client.id);

  return { ok: true, message };
}

async function processAgentJobs(serviceClient: ReturnType<typeof createClient>) {
  return processAgentJobsWithOptions(serviceClient, {});
}

async function resolveConnectedInternalCrmInstance(
  schema: ReturnType<typeof crmSchema>,
  preferredInstanceId: string | null,
  options: { allowFallback?: boolean } = {},
) {
  if (preferredInstanceId) {
    const { data: preferred } = await schema
      .from('whatsapp_instances')
      .select('id, instance_name, status')
      .eq('id', preferredInstanceId)
      .eq('status', 'connected')
      .maybeSingle();

    if (preferred?.id) return preferred;
  }

  if (options.allowFallback === false) {
    return null;
  }

  const { data: fallback } = await schema
    .from('whatsapp_instances')
    .select('id, instance_name, status')
    .eq('status', 'connected')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return fallback || null;
}

async function resolveSolarZapInternalNotificationInstance(
  schema: ReturnType<typeof crmSchema>,
) {
  const { data: byDisplayName } = await schema
    .from('whatsapp_instances')
    .select('id, instance_name, status')
    .eq('status', 'connected')
    .eq('display_name', 'SolarZap')
    .limit(1)
    .maybeSingle();

  if (byDisplayName?.id) return byDisplayName;

  const { data: byInstanceName } = await schema
    .from('whatsapp_instances')
    .select('id, instance_name, status')
    .eq('status', 'connected')
    .ilike('instance_name', '%solarzap%')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return byInstanceName || null;
}

async function findLatestWhatsappConversationForClient(
  schema: ReturnType<typeof crmSchema>,
  clientId: string | null,
) {
  if (!clientId) return null;

  const { data } = await schema
    .from('conversations')
    .select('*')
    .eq('client_id', clientId)
    .eq('channel', 'whatsapp')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return data || null;
}

async function ensurePrimaryContactForClient(
  schema: ReturnType<typeof crmSchema>,
  client: Record<string, unknown>,
) {
  const clientId = asString(client.id);
  if (!clientId) return null;

  const { data: existing } = await schema
    .from('client_contacts')
    .select('*')
    .eq('client_id', clientId)
    .eq('is_primary', true)
    .maybeSingle();

  if (existing?.id) return existing;

  const { data } = await schema
    .from('client_contacts')
    .insert({
      client_id: clientId,
      name: asString(client.primary_contact_name) || asString(client.company_name) || 'Contato principal',
      phone: normalizePhone(client.primary_phone) || null,
      email: asString(client.primary_email),
      role_label: 'Contato principal',
      is_primary: true,
    })
    .select('*')
    .single();

  return data || null;
}

async function ensureWhatsappConversationForClient(
  schema: ReturnType<typeof crmSchema>,
  client: Record<string, unknown>,
  instanceId: string,
) {
  const clientId = asString(client.id);
  if (!clientId) return null;

  const { data: existing } = await schema
    .from('conversations')
    .select('*')
    .eq('client_id', clientId)
    .eq('channel', 'whatsapp')
    .eq('whatsapp_instance_id', instanceId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing?.id) return existing;

  const contact = await ensurePrimaryContactForClient(schema, client);
  const { data } = await schema
    .from('conversations')
    .insert({
      client_id: clientId,
      contact_id: asString(contact?.id),
      whatsapp_instance_id: instanceId,
      channel: 'whatsapp',
      status: 'open',
      subject: asString(client.company_name) || asString(client.primary_contact_name) || 'CRM interno',
      last_message_at: nowIso(),
      last_message_preview: null,
    })
    .select('*')
    .single();

  return data || null;
}

async function isAutomationRunInCooldown(
  schema: ReturnType<typeof crmSchema>,
  settings: Record<string, unknown>,
  run: Record<string, unknown>,
) {
  if (asString(run.channel) !== 'whatsapp_admin') return false;

  const cooldownMinutes = clamp(asNumber(settings.notification_cooldown_minutes, 60), 1, 1440);
  const threshold = new Date(Date.now() - (cooldownMinutes * 60_000)).toISOString();

  let query = schema
    .from('automation_runs')
    .select('id')
    .eq('automation_key', asString(run.automation_key) || '')
    .eq('status', 'completed')
    .gte('processed_at', threshold)
    .neq('id', asString(run.id) || '');

  if (asString(run.client_id)) query = query.eq('client_id', asString(run.client_id));
  else if (asString(run.deal_id)) query = query.eq('deal_id', asString(run.deal_id));
  else return false;

  const { data } = await query.limit(1).maybeSingle();
  return Boolean(data?.id);
}

async function createAutomationTaskFromRule(
  schema: ReturnType<typeof crmSchema>,
  rule: Record<string, unknown>,
  run: Record<string, unknown>,
  templatePayload: Record<string, unknown>,
) {
  const metadata = mergeRecord(asRecord(rule.metadata), asRecord(asRecord(run.payload).rule_metadata));
  const shouldCreateTask = asBoolean(metadata.create_task, asString(rule.channel) === 'internal_task');
  if (!shouldCreateTask) return null;

  const titleSource =
    asString(metadata.task_title) ||
    asString(templatePayload.task_title) ||
    asString(rule.name) ||
    'Acompanhar automação';
  const notesSource =
    asString(metadata.task_notes) ||
    asString(templatePayload.task_notes) ||
    asString(asRecord(run.payload).template_body) ||
    asString(rule.description);

  const title = renderAutomationTemplate(titleSource, templatePayload) || titleSource;
  const notes = notesSource ? renderAutomationTemplate(notesSource, templatePayload) || notesSource : null;

  const { data, error } = await schema
    .from('tasks')
    .insert({
      client_id: asString(run.client_id),
      deal_id: asString(run.deal_id),
      owner_user_id: null,
      title,
      notes,
      due_at: asString(templatePayload.task_due_at) || asString(run.scheduled_at) || nowIso(),
      status: 'open',
      task_kind: asString(metadata.task_kind) || (asString(rule.channel) === 'internal_task' ? 'system' : 'next_action'),
      metadata: {
        automation_run_id: asString(run.id),
        automation_key: asString(run.automation_key),
        trigger_event: asString(run.trigger_event),
      },
    })
    .select('*')
    .single();

  if (error || !data?.id) throw { status: 500, code: 'automation_task_insert_failed', error };

  if (data.client_id && String(data.task_kind || '') === 'next_action') {
    await schema.from('clients').update({
      next_action: data.title,
      next_action_at: data.due_at,
      updated_at: nowIso(),
    }).eq('id', data.client_id);
  }

  return data;
}

async function dispatchAutomationWhatsappLead(
  schema: ReturnType<typeof crmSchema>,
  settings: Record<string, unknown>,
  run: Record<string, unknown>,
  context: {
    client: Record<string, unknown> | null;
  },
  bodyText: string | null,
  templatePayload: Record<string, unknown>,
) {
  const phone = normalizePhone(templatePayload.primary_phone || context.client?.primary_phone);
  if (!phone) {
    return { status: 'failed', reason: 'missing_client_phone' };
  }

  const preferredLeadInstanceId = asString(settings.default_whatsapp_instance_id);
  if (!preferredLeadInstanceId) {
    return { status: 'failed', reason: 'missing_lead_whatsapp_instance' };
  }

  const connectedInstance = await resolveConnectedInternalCrmInstance(
    schema,
    preferredLeadInstanceId,
    { allowFallback: false },
  );

  if (!connectedInstance?.id || !connectedInstance.instance_name) {
    return { status: 'failed', reason: 'no_connected_whatsapp_instance' };
  }

  if (!bodyText) {
    return { status: 'skipped', reason: 'missing_message_body' };
  }

  const sendResponse = await evolutionRequest(`/message/sendText/${connectedInstance.instance_name}`, {
    method: 'POST',
    body: JSON.stringify({ number: phone, text: bodyText }),
  });

  const conversation = context.client
    ? await ensureWhatsappConversationForClient(schema, context.client, String(connectedInstance.id))
    : null;

  if (conversation?.id) {
    const { data: message, error: messageError } = await schema.from('messages').insert({
      conversation_id: conversation.id,
      whatsapp_instance_id: connectedInstance.id,
      direction: 'outbound',
      body: bodyText,
      message_type: 'text',
      wa_message_id: asString(sendResponse?.key?.id),
      remote_jid: normalizeRemoteJid(phone),
      delivery_status: 'sent',
      metadata: {
        source: 'automation',
        automation_run_id: asString(run.id),
        automation_key: asString(run.automation_key),
      },
    }).select('*').single();

    if (messageError || !message?.id) throw { status: 500, code: 'automation_message_insert_failed', error: messageError };

    await schema.from('conversations').update({
      last_message_at: message.created_at,
      last_message_preview: bodyText,
      updated_at: nowIso(),
    }).eq('id', conversation.id);

    if (context.client?.id) {
      await schema.from('clients').update({
        last_contact_at: message.created_at,
        updated_at: nowIso(),
      }).eq('id', context.client.id);
    }
  }

  return {
    status: 'completed',
    delivered_count: 1,
    instance_id: String(connectedInstance.id),
    wa_message_id: asString(sendResponse?.key?.id),
  };
}

async function dispatchAutomationWhatsappAdmin(
  schema: ReturnType<typeof crmSchema>,
  settings: Record<string, unknown>,
  run: Record<string, unknown>,
  bodyText: string | null,
  templatePayload: Record<string, unknown>,
) {
  const numbers = normalizeTextArray(settings.admin_notification_numbers)
    .map((value) => normalizePhone(value))
    .filter(Boolean);

  if (numbers.length === 0) {
    return { status: 'skipped', reason: 'admin_numbers_not_configured' };
  }

  const connectedInstance = await resolveSolarZapInternalNotificationInstance(schema);

  if (!connectedInstance?.id || !connectedInstance.instance_name) {
    return { status: 'failed', reason: 'no_connected_whatsapp_instance' };
  }

  if (!bodyText) {
    return { status: 'skipped', reason: 'missing_message_body' };
  }

  const deliveries: Array<Record<string, unknown>> = [];
  const failures: Array<Record<string, unknown>> = [];

  for (const number of numbers) {
    try {
      const sendResponse = await evolutionRequest(`/message/sendText/${connectedInstance.instance_name}`, {
        method: 'POST',
        body: JSON.stringify({ number, text: bodyText }),
      });
      deliveries.push({ number, wa_message_id: asString(sendResponse?.key?.id) });
    } catch (error) {
      failures.push({
        number,
        reason: asString((error as { message?: unknown }).message) || 'admin_whatsapp_send_failed',
      });
    }
  }

  if (deliveries.length === 0) {
    return {
      status: 'failed',
      reason: asString(failures[0]?.reason) || 'admin_whatsapp_send_failed',
      failures,
    };
  }

  return {
    status: 'completed',
    delivered_count: deliveries.length,
    failed_count: failures.length,
    deliveries,
    failures,
    instance_id: String(connectedInstance.id),
  };
}

async function claimDueInternalCrmAutomationRuns(
  schema: ReturnType<typeof crmSchema>,
  limit: number,
) {
  const now = nowIso();
  const staleProcessingThresholdIso = new Date(Date.now() - 10 * 60_000).toISOString();

  await schema
    .from('automation_runs')
    .update({ status: 'pending', updated_at: now })
    .eq('status', 'processing')
    .is('processed_at', null)
    .lt('updated_at', staleProcessingThresholdIso);

  const { data: dueRuns, error: dueRunsError } = await schema
    .from('automation_runs')
    .select('*')
    .eq('status', 'pending')
    .lte('scheduled_at', now)
    .order('scheduled_at', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(limit);

  if (dueRunsError) {
    throw {
      status: 500,
      code: 'automation_runs_claim_failed',
      error: dueRunsError,
      message: asString((dueRunsError as { message?: unknown })?.message) || 'Falha ao listar automações vencidas.',
    };
  }

  const dueRunIds = (dueRuns || [])
    .map((row) => asString(row.id))
    .filter((value): value is string => Boolean(value));

  if (dueRunIds.length === 0) {
    return { data: [], error: null };
  }

  const { data: claimedRuns, error: claimedRunsError } = await schema
    .from('automation_runs')
    .update({ status: 'processing', updated_at: now })
    .in('id', dueRunIds)
    .eq('status', 'pending')
    .select('*');

  if (claimedRunsError) {
    throw {
      status: 500,
      code: 'automation_runs_claim_failed',
      error: claimedRunsError,
      message: asString((claimedRunsError as { message?: unknown })?.message) || 'Falha ao reservar automações vencidas.',
    };
  }

  return { data: claimedRuns || [], error: null };
}

async function executeAutomationRun(
  serviceClient: ReturnType<typeof createClient>,
  run: Record<string, unknown>,
  rule: Record<string, unknown>,
  settings: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const runPayload = asRecord(run.payload);
  const context = await resolveAutomationContextEntities(serviceClient, runPayload);
  const templatePayload = buildAutomationTemplatePayload(
    context,
    mergeRecord(runPayload, {
      automation_name: asString(rule.name),
      event_at: asString(runPayload.event_at) || asString(run.scheduled_at) || nowIso(),
    }),
    asString(run.trigger_event) || asString(rule.trigger_event) || 'automation',
  );

  if (await isAutomationRunInCooldown(schema, settings, run)) {
    return {
      status: 'skipped',
      reason: 'notification_cooldown',
    };
  }

  const bodyText =
    asString(runPayload.template_body) ||
    renderAutomationTemplate(asString(rule.template), templatePayload) ||
    asString(rule.description);

  let dispatchResult: Record<string, unknown> = { status: 'skipped', reason: 'no_dispatch_channel' };
  if (asString(rule.channel) === 'whatsapp_lead') {
    dispatchResult = await dispatchAutomationWhatsappLead(schema, settings, run, { client: context.client }, bodyText, templatePayload);
  } else if (asString(rule.channel) === 'whatsapp_admin') {
    dispatchResult = await dispatchAutomationWhatsappAdmin(schema, settings, run, bodyText, templatePayload);
  } else if (asString(rule.channel) === 'internal_task') {
    dispatchResult = { status: 'completed', reason: 'task_only_rule' };
  }

  const task = await createAutomationTaskFromRule(schema, rule, run, templatePayload);

  if (asString(dispatchResult.status) === 'failed') {
    return {
      status: 'failed',
      reason: asString(dispatchResult.reason) || 'automation_dispatch_failed',
      dispatch: dispatchResult,
      task_id: asString(task?.id),
    };
  }

  return {
    status: asString(dispatchResult.status) === 'skipped' && !task?.id ? 'skipped' : 'completed',
    body_text: bodyText,
    dispatch: dispatchResult,
    task_id: asString(task?.id),
  };
}

async function processAutomationRunsWithOptions(
  serviceClient: ReturnType<typeof createClient>,
  options: { limit?: number; runIds?: string[] },
) {
  const schema = crmSchema(serviceClient);
  const limit = clamp(asNumber(options.limit, 20), 1, 100);
  const explicitRunIds = Array.isArray(options.runIds)
    ? options.runIds.map((value) => asString(value)).filter((value): value is string => Boolean(value))
    : [];

  let runs: Record<string, unknown>[] = [];

  if (explicitRunIds.length > 0) {
    const { data, error } = await schema
      .from('automation_runs')
      .select('*')
      .in('id', explicitRunIds)
      .order('scheduled_at', { ascending: true });

    if (error) throw { status: 500, code: 'automation_runs_query_failed', error };
    runs = (data || []).map((row) => ({ ...row }));

    if (runs.length > 0) {
      await schema
        .from('automation_runs')
        .update({ status: 'processing', updated_at: nowIso() })
        .in('id', runs.map((run) => String(run.id || '')))
        .in('status', ['pending', 'processing']);
      runs = runs.map((run) => ({ ...run, status: 'processing' }));
    }
  } else {
    const { data, error } = await claimDueInternalCrmAutomationRuns(schema, limit);
    if (error) {
      throw {
        status: 500,
        code: 'automation_runs_claim_failed',
        error,
        message: asString((error as { message?: unknown })?.message) || 'Falha ao reservar automações vencidas.',
      };
    }
    runs = Array.isArray(data) ? data.map((row) => ({ ...row })) : [];
  }

  if (runs.length === 0) {
    return {
      ok: true,
      processed_run_ids: [],
      failed_runs: [],
      processed_count: 0,
      failed_count: 0,
    };
  }

  const settings = await getAutomationSettingsRecord(serviceClient);
  const automationIds = Array.from(new Set(runs.map((run) => asString(run.automation_id)).filter((id): id is string => Boolean(id))));
  const { data: rules, error: rulesError } = await schema.from('automation_rules').select('*').in('id', automationIds);
  if (rulesError) throw { status: 500, code: 'automation_rules_query_failed', error: rulesError };

  const ruleById = new Map((rules || []).map((rule) => [String(rule.id), rule]));
  const processedRunIds: string[] = [];
  const failedRuns: Array<{ run_id: string; reason: string }> = [];

  for (const run of runs) {
    const runId = String(run.id || '');
    const rule = ruleById.get(String(run.automation_id || ''));

    try {
      if (!rule?.id) throw new Error('automation_rule_not_found');

      const outcome = await executeAutomationRun(serviceClient, run, rule, settings);
      const finalStatus = asString(outcome.status) === 'failed'
        ? 'failed'
        : asString(outcome.status) === 'skipped'
          ? 'skipped'
          : 'completed';
      const processedAt = nowIso();
      const errorReason = asString(outcome.reason);
      const nextAttemptCount = asNumber(run.attempt_count, 0) + 1;
      const shouldRetryTransientFailure =
        finalStatus === 'failed' &&
        isEvolutionAutomationFailure(errorReason) &&
        nextAttemptCount < 4;

      await schema
        .from('automation_runs')
        .update({
          status: shouldRetryTransientFailure ? 'pending' : finalStatus,
          processed_at: shouldRetryTransientFailure ? null : processedAt,
          scheduled_at: shouldRetryTransientFailure
            ? addMinutesIso(processedAt, getTransientAutomationRetryDelayMinutes(nextAttemptCount))
            : asString(run.scheduled_at) || processedAt,
          attempt_count: nextAttemptCount,
          last_error: finalStatus === 'failed' ? errorReason : null,
          result_payload: outcome,
          updated_at: processedAt,
        })
        .eq('id', run.id);

      await schema
        .from('automation_rules')
        .update({
          last_run_at: processedAt,
          last_run_status: shouldRetryTransientFailure ? 'pending' : finalStatus,
          updated_at: processedAt,
        })
        .eq('id', rule.id);

      if (finalStatus === 'failed') {
        if (shouldRetryTransientFailure) {
          failedRuns.push({ run_id: runId, reason: `requeued:${errorReason || 'automation_dispatch_failed'}` });
          continue;
        }

        failedRuns.push({ run_id: runId, reason: errorReason || 'automation_dispatch_failed' });

        if (
          asString(run.trigger_event) !== 'automation_failed' &&
          asString(run.automation_key) !== 'admin_critical_automation_failure'
        ) {
          await queueAutomationEvent(serviceClient, 'automation_failed', {
            client_id: asString(run.client_id),
            deal_id: asString(run.deal_id),
            appointment_id: asString(run.appointment_id),
            conversation_id: asString(run.conversation_id),
            automation_name: asString(rule.name),
            event_at: processedAt,
            event_key: `automation_failed:${runId}`,
            nome: asString(asRecord(run.payload).nome),
          }, { processDueNow: true });
        }
      } else {
        processedRunIds.push(runId);
      }
    } catch (error) {
      const processedAt = nowIso();
      const reason = asString((error as { message?: unknown }).message) || 'automation_run_failed';
      const nextAttemptCount = asNumber(run.attempt_count, 0) + 1;
      const shouldRetryTransientFailure =
        isEvolutionAutomationFailure(reason) &&
        nextAttemptCount < 4;

      await schema
        .from('automation_runs')
        .update({
          status: shouldRetryTransientFailure ? 'pending' : 'failed',
          processed_at: shouldRetryTransientFailure ? null : processedAt,
          scheduled_at: shouldRetryTransientFailure
            ? addMinutesIso(processedAt, getTransientAutomationRetryDelayMinutes(nextAttemptCount))
            : asString(run.scheduled_at) || processedAt,
          attempt_count: nextAttemptCount,
          last_error: reason,
          result_payload: { error: reason },
          updated_at: processedAt,
        })
        .eq('id', run.id);

      if (rule?.id) {
        await schema
          .from('automation_rules')
          .update({
            last_run_at: processedAt,
            last_run_status: shouldRetryTransientFailure ? 'pending' : 'failed',
            updated_at: processedAt,
          })
          .eq('id', rule.id);
      }

      if (shouldRetryTransientFailure) {
        failedRuns.push({ run_id: runId, reason: `requeued:${reason}` });
        continue;
      }

      failedRuns.push({ run_id: runId, reason });

      if (
        asString(run.trigger_event) !== 'automation_failed' &&
        asString(run.automation_key) !== 'admin_critical_automation_failure'
      ) {
        await queueAutomationEvent(serviceClient, 'automation_failed', {
          client_id: asString(run.client_id),
          deal_id: asString(run.deal_id),
          appointment_id: asString(run.appointment_id),
          conversation_id: asString(run.conversation_id),
          automation_name: asString(rule?.name) || asString(run.automation_key),
          event_at: processedAt,
          event_key: `automation_failed:${runId}`,
          nome: asString(asRecord(run.payload).nome),
        }, { processDueNow: true });
      }
    }
  }

  return {
    ok: true,
    processed_run_ids: processedRunIds,
    failed_runs: failedRuns,
    processed_count: processedRunIds.length,
    failed_count: failedRuns.length,
  };
}

async function processAutomationRuns(serviceClient: ReturnType<typeof createClient>) {
  return processAutomationRunsWithOptions(serviceClient, {});
}

function isEvolutionAutomationFailure(lastError: unknown): boolean {
  const reason = asString(lastError);
  if (!reason) return false;
  return (
    reason.startsWith('evolution_request_failed:')
    || reason.startsWith('evolution_request_timeout:')
    || reason === 'evolution_request_exhausted_retries'
  );
}

function getTransientAutomationRetryDelayMinutes(attemptCount: number): number {
  if (attemptCount <= 1) return 2;
  if (attemptCount === 2) return 5;
  return 15;
}

function chunkValues<T>(values: T[], chunkSize: number): T[][] {
  if (chunkSize <= 0) return [values];
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    chunks.push(values.slice(i, i + chunkSize));
  }
  return chunks;
}

async function replayFailedAutomationRuns(
  serviceClient: ReturnType<typeof createClient>,
  payload: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const sinceHours = clamp(asNumber(payload.since_hours, 24), 1, 720);
  const scanLimit = clamp(asNumber(payload.limit, 200), 1, 1_000);
  const requeueBatchSize = clamp(asNumber(payload.batch_size, 50), 1, 200);
  const processNow = asBoolean(payload.process_now, true);
  const sinceIso = new Date(Date.now() - (sinceHours * 3_600_000)).toISOString();

  const { data, error } = await schema
    .from('automation_runs')
    .select('id, last_error, processed_at')
    .eq('status', 'failed')
    .gte('processed_at', sinceIso)
    .order('processed_at', { ascending: true })
    .limit(scanLimit);

  if (error) throw { status: 500, code: 'automation_runs_replay_query_failed', error };

  const scannedRuns = (data || []).map((row) => ({ ...row }));
  const replayableRunIds: string[] = scannedRuns
    .filter((run) => isEvolutionAutomationFailure(run.last_error))
    .map((run) => asString(run.id))
    .filter((id): id is string => Boolean(id));

  if (replayableRunIds.length === 0) {
    return {
      ok: true,
      since_hours: sinceHours,
      since_iso: sinceIso,
      scanned_count: scannedRuns.length,
      replayable_count: 0,
      requeued_count: 0,
      process_now: processNow,
      processed_count: 0,
      failed_count: 0,
      processed_run_ids: [],
      failed_runs: [],
    };
  }

  const updatedAt = nowIso();
  for (const idsChunk of chunkValues<string>(replayableRunIds, requeueBatchSize)) {
    const { error: updateError } = await schema
      .from('automation_runs')
      .update({
        status: 'pending',
        scheduled_at: updatedAt,
        processed_at: null,
        last_error: null,
        result_payload: {},
        updated_at: updatedAt,
      })
      .in('id', idsChunk);

    if (updateError) throw { status: 500, code: 'automation_runs_replay_update_failed', error: updateError };
  }

  if (!processNow) {
    return {
      ok: true,
      since_hours: sinceHours,
      since_iso: sinceIso,
      scanned_count: scannedRuns.length,
      replayable_count: replayableRunIds.length,
      requeued_count: replayableRunIds.length,
      process_now: false,
      processed_count: 0,
      failed_count: 0,
      processed_run_ids: [],
      failed_runs: [],
    };
  }

  let processedCount = 0;
  let failedCount = 0;
  const processedRunIds: string[] = [];
  const failedRuns: Array<{ run_id: string; reason: string }> = [];

  for (const idsChunk of chunkValues<string>(replayableRunIds, 100)) {
    const processed = await processAutomationRunsWithOptions(serviceClient, {
      runIds: idsChunk,
      limit: idsChunk.length,
    });

    processedCount += asNumber(processed.processed_count, 0);
    failedCount += asNumber(processed.failed_count, 0);
    processedRunIds.push(...(Array.isArray(processed.processed_run_ids)
      ? processed.processed_run_ids
        .map((value) => asString(value))
        .filter((value): value is string => Boolean(value))
      : []));
    failedRuns.push(...(Array.isArray(processed.failed_runs)
      ? processed.failed_runs
        .map((value) => asRecord(value))
        .filter((value) => Boolean(asString(value.run_id)))
        .map((value) => ({
          run_id: asString(value.run_id) || '',
          reason: asString(value.reason) || 'automation_dispatch_failed',
        }))
      : []));
  }

  return {
    ok: true,
    since_hours: sinceHours,
    since_iso: sinceIso,
    scanned_count: scannedRuns.length,
    replayable_count: replayableRunIds.length,
    requeued_count: replayableRunIds.length,
    process_now: true,
    processed_count: processedCount,
    failed_count: failedCount,
    processed_run_ids: processedRunIds,
    failed_runs: failedRuns,
  };
}

async function checkAutomationHealth(serviceClient: ReturnType<typeof createClient>) {
  const schema = crmSchema(serviceClient);

  // 1. Connected WhatsApp instance?
  const { data: inst } = await schema
    .from('whatsapp_instances')
    .select('id, status, display_name')
    .eq('status', 'connected')
    .limit(1)
    .maybeSingle();

  // 2. Pending runs count
  const { count: pendingCount } = await schema
    .from('automation_runs')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'pending');

  // 3. Failed runs last 24h
  const since24h = new Date(Date.now() - 86_400_000).toISOString();
  const { count: failedCount } = await schema
    .from('automation_runs')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'failed')
    .gte('processed_at', since24h);

  // 4. Last processed run
  const { data: lastRun } = await schema
    .from('automation_runs')
    .select('processed_at')
    .not('processed_at', 'is', null)
    .order('processed_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  // 5. Check Evolution API reachable
  let evolutionReachable = false;
  try {
    const { baseUrl, apiKey } = getEvolutionEnv();
    const resp = await fetch(`${baseUrl}/instance/fetchInstances`, {
      headers: { apikey: apiKey },
    });
    evolutionReachable = resp.ok;
  } catch {
    // unreachable
  }

  return {
    ok: true,
    whatsapp_connected: !!inst?.id,
    whatsapp_instance_name: inst?.display_name || null,
    evolution_api_reachable: evolutionReachable,
    pending_runs_count: pendingCount || 0,
    failed_runs_last_24h: failedCount || 0,
    last_processed_at: lastRun?.processed_at || null,
  };
}

async function executeBroadcastAssistantJob(
  serviceClient: ReturnType<typeof createClient>,
  job: Record<string, unknown>,
  aiSettings: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const payload = isRecord(job.payload) ? job.payload : {};

  if (!asBoolean(aiSettings.is_enabled, false) || !asBoolean(aiSettings.broadcast_assistant_enabled, false)) {
    return {
      status: 'completed',
      skipped: true,
      reason: 'broadcast_assistant_disabled',
    };
  }

  const targetFilters = isRecord(payload.target_filters) ? payload.target_filters : {};
  const explicitClientIds = Array.isArray(payload.client_ids)
    ? payload.client_ids.map((value) => asString(value)).filter((value): value is string => Boolean(value))
    : [];

  const maxRecipients = clamp(
    asNumber(payload.max_recipients, asNumber(targetFilters.max_recipients, 100)),
    1,
    500,
  );

  const connectedInstance = await resolveConnectedInternalCrmInstance(
    schema,
    asString(payload.whatsapp_instance_id),
  );

  if (!connectedInstance?.id) {
    return {
      status: 'failed',
      reason: 'no_connected_whatsapp_instance',
    };
  }

  let clientsQuery = schema
    .from('clients')
    .select('id, company_name, primary_phone, current_stage_code, lifecycle_status, owner_user_id')
    .order('updated_at', { ascending: false });

  if (explicitClientIds.length > 0) {
    clientsQuery = clientsQuery.in('id', explicitClientIds);
  } else {
    const stageCode = asString(targetFilters.stage_code);
    if (stageCode) clientsQuery = clientsQuery.eq('current_stage_code', stageCode);

    const lifecycleStatus = asString(targetFilters.lifecycle_status);
    if (lifecycleStatus) clientsQuery = clientsQuery.eq('lifecycle_status', lifecycleStatus);

    const ownerUserId = asString(targetFilters.owner_user_id);
    if (ownerUserId) clientsQuery = clientsQuery.eq('owner_user_id', ownerUserId);

    const sourceChannel = asString(targetFilters.source_channel);
    if (sourceChannel) clientsQuery = clientsQuery.eq('source_channel', sourceChannel);
  }

  const { data: clients, error: clientsError } = await clientsQuery.limit(maxRecipients);
  if (clientsError) {
    return {
      status: 'failed',
      reason: 'clients_query_failed',
    };
  }

  const uniquePhoneSet = new Set<string>();
  const recipients = (clients || [])
    .map((client) => ({
      client_id: String(client.id),
      recipient_name: asString(client.company_name),
      recipient_phone: normalizePhone(client.primary_phone),
    }))
    .filter((recipient) => {
      if (!recipient.recipient_phone) return false;
      if (uniquePhoneSet.has(recipient.recipient_phone)) return false;
      uniquePhoneSet.add(recipient.recipient_phone);
      return true;
    });

  if (recipients.length === 0) {
    return {
      status: 'completed',
      skipped: true,
      reason: 'no_recipients_after_filters',
    };
  }

  const messages = Array.isArray(payload.messages)
    ? payload.messages
        .map((item) => asString(item))
        .filter((item): item is string => Boolean(item))
    : [];

  const fallbackMessage =
    asString(payload.message_template) ||
    asString(payload.message) ||
    'Ola {{name}}, temos uma oportunidade para acelerar seus resultados com o SolarZap.';

  if (messages.length === 0 && fallbackMessage) {
    messages.push(fallbackMessage);
  }

  if (messages.length === 0) {
    return {
      status: 'failed',
      reason: 'missing_campaign_message',
    };
  }

  const { data: campaign, error: campaignError } = await schema
    .from('broadcast_campaigns')
    .insert({
      name: asString(payload.campaign_name) || `IA campaign ${new Date().toISOString()}`,
      whatsapp_instance_id: connectedInstance.id,
      owner_user_id: asString(job.client_id) ? null : asString(payload.owner_user_id),
      target_filters: targetFilters,
      messages,
      status: 'draft',
      interval_seconds: clampBroadcastIntervalSeconds(payload.interval_seconds, 60),
      next_dispatch_at: nowIso(),
    })
    .select('*')
    .single();

  if (campaignError || !campaign?.id) {
    return {
      status: 'failed',
      reason: 'campaign_insert_failed',
    };
  }

  const { error: recipientsError } = await schema.from('broadcast_recipients').insert(
    recipients.map((recipient) => ({
      campaign_id: campaign.id,
      client_id: recipient.client_id,
      recipient_name: recipient.recipient_name,
      recipient_phone: recipient.recipient_phone,
      status: 'pending',
      payload: {
        source: 'ai_broadcast_assistant',
        scheduled_agent_job_id: String(job.id || ''),
      },
    })),
  );

  if (recipientsError) {
    return {
      status: 'failed',
      reason: 'campaign_recipients_insert_failed',
    };
  }

  await activateInternalCrmCampaign(schema, String(campaign.id), nowIso());

  const workerResult = await invokeInternalEdgeFunction('internal-crm-broadcast-worker', {
    campaign_id: campaign.id,
    batch_size: 1,
  });

  return {
    status: 'completed',
    campaign_id: String(campaign.id),
    recipients_count: recipients.length,
    worker_result: workerResult,
  };
}

async function executeStandardAgentJob(
  serviceClient: ReturnType<typeof createClient>,
  job: Record<string, unknown>,
  aiSettings: Record<string, unknown>,
) {
  const schema = crmSchema(serviceClient);
  const payload = isRecord(job.payload) ? job.payload : {};
  const clientId = asString(job.client_id);
  const jobType = asString(job.job_type) || 'unknown';

  if (jobType === 'qualification' && (!asBoolean(aiSettings.is_enabled, false) || !asBoolean(aiSettings.qualification_enabled, false))) {
    return { status: 'completed', skipped: true, reason: 'qualification_disabled' };
  }

  if (jobType === 'follow_up' && (!asBoolean(aiSettings.is_enabled, false) || !asBoolean(aiSettings.follow_up_enabled, false))) {
    return { status: 'completed', skipped: true, reason: 'follow_up_disabled' };
  }

  if (jobType === 'onboarding' && (!asBoolean(aiSettings.is_enabled, false) || !asBoolean(aiSettings.onboarding_assistant_enabled, false))) {
    return { status: 'completed', skipped: true, reason: 'onboarding_disabled' };
  }

  if (clientId && jobType === 'qualification') {
    await schema
      .from('clients')
      .update({
        current_stage_code: resolveBlueprintStageCode(payload.target_stage_code, 'mql'),
        updated_at: nowIso(),
      })
      .eq('id', clientId);
  }

  if (clientId && jobType === 'onboarding') {
    await schema
      .from('clients')
      .update({
        lifecycle_status: 'customer_onboarding',
        updated_at: nowIso(),
      })
      .eq('id', clientId);
  }

  if (clientId) {
    const taskTitle =
      asString(payload.task_title) ||
      (jobType === 'qualification'
        ? 'Revisar cliente qualificado automaticamente'
        : jobType === 'follow_up'
          ? 'Executar follow-up sugerido por IA'
          : 'Acompanhar onboarding sugerido por IA');

    const taskNotes =
      asString(payload.task_notes) ||
      `Job ${jobType} processado em ${nowIso()} com automação interna do CRM.`;

    await schema.from('tasks').insert({
      client_id: clientId,
      deal_id: asString(job.deal_id),
      owner_user_id: null,
      title: taskTitle,
      notes: taskNotes,
      due_at: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
      status: 'open',
      task_kind: jobType === 'onboarding' ? 'onboarding' : 'follow_up',
    });
  }

  return {
    status: 'completed',
    job_type: jobType,
    client_id: clientId,
  };
}

async function processAgentJobsWithOptions(
  serviceClient: ReturnType<typeof createClient>,
  options: { limit?: number },
) {
  const schema = crmSchema(serviceClient);
  const limit = clamp(asNumber(options.limit, 20), 1, 50);
  const aiSettings = await listAiSettings(serviceClient);

  const { data: jobs, error } = await schema
    .from('scheduled_agent_jobs')
    .select('*')
    .eq('status', 'pending')
    .lte('scheduled_at', nowIso())
    .order('scheduled_at', { ascending: true })
    .limit(limit);

  if (error) throw { status: 500, code: 'agent_jobs_query_failed', error };

  const processedIds: string[] = [];
  const failedJobs: Array<{ job_id: string; reason: string }> = [];

  for (const job of jobs || []) {
    const jobId = String(job.id || '');
    const inputPayload = isRecord(job.payload) ? job.payload : {};

    try {
      await schema
        .from('scheduled_agent_jobs')
        .update({ status: 'processing', updated_at: nowIso() })
        .eq('id', job.id);

      const outcome = asString(job.job_type) === 'broadcast_assistant'
        ? await executeBroadcastAssistantJob(serviceClient, job, aiSettings)
        : await executeStandardAgentJob(serviceClient, job, aiSettings);

      const finalStatus = asString(outcome.status) === 'failed' ? 'failed' : 'completed';
      const failureReason = asString(outcome.reason) || asString(outcome.error) || null;

      await schema
        .from('scheduled_agent_jobs')
        .update({
          status: finalStatus,
          processed_at: nowIso(),
          attempts: asNumber(job.attempts, 0) + 1,
          last_error: finalStatus === 'failed' ? failureReason : null,
          payload: {
            ...inputPayload,
            last_result: outcome,
            last_processed_at: nowIso(),
          },
          updated_at: nowIso(),
        })
        .eq('id', job.id);

      await schema.from('ai_action_logs').insert({
        job_id: job.id,
        client_id: job.client_id,
        action_type: job.job_type,
        status: finalStatus === 'completed' ? 'completed' : 'failed',
        input_payload: inputPayload,
        output_payload: outcome,
      });

      if (finalStatus === 'completed') {
        processedIds.push(jobId);
      } else {
        failedJobs.push({ job_id: jobId, reason: failureReason || 'agent_job_failed' });
      }
    } catch (error) {
      const reason = asString((error as { message?: unknown }).message) || 'agent_job_failed';

      await schema
        .from('scheduled_agent_jobs')
        .update({
          status: 'failed',
          processed_at: nowIso(),
          attempts: asNumber(job.attempts, 0) + 1,
          last_error: reason,
          updated_at: nowIso(),
        })
        .eq('id', job.id);

      await schema.from('ai_action_logs').insert({
        job_id: job.id,
        client_id: job.client_id,
        action_type: job.job_type,
        status: 'failed',
        input_payload: inputPayload,
        output_payload: { error: reason },
      });

      failedJobs.push({ job_id: jobId, reason });
    }
  }

  return {
    ok: true,
    processed_job_ids: processedIds,
    failed_jobs: failedJobs,
    processed_count: processedIds.length,
    failed_count: failedJobs.length,
  };
}

async function runAgentJobs(
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
) {
  const result = await processAgentJobsWithOptions(serviceClient, {
    limit: asNumber(payload.limit, 20),
  });

  await writeAuditLog(serviceClient, identity, 'run_agent_jobs', req, {
    target_type: 'agent_job_batch',
    target_id: identity.user_id,
    after: {
      processed_count: result.processed_count,
      failed_count: result.failed_count,
    },
  });

  return result;
}

async function dispatchUserAction(
  action: string,
  serviceClient: ReturnType<typeof createClient>,
  identity: AdminIdentity,
  payload: Record<string, unknown>,
  req: Request,
  userToken: string,
) {
  switch (action) {
    case 'crm_whoami':
      return {
        ok: true,
        user_id: identity.user_id,
        system_role: identity.system_role,
        crm_role: identity.crm_role,
        aal: extractAalFromToken(userToken),
      };
    case 'list_crm_members':
      return { ok: true, members: await listCrmMembers(serviceClient) };
    case 'list_products':
      return { ok: true, products: await listProducts(serviceClient) };
    case 'list_pipeline_stages':
      return { ok: true, stages: await listPipelineStages(serviceClient) };
    case 'list_dashboard_kpis':
      return { ok: true, kpis: await listDashboardKpis(serviceClient, payload) };
    case 'list_clients':
      return { ok: true, clients: await listClients(serviceClient, payload) };
    case 'get_client_detail':
      return await getClientDetail(serviceClient, payload);
    case 'upsert_client':
      return await upsertClient(serviceClient, identity, payload, req);
    case 'delete_client':
      return await deleteClient(serviceClient, identity, payload, req);
    case 'list_client_notes':
      return await listClientNotes(serviceClient, payload);
    case 'add_client_note':
      return await addClientNote(serviceClient, identity, payload);
    case 'delete_client_note':
      return await deleteClientNote(serviceClient, payload);
    case 'list_deals':
      return { ok: true, deals: await listDeals(serviceClient, payload) };
    case 'upsert_deal':
      return await upsertDeal(serviceClient, identity, payload, req);
    case 'move_deal_stage':
      return await moveDealStage(serviceClient, identity, payload, req);
    case 'record_call_outcome':
      return await recordCallOutcome(serviceClient, identity, payload, req);
    case 'delete_deal':
      return await deleteDeal(serviceClient, identity, payload, req);
    case 'save_deal_notes':
      return await saveDealNotes(serviceClient, identity, payload, req);
    case 'create_deal_checkout_link':
      return await createDealCheckoutLink(serviceClient, identity, payload, req);
    case 'list_tasks':
      return { ok: true, tasks: await listTasks(serviceClient, payload) };
    case 'upsert_task':
      return await upsertTask(serviceClient, identity, payload, req);
    case 'list_automation_rules':
      return { ok: true, rules: await listAutomationRules(serviceClient) };
    case 'upsert_automation_rule':
      return await upsertAutomationRule(serviceClient, identity, payload, req);
    case 'list_automation_runs':
      return { ok: true, runs: await listAutomationRuns(serviceClient, payload) };
    case 'test_automation_rule':
      return await testAutomationRule(serviceClient, identity, payload, req);
    case 'preview_automation_rule':
      return await previewAutomationRule(serviceClient, identity, payload, req);
    case 'get_automation_settings':
      return { ok: true, settings: await getAutomationSettings(serviceClient) };
    case 'upsert_automation_settings':
      return await upsertAutomationSettings(serviceClient, identity, payload, req);
    case 'check_automation_health':
      return await checkAutomationHealth(serviceClient);
    case 'update_deal_commercial_state':
      return await updateDealCommercialState(serviceClient, identity, payload, req);
    case 'intake_landing_lead':
      return await intakeLandingLead(serviceClient, identity, payload, req);
    case 'list_instances':
      return { ok: true, instances: await listInstances(serviceClient) };
    case 'upsert_instance':
      return await upsertInstance(serviceClient, identity, payload, req);
    case 'connect_instance':
      return await connectInstance(serviceClient, identity, payload, req);
    case 'get_instance_status':
      return await getInstanceStatus(serviceClient, payload);
    case 'disconnect_instance':
      return await disconnectInstance(serviceClient, identity, payload, req);
    case 'delete_instance':
      return await deleteInstance(serviceClient, identity, payload, req);
    case 'list_conversations':
      return { ok: true, conversations: await listConversations(serviceClient, payload) };
    case 'get_conversation_detail':
      return await getConversationDetail(serviceClient, payload);
    case 'append_message':
      return await appendMessage(serviceClient, identity, payload, req);
    case 'retry_message_media':
      return await retryMessageMedia(serviceClient, identity, payload, req);
    case 'mark_conversation_read':
      return await markConversationRead(serviceClient, identity, payload, req);
    case 'update_conversation_status':
      return await updateConversationStatus(serviceClient, identity, payload, req);
    case 'list_campaigns':
      return { ok: true, campaigns: await listCampaigns(serviceClient) };
    case 'upsert_campaign':
      return await upsertCampaign(serviceClient, identity, payload, req);
    case 'update_campaign_status':
      return await updateCampaignStatus(serviceClient, identity, payload, req);
    case 'run_campaign_batch':
      return await runCampaignBatch(serviceClient, identity, payload, req);
    case 'delete_campaign':
      return await deleteCampaign(serviceClient, identity, payload, req);
    case 'list_campaign_recipients':
      return await listCampaignRecipients(serviceClient, payload);
    case 'list_ai_settings':
      return { ok: true, settings: await listAiSettings(serviceClient) };
    case 'upsert_ai_settings':
      return await upsertAiSettings(serviceClient, identity, payload, req);
    case 'enqueue_agent_job':
      return await enqueueAgentJob(serviceClient, identity, payload, req);
    case 'run_agent_jobs':
      return await runAgentJobs(serviceClient, identity, payload, req);
    case 'list_ai_action_logs':
      return { ok: true, logs: await listAiActionLogs(serviceClient, payload) };
    case 'list_appointments':
      return { ok: true, appointments: await listAppointments(serviceClient, payload) };
    case 'upsert_appointment':
      return await upsertAppointment(serviceClient, identity, payload, req);
    case 'delete_appointment':
      return await deleteAppointment(serviceClient, identity, payload, req);
    case 'get_google_calendar_status':
      return await getGoogleCalendarStatus(serviceClient, identity);
    case 'get_google_calendar_oauth_url':
      return await getGoogleCalendarOAuthUrl(serviceClient, identity, payload);
    case 'disconnect_google_calendar':
      return await disconnectGoogleCalendar(serviceClient, identity, req);
    case 'sync_appointment_google_calendar':
      return await syncAppointmentGoogleCalendar(serviceClient, identity, payload, req);
    case 'import_google_calendar_events':
      return await importGoogleCalendarEvents(serviceClient, identity, payload, req);
    case 'list_finance_summary':
      return { ok: true, summary: await listFinanceSummary(serviceClient) };
    case 'list_orders':
      return { ok: true, summary: await listFinanceSummary(serviceClient) };
    case 'list_customer_snapshot':
      return { ok: true, snapshots: await listCustomerSnapshot(serviceClient, payload) };
    case 'refresh_customer_snapshot':
      return await refreshCustomerSnapshot(serviceClient, identity, payload, req);
    case 'get_linked_public_org_summary':
      return { ok: true, summary: await getLinkedPublicOrgSummary(serviceClient, payload) };
    case 'provision_customer':
      return await provisionCustomer(serviceClient, identity, payload, req, userToken);
    default:
      throw { status: 403, code: 'action_not_allowed' };
  }
}

Deno.serve(async (req) => {
  const cors = resolveRequestCors(req);
  const corsHeaders = cors.corsHeaders;

  if (req.method === 'OPTIONS') {
    if (cors.missingAllowedOriginConfig) {
      return json(500, { ok: false, code: 'missing_allowed_origin' }, corsHeaders);
    }
    if (!cors.originAllowed) {
      return json(403, { ok: false, code: 'forbidden_origin' }, corsHeaders);
    }
    return new Response('ok', { headers: corsHeaders });
  }

  if (cors.missingAllowedOriginConfig) {
    return json(500, { ok: false, code: 'missing_allowed_origin' }, corsHeaders);
  }

  if (!cors.originAllowed) {
    return json(403, { ok: false, code: 'forbidden_origin' }, corsHeaders);
  }

  const requestId = req.headers.get('x-request-id')?.trim() || crypto.randomUUID();
  let payload: Record<string, unknown> = {};
  try {
    const parsed = await req.json().catch(() => ({}));
    payload = isRecord(parsed) ? parsed : {};
  } catch {
    payload = {};
  }

  const action = asString(payload.action) || asString(new URL(req.url).searchParams.get('action')) || '';
  const responseHeaders = { ...corsHeaders, 'x-internal-crm-request-id': requestId };
  const serviceClient = getServiceClient();

  try {
    if (!action) {
      throw { status: 400, code: 'invalid_payload' };
    }

    if (INTERNAL_ONLY_ACTIONS.has(action)) {
      const { supabaseServiceRoleKey } = getSupabaseEnv();
      const invocationAuth = validateServiceInvocationAuth(req, {
        serviceRoleKey: supabaseServiceRoleKey,
        internalApiKey: String(Deno.env.get('EDGE_INTERNAL_API_KEY') || '').trim(),
      });

      if (!invocationAuth.ok) {
        return json(invocationAuth.status, { ok: false, code: invocationAuth.code }, responseHeaders);
      }

      if (action === 'webhook_inbound') {
        const result = await handleWebhookInbound(serviceClient, payload);
        return json(200, result, responseHeaders);
      }

      if (action === 'process_agent_jobs') {
        const result = await processAgentJobs(serviceClient);
        return json(200, result, responseHeaders);
      }

      if (action === 'process_automation_runs') {
        const result = await processAutomationRuns(serviceClient);
        return json(200, result, responseHeaders);
      }

      if (action === 'replay_failed_automation_runs') {
        const result = await replayFailedAutomationRuns(serviceClient, payload);
        return json(200, result, responseHeaders);
      }

      if (action === 'preview_automation_rule') {
        const result = await previewAutomationRule(
          serviceClient,
          buildServiceActorIdentity(null),
          payload,
          req,
        );
        return json(200, result, responseHeaders);
      }

      if (action === 'lp_public_intake') {
        const result = await handlePublicLpIntake(serviceClient, payload, req);
        return json(200, result, responseHeaders);
      }

      if (action === 'lp_public_list_slots') {
        const result = await listPublicLandingSlots(serviceClient, payload);
        return json(200, result, responseHeaders);
      }

      if (action === 'lp_public_book_slot') {
        const result = await handlePublicLpBookSlot(serviceClient, payload, req);
        return json(200, result, responseHeaders);
      }

      throw { status: 403, code: 'action_not_allowed' };
    }

    const userToken = asString(payload._admin_access_token);
    if (!userToken) {
      throw { status: 401, code: 'missing_auth' };
    }

    const user = await resolveAuthenticatedUser(userToken);
    const identity = await resolveAdminIdentity(serviceClient, user.id, action, extractAalFromToken(userToken));
    const result = await dispatchUserAction(action, serviceClient, identity, payload, req, userToken);
    return json(200, result, responseHeaders);
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === 'number' ? Number((error as { status: number }).status) : 500;
    const code = asString((error as { code?: unknown })?.code) || 'unknown_internal_crm_error';
    const message = asString((error as { message?: unknown })?.message) || (error instanceof Error ? error.message : null);
    return json(status, {
      ok: false,
      code,
      message,
      request_id: requestId,
    }, responseHeaders);
  }
});
