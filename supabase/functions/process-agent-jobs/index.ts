import { createClient } from 'npm:@supabase/supabase-js@2'
import { checkLimit, recordUsage } from '../_shared/billing.ts'
import { resolveRequestCors } from '../_shared/cors.ts'
import { validateServiceInvocationAuth } from '../_shared/invocationAuth.ts'
import {
  buildInvokeFailureEnvelope,
  normalizeAgentInvokeResult,
} from '../_shared/aiPipelineOutcome.ts'

const TERMINAL_STAGES = new Set(['perdido', 'contato_futuro', 'projeto_instalado', 'coletar_avaliacao'])

type FollowUpStepRule = {
  step: 1 | 2 | 3 | 4 | 5
  enabled: boolean
  delay_minutes: number
}

const FOLLOW_UP_STEP_KEYS: Array<FollowUpStepRule['step']> = [1, 2, 3, 4, 5]
const FOLLOW_UP_MIN_DELAY_MINUTES = 5
const FOLLOW_UP_MAX_DELAY_MINUTES = 365 * 24 * 60
const DEFAULT_FOLLOW_UP_SEQUENCE_CONFIG: { steps: FollowUpStepRule[] } = {
  steps: [
    { step: 1, enabled: true, delay_minutes: 180 },
    { step: 2, enabled: true, delay_minutes: 1440 },
    { step: 3, enabled: true, delay_minutes: 2880 },
    { step: 4, enabled: true, delay_minutes: 4320 },
    { step: 5, enabled: true, delay_minutes: 10080 },
  ],
}
type DayKey = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'
type FollowUpWindowConfig = {
  start: string
  end: string
  days: DayKey[]
  preferred_time: string | null
}
const DAY_KEYS: DayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const DEFAULT_FOLLOW_UP_WINDOW_CONFIG: FollowUpWindowConfig = {
  start: '09:00',
  end: '18:00',
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  preferred_time: null,
}

const normalizeDayKey = (raw: unknown): DayKey | null => {
  const value = String(raw ?? '').trim().toLowerCase()
  if (DAY_KEYS.includes(value as DayKey)) return value as DayKey
  return null
}

const normalizeHHMM = (raw: unknown, fallback: string): string => {
  const text = String(raw ?? '').trim()
  const match = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return fallback
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return fallback
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

const parseHHMMToMinutes = (value: string): number => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || '').trim())
  if (!match) return -1
  const hour = Number(match[1])
  const minute = Number(match[2])
  return (hour * 60) + minute
}

const normalizeFollowUpWindowConfig = (raw: unknown): FollowUpWindowConfig => {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {}
  const incomingDays = Array.isArray(source.days) ? source.days : []
  const normalizedDays = Array.from(
    new Set(
      incomingDays
        .map((day: unknown) => normalizeDayKey(day))
        .filter((day): day is DayKey => !!day),
    ),
  )
  const preferredRaw = String(source.preferred_time ?? '').trim()
  const preferred = preferredRaw ? normalizeHHMM(preferredRaw, '') : ''
  return {
    start: normalizeHHMM(source.start, DEFAULT_FOLLOW_UP_WINDOW_CONFIG.start),
    end: normalizeHHMM(source.end, DEFAULT_FOLLOW_UP_WINDOW_CONFIG.end),
    days: normalizedDays.length > 0 ? normalizedDays : [...DEFAULT_FOLLOW_UP_WINDOW_CONFIG.days],
    preferred_time: preferred || null,
  }
}

const getZonedDateParts = (
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: DayKey } => {
  const datePartFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const weekdayFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  })

  const parts = datePartFormatter.formatToParts(date)
  const year = Number(parts.find((p) => p.type === 'year')?.value || '0')
  const month = Number(parts.find((p) => p.type === 'month')?.value || '0')
  const day = Number(parts.find((p) => p.type === 'day')?.value || '0')
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || '0')
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || '0')
  const second = Number(parts.find((p) => p.type === 'second')?.value || '0')
  const weekdayRaw = String(weekdayFormatter.format(date) || '').toLowerCase().slice(0, 3)
  const weekday = (DAY_KEYS.includes(weekdayRaw as DayKey) ? weekdayRaw : 'mon') as DayKey
  return { year, month, day, hour, minute, second, weekday }
}

const getTimeZoneOffsetMs = (date: Date, timeZone: string): number => {
  const parts = getZonedDateParts(date, timeZone)
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return localAsUtc - date.getTime()
}

const zonedDateTimeToUtc = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date => {
  const utcGuess = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  const offset = getTimeZoneOffsetMs(utcGuess, timeZone)
  return new Date(utcGuess.getTime() - offset)
}

const resolveFollowUpScheduledAt = (params: {
  baseDate: Date
  timeZone: string
  windowConfig: FollowUpWindowConfig
}): Date => {
  const { baseDate, timeZone, windowConfig } = params
  const base = new Date(baseDate.getTime())
  if (isNaN(base.getTime())) return new Date(Date.now() + (3 * 60 * 60 * 1000))

  const startMinutes = parseHHMMToMinutes(windowConfig.start)
  const endMinutes = parseHHMMToMinutes(windowConfig.end)
  if (startMinutes < 0 || endMinutes <= startMinutes) return base

  const preferredRaw = windowConfig.preferred_time ? parseHHMMToMinutes(windowConfig.preferred_time) : -1
  const preferredMinutes = preferredRaw >= startMinutes && preferredRaw < endMinutes ? preferredRaw : -1
  const allowedDays = windowConfig.days.length > 0 ? windowConfig.days : DEFAULT_FOLLOW_UP_WINDOW_CONFIG.days

  const baseParts = getZonedDateParts(base, timeZone)
  const baseLocalNoon = zonedDateTimeToUtc(baseParts.year, baseParts.month, baseParts.day, 12, 0, 0, timeZone)
  const baseMinutesOfDay = (baseParts.hour * 60) + baseParts.minute + (baseParts.second > 0 ? 1 : 0)

  for (let dayOffset = 0; dayOffset <= 30; dayOffset++) {
    const dayProbe = new Date(baseLocalNoon.getTime() + (dayOffset * 24 * 60 * 60 * 1000))
    const dayParts = getZonedDateParts(dayProbe, timeZone)
    if (!allowedDays.includes(dayParts.weekday)) continue

    let candidateMinutes = preferredMinutes >= 0 ? preferredMinutes : startMinutes

    if (dayOffset === 0) {
      if (preferredMinutes >= 0 && preferredMinutes < baseMinutesOfDay) continue
      if (preferredMinutes < 0) candidateMinutes = Math.max(startMinutes, baseMinutesOfDay)
    }

    if (candidateMinutes >= endMinutes) continue

    const candidateUtc = zonedDateTimeToUtc(
      dayParts.year,
      dayParts.month,
      dayParts.day,
      Math.floor(candidateMinutes / 60),
      candidateMinutes % 60,
      0,
      timeZone,
    )
    if (candidateUtc.getTime() < base.getTime()) continue
    return candidateUtc
  }

  return base
}

const isNowWithinFollowUpWindow = (
  now: Date,
  timeZone: string,
  windowConfig: FollowUpWindowConfig,
): boolean => {
  const startMinutes = parseHHMMToMinutes(windowConfig.start)
  const endMinutes = parseHHMMToMinutes(windowConfig.end)
  if (startMinutes < 0 || endMinutes <= startMinutes) return true
  const parts = getZonedDateParts(now, timeZone)
  const minutes = (parts.hour * 60) + parts.minute
  const allowedDays = windowConfig.days.length > 0 ? windowConfig.days : DEFAULT_FOLLOW_UP_WINDOW_CONFIG.days
  if (!allowedDays.includes(parts.weekday)) return false
  return minutes >= startMinutes && minutes < endMinutes
}

type ScheduledAgentJob = {
  job_id: string
  org_id: string
  lead_id: number
  agent_type: 'post_call' | 'follow_up' | 'media_retry' | 'commercial_flow'
  guard_stage: string | null
  payload: Record<string, any>
  created_at: string
  scheduled_at: string
}

type LeadRow = {
  id: number
  org_id: string
  status_pipeline: string | null
  ai_enabled: boolean | null
  follow_up_enabled: boolean | null
  follow_up_step: number | null
  instance_name: string | null
  user_id: string | null
  lead_stage_data?: { commercial_flow?: unknown }
}

const buildResponse = (status: number, body: Record<string, unknown>, corsHeaders: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
const buildInternalInvokeHeaders = (): Record<string, string> => {
  const internalApiKey = String(Deno.env.get('EDGE_INTERNAL_API_KEY') || '').trim()
  if (!internalApiKey) return {}
  return { 'x-internal-api-key': internalApiKey }
}

const isLeadRespondedAfter = async (supabase: any, leadId: number, sinceIso: string) => {
  // ponytail: catch ALL inbound message types — text, audio, image, video, document, sticker, etc.
  // Previously only checked 'mensagem_cliente', missing audio replies (common disinterest signal).
  const { count, error } = await supabase
    .from('interacoes')
    .select('id', { count: 'exact', head: true })
    .eq('lead_id', leadId)
    .eq('wa_from_me', false)
    .in('tipo', [
      'mensagem_cliente',
      'audio_cliente',
      'video_cliente',
      'imagem_cliente',
      'documento_cliente',
      'sticker_cliente',
      'localizacao_cliente',
      'contato_cliente',
    ])
    .gt('created_at', sinceIso)

  if (error) {
    throw error
  }

  return Number(count || 0) > 0
}

const hasRecentOutbound = async (supabase: any, leadId: number) => {
  const nowMinus60s = new Date(Date.now() - 60_000).toISOString()
  const { count, error } = await supabase
    .from('interacoes')
    .select('id', { count: 'exact', head: true })
    .eq('lead_id', leadId)
    .eq('wa_from_me', true)
    .in('tipo', ['mensagem_vendedor', 'audio_vendedor', 'video_vendedor', 'anexo_vendedor'])
    .gte('created_at', nowMinus60s)

  if (error) {
    throw error
  }

  return Number(count || 0) > 0
}

const resolveConnectedInstance = async (
  supabase: any,
  orgId: string,
  preferredInstanceName: string | null | undefined,
): Promise<string | null> => {
  const preferred = String(preferredInstanceName || '').trim()
  if (preferred) {
    const { data, error } = await supabase
      .from('whatsapp_instances')
      .select('instance_name, status')
      .eq('org_id', orgId)
      .eq('instance_name', preferred)
      .maybeSingle()

    if (!error && data?.instance_name && String(data.status || '').toLowerCase() === 'connected') {
      return String(data.instance_name)
    }
  }

  const { data: fallback, error: fallbackError } = await supabase
    .from('whatsapp_instances')
    .select('instance_name')
    .eq('org_id', orgId)
    .eq('status', 'connected')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (fallbackError) {
    throw fallbackError
  }

  return fallback?.instance_name ? String(fallback.instance_name) : null
}

const isOrgAgentActive = async (supabase: any, orgId: string, stageKey: string) => {
  const { data, error } = await supabase
    .from('ai_stage_config')
    .select('is_active')
    .eq('org_id', orgId)
    .eq('pipeline_stage', stageKey)
    .maybeSingle()

  if (error) {
    throw error
  }

  return data?.is_active === true
}

const normalizeFollowUpSequenceConfig = (raw: unknown): { steps: FollowUpStepRule[] } => {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {}
  const incomingSteps = Array.isArray(source.steps) ? source.steps : []
  const fallbackMap = new Map(
    DEFAULT_FOLLOW_UP_SEQUENCE_CONFIG.steps.map((step) => [step.step, step] as const),
  )

  const steps: FollowUpStepRule[] = FOLLOW_UP_STEP_KEYS.map((stepKey) => {
    const fallback = fallbackMap.get(stepKey)!
    const incoming = incomingSteps.find((entry: any) => Number(entry?.step) === stepKey) || {}
    const enabled = typeof incoming?.enabled === 'boolean' ? Boolean(incoming.enabled) : fallback.enabled
    const delayRaw = Number(incoming?.delay_minutes)
    const delayMinutes = Number.isFinite(delayRaw)
      ? Math.max(
          FOLLOW_UP_MIN_DELAY_MINUTES,
          Math.min(FOLLOW_UP_MAX_DELAY_MINUTES, Math.round(delayRaw)),
        )
      : fallback.delay_minutes

    return {
      step: stepKey,
      enabled,
      delay_minutes: delayMinutes,
    }
  })

  return { steps }
}

const loadFollowUpRuntimeSettings = async (
  supabase: any,
  orgId: string,
): Promise<{ sequenceConfig: { steps: FollowUpStepRule[] }; windowConfig: FollowUpWindowConfig; timeZone: string }> => {
  const { data, error } = await supabase
    .from('ai_settings')
    .select('follow_up_sequence_config, follow_up_window_config, timezone')
    .eq('org_id', orgId)
    .maybeSingle()

  if (error) {
    console.warn('process-agent-jobs: failed to load follow_up runtime settings, using defaults:', error.message)
    return {
      sequenceConfig: DEFAULT_FOLLOW_UP_SEQUENCE_CONFIG,
      windowConfig: DEFAULT_FOLLOW_UP_WINDOW_CONFIG,
      timeZone: 'America/Sao_Paulo',
    }
  }

  return {
    sequenceConfig: normalizeFollowUpSequenceConfig((data as any)?.follow_up_sequence_config),
    windowConfig: normalizeFollowUpWindowConfig((data as any)?.follow_up_window_config),
    timeZone: String((data as any)?.timezone || 'America/Sao_Paulo').trim() || 'America/Sao_Paulo',
  }
}

const getNextEnabledFollowUpStep = (
  config: { steps: FollowUpStepRule[] },
  currentStep: number,
): FollowUpStepRule | null => {
  const ordered = config.steps
    .filter((step) => step.enabled && step.step > currentStep)
    .sort((a, b) => a.step - b.step)
  return ordered[0] || null
}

const markJobCancelled = async (
  supabase: any,
  jobId: string,
  reason: string,
  leadPatch?: Record<string, unknown> | null,
  leadId?: number,
) => {
  const { error: jobError } = await supabase
    .from('scheduled_agent_jobs')
    .update({
      status: 'cancelled',
      cancelled_reason: reason,
      executed_at: new Date().toISOString(),
    })
    .eq('id', jobId)

  if (jobError) throw jobError

  if (leadPatch && leadId) {
    const { error: leadError } = await supabase
      .from('leads')
      .update(leadPatch)
      .eq('id', leadId)

    if (leadError) throw leadError
  }
}

const markJobCompleted = async (supabase: any, jobId: string, reason?: string | null) => {
  const { error } = await supabase
    .from('scheduled_agent_jobs')
    .update({
      status: 'completed',
      executed_at: new Date().toISOString(),
      cancelled_reason: reason || null,
    })
    .eq('id', jobId)

  if (error) throw error
}

const markJobDeferred = async (supabase: any, jobId: string, reason: string, delaySeconds: number) => {
  const safeDelaySeconds = Math.max(5, Math.round(delaySeconds || 60))
  const { error } = await supabase
    .from('scheduled_agent_jobs')
    .update({
      status: 'pending',
      cancelled_reason: `deferred:${reason}`,
      scheduled_at: new Date(Date.now() + (safeDelaySeconds * 1000)).toISOString(),
    })
    .eq('id', jobId)

  if (error) throw error
}

const markJobBlocked = async (supabase: any, jobId: string, reason: string) => {
  const { error } = await supabase
    .from('scheduled_agent_jobs')
    .update({
      status: 'failed',
      cancelled_reason: `blocked:${reason}`,
      executed_at: new Date().toISOString(),
    })
    .eq('id', jobId)

  if (error) throw error
}

const loadJobRetryCount = async (supabase: any, jobId: string) => {
  const { data, error } = await supabase
    .from('scheduled_agent_jobs')
    .select('retry_count')
    .eq('id', jobId)
    .maybeSingle()

  if (error) throw error
  return Number((data as any)?.retry_count || 0)
}

const markJobFailed = async (
  supabase: any,
  jobId: string,
  retryCount: number,
  reason: string,
  delaySeconds = 180,
) => {
  const retries = Math.max(0, Number(retryCount || 0))
  const nextRetry = retries + 1
  const shouldRetry = nextRetry < 3

  const patch: Record<string, unknown> = shouldRetry
    ? {
        status: 'pending',
        retry_count: nextRetry,
        cancelled_reason: reason,
        scheduled_at: new Date(Date.now() + (Math.max(5, Math.round(delaySeconds || 180)) * 1000)).toISOString(),
      }
    : {
        status: 'failed',
        retry_count: nextRetry,
        cancelled_reason: reason,
        executed_at: new Date().toISOString(),
      }

  const { error } = await supabase
    .from('scheduled_agent_jobs')
    .update(patch)
    .eq('id', jobId)

  if (error) throw error

  return { shouldRetry, nextRetry }
}

const countJobsByFilter = async (
  supabase: any,
  status: 'pending' | 'processing' | 'failed',
  olderThanIso?: string,
) => {
  let query = supabase
    .from('scheduled_agent_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('status', status)

  if (olderThanIso) {
    query = query.lt('updated_at', olderThanIso)
  }

  const { count, error } = await query
  if (error) throw error
  return Number(count || 0)
}

const collectQueueHealth = async (supabase: any) => {
  const now = Date.now()
  const stalePendingCutoffIso = new Date(now - 15 * 60 * 1000).toISOString()
  const staleProcessingCutoffIso = new Date(now - 5 * 60 * 1000).toISOString()
  const failed24hCutoffIso = new Date(now - 24 * 60 * 60 * 1000).toISOString()

  const [pendingTotal, pendingStale, processingStale, failed24h] = await Promise.all([
    countJobsByFilter(supabase, 'pending'),
    countJobsByFilter(supabase, 'pending', stalePendingCutoffIso),
    countJobsByFilter(supabase, 'processing', staleProcessingCutoffIso),
    (async () => {
      const { count, error } = await supabase
        .from('scheduled_agent_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'failed')
        .gt('updated_at', failed24hCutoffIso)
      if (error) throw error
      return Number(count || 0)
    })(),
  ])

  return {
    pending_total: pendingTotal,
    pending_stale_15m: pendingStale,
    processing_stale_5m: processingStale,
    failed_last_24h: failed24h,
  }
}

const recoverStuckJobs = async (supabase: any) => {
  const cutoffIso = new Date(Date.now() - 5 * 60 * 1000).toISOString()

  const { data: stuckRows, error } = await supabase
    .from('scheduled_agent_jobs')
    .select('id, retry_count')
    .eq('status', 'processing')
    .lt('updated_at', cutoffIso)
    .limit(500)

  if (error) throw error
  if (!stuckRows || stuckRows.length === 0) {
    return { resumed: 0, failed: 0 }
  }

  let resumed = 0
  let failed = 0

  for (const row of stuckRows) {
    const retries = Number((row as any).retry_count || 0)
    if (retries >= 3) {
      const { error: failErr } = await supabase
        .from('scheduled_agent_jobs')
        .update({
          status: 'failed',
          cancelled_reason: 'max_retries_exceeded',
          executed_at: new Date().toISOString(),
        })
        .eq('id', (row as any).id)
      if (failErr) throw failErr
      failed += 1
      continue
    }

    const { error: resumeErr } = await supabase
      .from('scheduled_agent_jobs')
      .update({
        status: 'pending',
        retry_count: retries + 1,
      })
      .eq('id', (row as any).id)
    if (resumeErr) throw resumeErr
    resumed += 1
  }

  return { resumed, failed }
}

const loadLead = async (supabase: any, leadId: number): Promise<LeadRow | null> => {
  const { data, error } = await supabase
    .from('leads')
    .select('id, org_id, status_pipeline, ai_enabled, follow_up_enabled, follow_up_step, instance_name, user_id, lead_stage_data')
    .eq('id', leadId)
    .maybeSingle()

  if (error) throw error
  if (!data) return null
  return data as LeadRow
}

const logPostCallExecution = async (
  supabase: any,
  orgId: string,
  leadId: number,
  jobId: string,
  commentTextLength: number,
  stageAtExecution: string | null,
) => {
  await supabase.from('ai_action_logs').insert({
    org_id: orgId,
    lead_id: leadId,
    action_type: 'post_call_agent_executed',
    details: JSON.stringify({
      runId: crypto.randomUUID(),
      job_id: jobId,
      comment_text_length: commentTextLength,
      lead_stage_at_execution: stageAtExecution,
      guard_checks_passed: true,
    }),
    success: true,
  })
}

const logFollowUpExecution = async (supabase: any, orgId: string, leadId: number, jobId: string, step: number) => {
  await supabase.from('ai_action_logs').insert({
    org_id: orgId,
    lead_id: leadId,
    action_type: 'follow_up_agent_executed',
    details: JSON.stringify({
      lead_id: leadId,
      job_id: jobId,
      step,
      source: 'process-agent-jobs',
    }),
    success: true,
  })
}

const logScheduledAgentOutcome = async (
  supabase: any,
  orgId: string,
  leadId: number,
  jobId: string,
  agentType: ScheduledAgentJob['agent_type'],
  result: Record<string, unknown>,
) => {
  await supabase.from('ai_action_logs').insert({
    org_id: orgId,
    lead_id: leadId,
    action_type: 'scheduled_agent_job_outcome',
    details: JSON.stringify({
      job_id: jobId,
      agent_type: agentType,
      ...result,
    }),
    success: result?.outcome === 'sent' || result?.outcome === 'terminal_skip',
  })
}

const logScheduledJobCancellation = async (
  supabase: any,
  orgId: string,
  leadId: number,
  jobId: string,
  agentType: ScheduledAgentJob['agent_type'],
  reason: string,
) => {
  await supabase.from('ai_action_logs').insert({
    org_id: orgId,
    lead_id: leadId,
    action_type: 'scheduled_agent_job_cancelled',
    details: JSON.stringify({
      job_id: jobId,
      agent_type: agentType,
      cancelled_reason: reason,
      source: 'process-agent-jobs',
    }),
    success: true,
  })
}

const scheduleFollowUpStep = async (
  supabase: any,
  orgId: string,
  leadId: number,
  currentStage: string | null,
  nextStep: number,
  delayMinutes: number,
  runtimeSettings: { windowConfig: FollowUpWindowConfig; timeZone: string },
) => {
  const delayMs = Math.max(FOLLOW_UP_MIN_DELAY_MINUTES, Math.round(delayMinutes)) * 60_000
  const baseDate = new Date(Date.now() + delayMs)
  const scheduledAt = resolveFollowUpScheduledAt({
    baseDate,
    timeZone: runtimeSettings.timeZone,
    windowConfig: runtimeSettings.windowConfig,
  }).toISOString()

  await supabase
    .from('scheduled_agent_jobs')
    .update({
      status: 'cancelled',
      cancelled_reason: 'new_outbound_superseded',
    })
    .eq('lead_id', leadId)
    .eq('agent_type', 'follow_up')
    .eq('status', 'pending')

  const payload = {
    fu_step: nextStep,
    last_outbound_at: new Date().toISOString(),
    original_stage: currentStage || null,
    follow_up_schedule_timezone: runtimeSettings.timeZone,
  }

  const { error } = await supabase.from('scheduled_agent_jobs').insert({
    org_id: orgId,
    lead_id: leadId,
    agent_type: 'follow_up',
    scheduled_at: scheduledAt,
    status: 'pending',
    guard_stage: currentStage || null,
    payload,
  })

  if (error) throw error
}

const processPostCallJob = async (supabase: any, job: ScheduledAgentJob, lead: LeadRow) => {
  const stageActive = await isOrgAgentActive(supabase, job.org_id, 'chamada_realizada')
  if (!stageActive) {
    await markJobCancelled(supabase, job.job_id, 'org_agent_disabled')
    return { result: 'cancelled', reason: 'org_agent_disabled' }
  }

  if (lead.ai_enabled === false) {
    await markJobCancelled(supabase, job.job_id, 'ai_paused')
    return { result: 'cancelled', reason: 'ai_paused' }
  }

  const expectedStage = (job.guard_stage || 'chamada_realizada').trim()
  if ((lead.status_pipeline || '') !== expectedStage) {
    await markJobCancelled(supabase, job.job_id, 'stage_changed')
    return { result: 'cancelled', reason: 'stage_changed' }
  }

  const commentText = String(job.payload?.comment_text || '').trim()
  if (!commentText) {
    await markJobCancelled(supabase, job.job_id, 'empty_comment')
    return { result: 'cancelled', reason: 'empty_comment' }
  }

  const responded = await isLeadRespondedAfter(supabase, lead.id, job.created_at)
  if (responded) {
    await markJobCancelled(supabase, job.job_id, 'lead_responded_before_execution')
    return { result: 'cancelled', reason: 'lead_responded_before_execution' }
  }

  const recentOutbound = await hasRecentOutbound(supabase, lead.id)
  if (recentOutbound) {
    await markJobCancelled(supabase, job.job_id, 'recent_outbound')
    return { result: 'cancelled', reason: 'recent_outbound' }
  }

  const resolvedInstance = await resolveConnectedInstance(
    supabase,
    job.org_id,
    job.payload?.instance_name || lead.instance_name,
  )
  if (!resolvedInstance) {
    await markJobDeferred(supabase, job.job_id, 'instance_unavailable', 600)
    return { result: 'deferred', reason: 'instance_unavailable' }
  }

  const limit = await checkLimit(supabase, job.org_id, 'max_automations_month', 1)
  if (!limit.allowed || limit.access_state === 'blocked' || limit.access_state === 'read_only') {
    await markJobCancelled(supabase, job.job_id, 'billing_limit_reached')
    return { result: 'cancelled', reason: 'billing_limit_reached' }
  }

  const { data: invokeData, error: invokeError } = await supabase.functions.invoke('ai-pipeline-agent', {
    headers: buildInternalInvokeHeaders(),
    body: {
      leadId: lead.id,
      instanceName: resolvedInstance,
      interactionId: null,
      triggerType: 'scheduled_post_call',
      scheduledJobId: job.job_id,
      extraContext: {
        comment_text: commentText,
      },
    },
  })

  const agentResult = invokeError
    ? buildInvokeFailureEnvelope({
        reasonCode: 'invoke_failed',
        errorMessage: invokeError.message,
        triggerType: 'scheduled_post_call',
        scheduledJobId: String(job.job_id),
      })
    : normalizeAgentInvokeResult(invokeData)
  await logScheduledAgentOutcome(supabase, job.org_id, lead.id, job.job_id, 'post_call', agentResult)

  if (agentResult.outcome === 'sent') {
    await markJobCompleted(supabase, job.job_id, `sent:${agentResult.reason_code}`)
    await logPostCallExecution(supabase, job.org_id, lead.id, job.job_id, commentText.length, lead.status_pipeline)

    await recordUsage(supabase, {
      orgId: job.org_id,
      userId: lead.user_id || null,
      leadId: lead.id,
      eventType: 'automation_execution',
      quantity: 1,
      source: 'process-agent-jobs.post_call',
      metadata: {
        job_id: job.job_id,
        agent_type: 'post_call',
        agent_outcome: agentResult.outcome,
        reason_code: agentResult.reason_code,
      },
    })

    return { result: 'completed' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'terminal_skip') {
    await markJobCompleted(supabase, job.job_id, `terminal_skip:${agentResult.reason_code}`)
    return { result: 'completed' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'transient_skip') {
    await markJobDeferred(
      supabase,
      job.job_id,
      agentResult.reason_code,
      agentResult.next_retry_seconds || 60,
    )
    return { result: 'deferred' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'retryable_error') {
    const currentRetryCount = await loadJobRetryCount(supabase, job.job_id)
    const retry = await markJobFailed(
      supabase,
      job.job_id,
      currentRetryCount,
      `retryable:${agentResult.reason_code}`,
      agentResult.next_retry_seconds || 180,
    )
    return { result: retry.shouldRetry ? 'deferred' as const : 'failed' as const, reason: agentResult.reason_code }
  }

  await markJobBlocked(supabase, job.job_id, agentResult.reason_code)
  return { result: 'failed' as const, reason: agentResult.reason_code }
}

const processMediaRetryJob = async (supabase: any, job: ScheduledAgentJob, lead: LeadRow) => {
  const instanceName = String(job.payload?.instance_name || '')
  const interactionId = Number(job.payload?.interaction_id)
  const { data: latest, error } = await supabase.from('interacoes')
    .select('id')
    .eq('org_id', job.org_id)
    .eq('lead_id', lead.id)
    .eq('instance_name', instanceName)
    .eq('tipo', 'mensagem_cliente')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  if (lead.ai_enabled === false || !latest || Number(latest.id) !== interactionId) {
    const reason = lead.ai_enabled === false ? 'ai_paused' : 'media_anchor_superseded'
    await markJobCancelled(supabase, job.job_id, reason)
    return { result: 'cancelled', reason }
  }

  const limit = await checkLimit(supabase, job.org_id, 'included_ai_requests_month', 1)
  if (!limit.allowed || limit.access_state === 'blocked' || limit.access_state === 'read_only') {
    await markJobCancelled(supabase, job.job_id, 'billing_limit_reached')
    return { result: 'cancelled', reason: 'billing_limit_reached' }
  }

  const { data, error: invokeError } = await supabase.functions.invoke('ai-pipeline-agent', {
    headers: buildInternalInvokeHeaders(),
    body: { leadId: lead.id, instanceName, interactionId, triggerType: 'incoming_message' },
  })
  if (invokeError) throw invokeError
  const result = normalizeAgentInvokeResult(data)
  await logScheduledAgentOutcome(supabase, job.org_id, lead.id, job.job_id, 'media_retry', result)
  if (result.outcome === 'sent' || result.reason_code === 'commercial_applied') {
    await markJobCompleted(supabase, job.job_id, result.reason_code)
    try {
      await recordUsage(supabase, {
        orgId: job.org_id, userId: lead.user_id, leadId: lead.id, eventType: 'ai_request', quantity: 1,
        source: 'process-agent-jobs.media_retry', metadata: { interaction_id: interactionId, instance_name: instanceName },
      })
    } catch (usageError) {
      console.warn('Failed to record media retry usage', usageError)
    }
    return { result: 'completed', reason: result.reason_code }
  }
  if (result.should_retry) {
    const retry = await markJobFailed(supabase, job.job_id, await loadJobRetryCount(supabase, job.job_id), result.reason_code, Math.max(30, result.next_retry_seconds ?? 30))
    return { result: retry ? 'deferred' : 'failed', reason: result.reason_code }
  }
  await markJobCompleted(supabase, job.job_id, result.reason_code)
  return { result: 'completed', reason: result.reason_code }
}

const processCommercialJob = async (supabase: any, job: ScheduledAgentJob, lead: LeadRow) => {
  const { data, error } = await supabase.functions.invoke('ai-pipeline-agent', {
    headers: buildInternalInvokeHeaders(),
    body: { leadId: lead.id, instanceName: job.payload.instance_name, triggerType: 'commercial_flow', scheduledJobId: job.job_id },
  })
  if (error) throw error
  const result = normalizeAgentInvokeResult(data)
  await logScheduledAgentOutcome(supabase, job.org_id, lead.id, job.job_id, 'commercial_flow', result)
  if (result.should_retry && result.next_retry_seconds) {
    await markJobDeferred(supabase, job.job_id, result.reason_code, result.next_retry_seconds)
    return { result: 'deferred', reason: result.reason_code }
  }
  if (result.reason_code === 'commercial_delivery_unconfirmed' || result.outcome === 'blocked') {
    await markJobBlocked(supabase, job.job_id, result.reason_code)
    return { result: 'failed', reason: result.reason_code }
  }
  await markJobCompleted(supabase, job.job_id, result.reason_code)
  return { result: 'completed', reason: result.reason_code }
}

const processFollowUpJob = async (supabase: any, job: ScheduledAgentJob, lead: LeadRow) => {
  const stageActive = await isOrgAgentActive(supabase, job.org_id, 'follow_up')
  if (!stageActive) {
    await markJobCancelled(
      supabase,
      job.job_id,
      'org_agent_disabled',
      { follow_up_step: 0 },
      lead.id,
    )
    return { result: 'cancelled', reason: 'org_agent_disabled' }
  }

  // ponytail: also honor ai_enabled — disinterest gate (1C) sets ai_enabled=false
  // to fully disable the agent; follow_up alone wasn't enough in the gate.
  if (lead.ai_enabled === false) {
    await markJobCancelled(
      supabase,
      job.job_id,
      'ai_disabled',
      { follow_up_step: 0 },
      lead.id,
    )
    return { result: 'cancelled', reason: 'ai_disabled' }
  }

  if (lead.follow_up_enabled === false) {
    await markJobCancelled(
      supabase,
      job.job_id,
      'lead_fu_disabled',
      { follow_up_step: 0 },
      lead.id,
    )
    return { result: 'cancelled', reason: 'lead_fu_disabled' }
  }

  if (TERMINAL_STAGES.has(String(lead.status_pipeline || '').toLowerCase())) {
    await markJobCancelled(
      supabase,
      job.job_id,
      'terminal_stage',
      { follow_up_step: 0 },
      lead.id,
    )
    return { result: 'cancelled', reason: 'terminal_stage' }
  }

  const fuStep = Number(job.payload?.fu_step || 0)
  if (!Number.isInteger(fuStep) || fuStep < 1 || fuStep > 5) {
    await markJobCancelled(supabase, job.job_id, 'invalid_follow_up_step')
    return { result: 'cancelled', reason: 'invalid_follow_up_step' }
  }
  const followUpRuntime = await loadFollowUpRuntimeSettings(supabase, job.org_id)

  const responded = await isLeadRespondedAfter(supabase, lead.id, job.created_at)
  if (responded) {
    await markJobCancelled(
      supabase,
      job.job_id,
      'lead_responded_before_execution',
      { follow_up_step: 0 },
      lead.id,
    )
    return { result: 'cancelled', reason: 'lead_responded_before_execution' }
  }

  const recentOutbound = await hasRecentOutbound(supabase, lead.id)
  if (recentOutbound) {
    await markJobCancelled(supabase, job.job_id, 'recent_outbound')
    return { result: 'cancelled', reason: 'recent_outbound' }
  }

  const resolvedInstance = await resolveConnectedInstance(
    supabase,
    job.org_id,
    job.payload?.instance_name || lead.instance_name,
  )
  if (!resolvedInstance) {
    await markJobDeferred(supabase, job.job_id, 'instance_unavailable', 600)
    return { result: 'deferred', reason: 'instance_unavailable' }
  }

  if (!isNowWithinFollowUpWindow(new Date(), followUpRuntime.timeZone, followUpRuntime.windowConfig)) {
    const nextAllowedAt = resolveFollowUpScheduledAt({
      baseDate: new Date(Date.now() + 60_000),
      timeZone: followUpRuntime.timeZone,
      windowConfig: followUpRuntime.windowConfig,
    })
    const deferSeconds = Math.max(60, Math.round((nextAllowedAt.getTime() - Date.now()) / 1000))
    await markJobDeferred(supabase, job.job_id, 'outside_follow_up_window', deferSeconds)
    return { result: 'deferred', reason: 'outside_follow_up_window' }
  }

  const limit = await checkLimit(supabase, job.org_id, 'max_automations_month', 1)
  if (!limit.allowed || limit.access_state === 'blocked' || limit.access_state === 'read_only') {
    await markJobCancelled(supabase, job.job_id, 'billing_limit_reached')
    return { result: 'cancelled', reason: 'billing_limit_reached' }
  }

  const { data: invokeData, error: invokeError } = await supabase.functions.invoke('ai-pipeline-agent', {
    headers: buildInternalInvokeHeaders(),
    body: {
      leadId: lead.id,
      instanceName: resolvedInstance,
      interactionId: null,
      triggerType: 'follow_up',
      scheduledJobId: job.job_id,
      extraContext: {
        fu_step: fuStep,
        last_outbound_at: job.payload?.last_outbound_at || null,
      },
    },
  })

  const agentResult = invokeError
    ? buildInvokeFailureEnvelope({
        reasonCode: 'invoke_failed',
        errorMessage: invokeError.message,
        triggerType: 'follow_up',
        scheduledJobId: String(job.job_id),
        effectiveAgentType: 'follow_up',
      })
    : normalizeAgentInvokeResult(invokeData)
  await logScheduledAgentOutcome(supabase, job.org_id, lead.id, job.job_id, 'follow_up', {
    ...agentResult,
    follow_up_step: fuStep,
    follow_up_timezone: followUpRuntime.timeZone,
  })

  if (agentResult.outcome === 'sent') {
    const nextEnabledStep = getNextEnabledFollowUpStep(followUpRuntime.sequenceConfig, fuStep)

    const leadPatch: Record<string, unknown> = {
      follow_up_step: fuStep,
    }
    if (fuStep >= 5) {
      leadPatch.follow_up_exhausted_seen = false
    }

    const { error: leadPatchError } = await supabase
      .from('leads')
      .update(leadPatch)
      .eq('id', lead.id)
    if (leadPatchError) throw leadPatchError

    if (nextEnabledStep) {
      await scheduleFollowUpStep(
        supabase,
        job.org_id,
        lead.id,
        lead.status_pipeline,
        nextEnabledStep.step,
        nextEnabledStep.delay_minutes,
        {
          timeZone: followUpRuntime.timeZone,
          windowConfig: followUpRuntime.windowConfig,
        },
      )
    }

    await markJobCompleted(supabase, job.job_id, `sent:${agentResult.reason_code}`)
    await logFollowUpExecution(supabase, job.org_id, lead.id, job.job_id, fuStep)

    await recordUsage(supabase, {
      orgId: job.org_id,
      userId: lead.user_id || null,
      leadId: lead.id,
      eventType: 'automation_execution',
      quantity: 1,
      source: 'process-agent-jobs.follow_up',
      metadata: {
        job_id: job.job_id,
        agent_type: 'follow_up',
        step: fuStep,
        agent_outcome: agentResult.outcome,
        reason_code: agentResult.reason_code,
      },
    })

    return { result: 'completed' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'terminal_skip') {
    const { error: leadPatchError } = await supabase
      .from('leads')
      .update({ follow_up_step: 0 })
      .eq('id', lead.id)
    if (leadPatchError) throw leadPatchError

    await markJobCompleted(supabase, job.job_id, `terminal_skip:${agentResult.reason_code}`)
    return { result: 'completed' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'transient_skip') {
    await markJobDeferred(
      supabase,
      job.job_id,
      agentResult.reason_code,
      agentResult.next_retry_seconds || 60,
    )
    return { result: 'deferred' as const, reason: agentResult.reason_code }
  }

  if (agentResult.outcome === 'retryable_error') {
    const currentRetryCount = await loadJobRetryCount(supabase, job.job_id)
    const retry = await markJobFailed(
      supabase,
      job.job_id,
      currentRetryCount,
      `retryable:${agentResult.reason_code}`,
      agentResult.next_retry_seconds || 180,
    )
    return { result: retry.shouldRetry ? 'deferred' as const : 'failed' as const, reason: agentResult.reason_code }
  }

  await markJobBlocked(supabase, job.job_id, agentResult.reason_code)
  return { result: 'failed' as const, reason: agentResult.reason_code }
}

Deno.serve(async (req: Request) => {
  const cors = resolveRequestCors(req)
  const corsHeaders = cors.corsHeaders

  if (req.method === 'OPTIONS') {
    if (cors.missingAllowedOriginConfig) {
      return buildResponse(500, { error: 'missing_allowed_origin' }, corsHeaders)
    }
    if (!cors.originAllowed) {
      return buildResponse(403, { error: 'origin_not_allowed' }, corsHeaders)
    }
    return new Response(null, { headers: corsHeaders })
  }

  if (cors.missingAllowedOriginConfig) {
    return buildResponse(500, { error: 'missing_allowed_origin' }, corsHeaders)
  }

  if (!cors.originAllowed) {
    return buildResponse(403, { error: 'origin_not_allowed' }, corsHeaders)
  }

  try {
    const supabaseUrl = String(Deno.env.get('SUPABASE_URL') || '').trim()
    const serviceRoleKey = String(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim()
    const internalApiKey = String(Deno.env.get('EDGE_INTERNAL_API_KEY') || '').trim()

    if (!supabaseUrl || !serviceRoleKey) {
      return buildResponse(500, { error: 'missing_runtime_env' }, corsHeaders)
    }

    const invocationAuth = validateServiceInvocationAuth(req, {
      serviceRoleKey,
      internalApiKey,
    })
    if (invocationAuth.ok === false) {
      return buildResponse(
        invocationAuth.status,
        {
          error: invocationAuth.code,
          reason: invocationAuth.reason,
        },
        corsHeaders,
      )
    }

    const supabase = createClient(
      supabaseUrl,
      serviceRoleKey,
    )

    const queueHealthBefore = await collectQueueHealth(supabase)
    if (queueHealthBefore.pending_stale_15m > 0 || queueHealthBefore.processing_stale_5m > 0) {
      console.warn('process-agent-jobs queue health warning (before):', queueHealthBefore)
    }

    const recovered = await recoverStuckJobs(supabase)

    const limitRaw = Number(Deno.env.get('PROCESS_AGENT_JOBS_LIMIT') || '40')
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 40

    const { data: claimed, error: claimError } = await supabase.rpc('claim_due_agent_jobs', { p_limit: limit })
    if (claimError) {
      throw claimError
    }

    const jobs = (claimed || []) as ScheduledAgentJob[]
    if (jobs.length === 0) {
      const queueHealthAfter = await collectQueueHealth(supabase)
      return buildResponse(200, {
        processed: 0,
        recovered,
        queue_health: queueHealthAfter,
        message: 'No jobs to process',
      }, corsHeaders)
    }

    const summary = {
      processed: 0,
      completed: 0,
      cancelled: 0,
      deferred: 0,
      failed: 0,
      recovered,
      queue_health_before: queueHealthBefore,
      queue_health_after: null as null | {
        pending_total: number
        pending_stale_15m: number
        processing_stale_5m: number
        failed_last_24h: number
      },
      per_type: {
        post_call: 0,
        follow_up: 0,
        media_retry: 0,
        commercial_flow: 0,
      },
      errors: [] as Array<{ job_id: string; error: string }>,
    }

    for (const job of jobs) {
      summary.processed += 1
      if (job.agent_type === 'post_call') {
        summary.per_type.post_call += 1
      } else if (job.agent_type === 'follow_up') {
        summary.per_type.follow_up += 1
      } else if (job.agent_type === 'media_retry') {
        summary.per_type.media_retry += 1
      } else if (job.agent_type === 'commercial_flow') {
        summary.per_type.commercial_flow += 1
      }

      try {
        const lead = await loadLead(supabase, Number(job.lead_id))
        if (!lead || !lead.org_id) {
          await markJobCancelled(supabase, job.job_id, 'lead_not_found')
          await logScheduledJobCancellation(
            supabase,
            job.org_id,
            Number(job.lead_id),
            job.job_id,
            job.agent_type,
            'lead_not_found',
          )
          summary.cancelled += 1
          continue
        }

        if (String(lead.org_id) !== String(job.org_id)) {
          await markJobCancelled(supabase, job.job_id, 'org_mismatch')
          await logScheduledJobCancellation(
            supabase,
            job.org_id,
            Number(job.lead_id),
            job.job_id,
            job.agent_type,
            'org_mismatch',
          )
          summary.cancelled += 1
          continue
        }

        // ── Suspension guard: skip jobs for suspended orgs ──
        const { data: orgGuard } = await supabase
          .from('organizations')
          .select('status')
          .eq('id', job.org_id)
          .single()

        if (orgGuard?.status === 'suspended') {
          await markJobCancelled(supabase, job.job_id, 'org_suspended')
          await supabase
            .from('_admin_suspension_log')
            .insert({
              org_id: job.org_id,
              blocked_action: 'agent_job_execution',
              details: { job_id: job.job_id, agent_type: job.agent_type, lead_id: job.lead_id },
            })
            .catch(() => {})
          summary.cancelled += 1
          continue
        }
        // ── End suspension guard ──

        if (lead.lead_stage_data?.commercial_flow && ['follow_up', 'post_call'].includes(job.agent_type)) {
          await markJobCancelled(supabase, job.job_id, 'commercial_exclusive')
          summary.cancelled += 1
          continue
        }
        const processor = { post_call: processPostCallJob, follow_up: processFollowUpJob, media_retry: processMediaRetryJob, commercial_flow: processCommercialJob }[job.agent_type]
        const outcome = await processor(supabase, job, lead)

        if (outcome.result === 'completed') {
          summary.completed += 1
        } else if (outcome.result === 'cancelled') {
          await logScheduledJobCancellation(
            supabase,
            job.org_id,
            lead.id,
            job.job_id,
            job.agent_type,
            String(outcome.reason || 'unknown'),
          )
          summary.cancelled += 1
        } else if (outcome.result === 'deferred') {
          summary.deferred += 1
        } else if (outcome.result === 'failed') {
          summary.failed += 1
        }
      } catch (jobError: any) {
        summary.failed += 1
        summary.errors.push({
          job_id: job.job_id,
          error: String(jobError?.message || jobError || 'unknown_error'),
        })

        const { data: currentJob } = await supabase
          .from('scheduled_agent_jobs')
          .select('retry_count')
          .eq('id', job.job_id)
          .maybeSingle()

        const currentRetryCount = Number((currentJob as any)?.retry_count || 0)
        await markJobFailed(
          supabase,
          job.job_id,
          currentRetryCount,
          `worker_error:${String(jobError?.message || jobError || 'unknown_error').slice(0, 180)}`,
        )
      }
    }

    summary.queue_health_after = await collectQueueHealth(supabase)
    if (
      summary.queue_health_after.pending_stale_15m > 0 ||
      summary.queue_health_after.processing_stale_5m > 0
    ) {
      console.warn('process-agent-jobs queue health warning (after):', summary.queue_health_after)
    }

    return buildResponse(200, summary, corsHeaders)
  } catch (error: any) {
    console.error('process-agent-jobs error', error)
    return buildResponse(500, {
      error: String(error?.message || error || 'unknown_error'),
    }, corsHeaders)
  }
})
