ALTER TABLE public.ai_settings ADD COLUMN commercial_flow_config jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.whatsapp_instances
  ADD COLUMN commercial_agent_mode text CHECK (commercial_agent_mode IN ('attendant', 'presales')),
  ADD COLUMN commercial_agent_mode_since timestamptz;

CREATE FUNCTION public.set_commercial_agent_mode_since()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.commercial_agent_mode IS DISTINCT FROM OLD.commercial_agent_mode THEN
    IF (NEW.commercial_agent_mode IS NOT NULL OR TG_OP = 'UPDATE') AND auth.uid() IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.organization_members
         WHERE org_id = NEW.org_id AND user_id = auth.uid() AND role IN ('owner', 'admin')) THEN
      RAISE insufficient_privilege USING MESSAGE = 'commercial_agent_mode_requires_org_manager';
    END IF;
    NEW.commercial_agent_mode_since := CASE WHEN NEW.commercial_agent_mode IS NOT NULL THEN clock_timestamp() END;
  ELSE
    NEW.commercial_agent_mode_since := OLD.commercial_agent_mode_since;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER set_commercial_agent_mode_since
BEFORE INSERT OR UPDATE ON public.whatsapp_instances
FOR EACH ROW EXECUTE FUNCTION public.set_commercial_agent_mode_since();

CREATE FUNCTION public.save_commercial_flow_config(p_org uuid, p_mode text, p_config jsonb)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF p_mode NOT IN ('attendant', 'presales') OR jsonb_typeof(p_config) IS DISTINCT FROM 'object'
     OR NOT EXISTS (SELECT 1 FROM public.organization_members
       WHERE org_id = p_org AND user_id = auth.uid() AND role IN ('owner', 'admin')) THEN RETURN false; END IF;
  UPDATE public.ai_settings SET commercial_flow_config = jsonb_set(commercial_flow_config, ARRAY[p_mode], p_config),
    updated_at = clock_timestamp() WHERE org_id = p_org;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.save_commercial_flow_config(uuid,text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_commercial_flow_config(uuid,text,jsonb) TO authenticated;

ALTER TABLE public.scheduled_agent_jobs DROP CONSTRAINT scheduled_agent_jobs_agent_type_check,
  ADD CONSTRAINT scheduled_agent_jobs_agent_type_check
  CHECK (agent_type IN ('post_call', 'follow_up', 'media_retry', 'commercial_flow'));

CREATE UNIQUE INDEX uq_commercial_flow_job_step
  ON public.scheduled_agent_jobs (org_id, lead_id, (payload->>'revision'), (payload->>'kind'))
  WHERE agent_type = 'commercial_flow';

CREATE FUNCTION public.apply_commercial_flow_turn(
  p_org uuid, p_lead bigint, p_instance text, p_mode text, p_revision int,
  p_anchor bigint, p_state jsonb, p_job jsonb, p_due timestamptz, p_effect jsonb
) RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  l public.leads%ROWTYPE;
  instance_row public.whatsapp_instances%ROWTYPE;
  previous jsonb;
  facts jsonb := p_state->'facts';
  seller uuid;
  event_id uuid;
  task_id uuid;
  event_type text := p_effect->>'appointmentType';
  event_start timestamptz := (p_effect->>'startAt')::timestamptz;
  event_end timestamptz := event_start + interval '30 minutes';
  new_revision int := p_revision + 1;
BEGIN
  IF event_type IS NOT NULL THEN LOCK TABLE public.appointments IN SHARE ROW EXCLUSIVE MODE; END IF;
  SELECT * INTO l FROM public.leads WHERE id = p_lead AND org_id = p_org FOR UPDATE;
  IF NOT FOUND OR l.ai_enabled IS FALSE OR l.instance_name IS DISTINCT FROM p_instance THEN RETURN 'paused'; END IF;
  SELECT * INTO instance_row FROM public.whatsapp_instances
  WHERE org_id = p_org AND instance_name = p_instance AND ai_enabled IS TRUE AND is_active IS TRUE;
  IF NOT FOUND OR instance_row.commercial_agent_mode IS NULL THEN RETURN 'paused'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.ai_settings WHERE org_id = p_org AND is_active IS TRUE) THEN RETURN 'paused'; END IF;
  previous := l.lead_stage_data->'commercial_flow';
  IF COALESCE((previous->>'revision')::int, 0) <> p_revision
     OR COALESCE(previous->>'mode', instance_row.commercial_agent_mode) IS DISTINCT FROM p_mode
     OR COALESCE(previous->>'instance', p_instance) IS DISTINCT FROM p_instance
     OR previous->>'stage' = 'closed' THEN RETURN 'stale'; END IF;
  IF previous IS NULL AND (
    l.status_pipeline NOT IN ('novo_lead', 'respondeu')
    OR EXISTS (SELECT 1 FROM public.interacoes WHERE org_id = p_org AND lead_id = p_lead
      AND created_at < instance_row.commercial_agent_mode_since)
  ) THEN RETURN 'legacy'; END IF;
  IF p_anchor IS DISTINCT FROM (SELECT id FROM public.interacoes WHERE org_id = p_org
     AND lead_id = p_lead AND instance_name = p_instance AND tipo = 'mensagem_cliente'
     ORDER BY created_at DESC, id DESC LIMIT 1) THEN RETURN 'stale'; END IF;

  IF p_effect ? 'seller' THEN
    seller := (p_effect->>'seller')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.organization_members WHERE org_id = p_org AND user_id = seller) THEN RETURN 'seller_unavailable'; END IF;
  END IF;

  IF event_type IS NOT NULL THEN
    IF seller IS NULL OR event_start <= clock_timestamp() OR event_type NOT IN ('chamada', 'visita') THEN RETURN 'conflict'; END IF;
    IF EXISTS (SELECT 1 FROM public.appointments WHERE org_id = p_org AND status IN ('scheduled', 'confirmed')
      AND (lead_id = p_lead OR (user_id = seller AND start_at < event_end AND end_at > event_start))
      AND end_at > clock_timestamp()) THEN RETURN 'conflict'; END IF;
    INSERT INTO public.appointments(org_id, user_id, lead_id, type, title, status, start_at, end_at, location)
    VALUES(p_org, seller, p_lead, event_type, p_effect->>'title', 'scheduled', event_start, event_end,
      CASE WHEN event_type = 'visita' THEN facts->>'address' END)
    RETURNING id INTO event_id;
  END IF;

  IF seller IS NOT NULL AND p_effect ? 'task' THEN
    INSERT INTO public.lead_tasks(org_id, user_id, lead_id, title, notes, due_at, channel, created_by)
    VALUES(p_org, seller, p_lead, p_effect->>'task', p_effect->>'notes',
      COALESCE((p_effect->>'taskDue')::timestamptz, clock_timestamp()), 'call', 'ai')
    RETURNING id INTO task_id;
  END IF;
  IF event_id IS NOT NULL AND task_id IS NOT NULL THEN
    p_state := p_state || jsonb_build_object('appointmentId', event_id, 'taskId', task_id,
      'confirmationTime', p_effect->>'confirmationTime', 'timezone', p_effect->>'timezone');
  END IF;

  UPDATE public.leads SET
    lead_stage_data = COALESCE(lead_stage_data, '{}'::jsonb) ||
      jsonb_build_object('commercial_flow', p_state || jsonb_build_object('revision', new_revision, 'anchor', p_anchor)),
    nome = COALESCE(NULLIF(facts->>'name', ''), nome),
    name_source = CASE WHEN NULLIF(facts->>'name', '') IS NOT NULL AND nome IS DISTINCT FROM facts->>'name' THEN 'lead_confirmed' ELSE name_source END,
    name_updated_at = CASE WHEN NULLIF(facts->>'name', '') IS NOT NULL AND nome IS DISTINCT FROM facts->>'name' THEN clock_timestamp() ELSE name_updated_at END,
    conta_luz_mensal = COALESCE((facts->>'bill')::numeric, conta_luz_mensal),
    endereco = COALESCE(NULLIF(facts->>'address', ''), endereco),
    cidade = COALESCE(NULLIF(facts->>'city', ''), cidade),
    assigned_to_user_id = COALESCE(seller, assigned_to_user_id),
    status_pipeline = CASE WHEN event_id IS NOT NULL AND status_pipeline IN ('novo_lead', 'respondeu', 'interessado')
      THEN (CASE WHEN event_type = 'visita' THEN 'visita_agendada' ELSE 'chamada_agendada' END) ELSE status_pipeline END,
    ai_enabled = CASE WHEN p_state->>'stage' = 'closed' THEN false ELSE ai_enabled END,
    follow_up_enabled = CASE WHEN p_state->>'stage' = 'closed' THEN false ELSE follow_up_enabled END,
    ai_paused_reason = CASE WHEN p_state->>'stage' = 'closed' THEN 'commercial_flow:' || (p_state->>'reason') ELSE ai_paused_reason END,
    ai_paused_at = CASE WHEN p_state->>'stage' = 'closed' THEN clock_timestamp() ELSE ai_paused_at END
  WHERE org_id = p_org AND id = p_lead;

  UPDATE public.scheduled_agent_jobs SET status = 'cancelled', cancelled_reason = 'commercial_turn_advanced'
  WHERE org_id = p_org AND lead_id = p_lead AND status = 'pending'
    AND agent_type IN ('follow_up', 'post_call', 'commercial_flow');

  IF p_job IS NOT NULL THEN
    INSERT INTO public.scheduled_agent_jobs(org_id, lead_id, agent_type, scheduled_at, payload)
    VALUES(p_org, p_lead, 'commercial_flow', COALESCE(p_due, clock_timestamp()),
      p_job || jsonb_build_object('revision', new_revision, 'instance_name', p_instance, 'anchor', p_anchor));
  END IF;
  RETURN 'applied';
END;
$$;

CREATE FUNCTION public.reserve_commercial_flow_message(p_job uuid, p_org uuid, p_lead bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  l public.leads%ROWTYPE;
  job public.scheduled_agent_jobs%ROWTYPE;
  flow jsonb;
BEGIN
  SELECT * INTO l FROM public.leads WHERE id = p_lead AND org_id = p_org FOR UPDATE;
  SELECT * INTO job FROM public.scheduled_agent_jobs WHERE id = p_job AND org_id = p_org AND lead_id = p_lead
    AND agent_type = 'commercial_flow' AND status = 'processing' FOR UPDATE;
  flow := l.lead_stage_data->'commercial_flow';
  IF NOT FOUND OR job.payload->>'kind' <> 'send' OR job.payload ? 'send_reserved'
     OR flow->>'revision' IS DISTINCT FROM job.payload->>'revision'
     OR l.instance_name IS DISTINCT FROM flow->>'instance'
     OR (l.ai_enabled IS FALSE AND (flow->>'stage' <> 'closed' OR l.ai_paused_reason IS DISTINCT FROM 'commercial_flow:' || (flow->>'reason')))
     OR (job.payload @> '{"followup":true}'::jsonb AND (l.follow_up_enabled IS FALSE OR EXISTS (
       SELECT 1 FROM public.ai_stage_config WHERE org_id = p_org AND pipeline_stage = 'follow_up' AND is_active IS FALSE
     )))
     OR NOT EXISTS (SELECT 1 FROM public.ai_settings WHERE org_id = p_org AND is_active IS TRUE)
     OR NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_org AND status IS DISTINCT FROM 'suspended')
     OR NOT EXISTS (SELECT 1 FROM public.whatsapp_instances WHERE org_id = p_org AND instance_name = flow->>'instance'
          AND ai_enabled IS TRUE AND is_active IS TRUE AND commercial_agent_mode IS NOT NULL)
     OR (job.payload->>'anchor')::bigint IS DISTINCT FROM (
       SELECT id FROM public.interacoes WHERE org_id = p_org AND lead_id = p_lead AND instance_name = flow->>'instance'
         AND tipo = 'mensagem_cliente' ORDER BY created_at DESC, id DESC LIMIT 1
     )
     OR EXISTS (
       SELECT 1 FROM public.interacoes WHERE org_id = p_org AND lead_id = p_lead AND instance_name = flow->>'instance'
         AND wa_from_me IS TRUE AND created_at > job.created_at
     ) THEN RETURN false; END IF;
  UPDATE public.scheduled_agent_jobs SET payload = payload || '{"send_reserved":true}'::jsonb WHERE id = p_job;
  RETURN true;
END;
$$;

CREATE FUNCTION public.finish_commercial_flow_message(p_job uuid, p_org uuid, p_lead bigint, p_wa_id text, p_jid text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  job public.scheduled_agent_jobs%ROWTYPE;
  l public.leads%ROWTYPE;
BEGIN
  SELECT * INTO l FROM public.leads WHERE id = p_lead AND org_id = p_org FOR UPDATE;
  SELECT * INTO job FROM public.scheduled_agent_jobs WHERE id = p_job AND org_id = p_org AND lead_id = p_lead
    AND agent_type = 'commercial_flow' AND status = 'processing' AND payload ? 'send_reserved' FOR UPDATE;
  IF NOT FOUND OR NULLIF(p_wa_id, '') IS NULL THEN RETURN false; END IF;
  INSERT INTO public.interacoes(org_id, user_id, lead_id, instance_name, tipo, mensagem, wa_from_me, wa_message_id, remote_jid, phone_e164)
  VALUES(p_org, l.user_id, p_lead, job.payload->>'instance_name', 'mensagem_vendedor', job.payload->>'text', true, p_wa_id, p_jid, l.phone_e164)
  ON CONFLICT DO NOTHING;
  IF job.payload ? 'educationIndex' AND l.lead_stage_data->'commercial_flow'->>'revision' = job.payload->>'revision' THEN
    UPDATE public.leads SET lead_stage_data = jsonb_set(lead_stage_data, '{commercial_flow,position}', job.payload->'educationIndex')
    WHERE org_id = p_org AND id = p_lead;
  END IF;
  IF job.payload ? 'next' AND l.ai_enabled IS DISTINCT FROM false
     AND l.lead_stage_data->'commercial_flow'->>'revision' = job.payload->>'revision' THEN
    INSERT INTO public.scheduled_agent_jobs(org_id, lead_id, agent_type, scheduled_at, payload)
    VALUES(p_org, p_lead, 'commercial_flow', clock_timestamp() + make_interval(mins => COALESCE((job.payload->>'minutes')::int, 0)),
      jsonb_build_object('kind', job.payload->>'next', 'position', job.payload->'position',
        'revision', job.payload->'revision', 'instance_name', job.payload->'instance_name', 'anchor', job.payload->'anchor'))
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_commercial_flow_turn(uuid,bigint,text,text,int,bigint,jsonb,jsonb,timestamptz,jsonb),
  public.reserve_commercial_flow_message(uuid,uuid,bigint), public.finish_commercial_flow_message(uuid,uuid,bigint,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_commercial_flow_turn(uuid,bigint,text,text,int,bigint,jsonb,jsonb,timestamptz,jsonb),
  public.reserve_commercial_flow_message(uuid,uuid,bigint), public.finish_commercial_flow_message(uuid,uuid,bigint,text,text)
  TO service_role;

CREATE FUNCTION public.update_commercial_visit_task()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  flow jsonb;
  task uuid;
  zone text;
  on_day timestamptz;
BEGIN
  SELECT lead_stage_data->'commercial_flow' INTO flow
  FROM public.leads WHERE id = OLD.lead_id AND org_id = OLD.org_id;
  IF flow->>'appointmentId' IS DISTINCT FROM OLD.id::text OR flow->>'taskId' IS NULL THEN RETURN NULL; END IF;
  task := (flow->>'taskId')::uuid;
  IF TG_OP = 'DELETE' OR NEW.status IN ('canceled', 'no_show') THEN
    UPDATE public.lead_tasks SET status = 'canceled'
    WHERE org_id = OLD.org_id AND lead_id = OLD.lead_id AND id = task AND status = 'open';
  ELSIF NEW.start_at IS DISTINCT FROM OLD.start_at OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    zone := COALESCE(flow->>'timezone', 'America/Sao_Paulo');
    on_day := (((NEW.start_at AT TIME ZONE zone)::date + (flow->>'confirmationTime')::time) AT TIME ZONE zone);
    UPDATE public.lead_tasks SET user_id = NEW.user_id,
      due_at = LEAST(NEW.start_at - interval '1 second', GREATEST(clock_timestamp(), LEAST(on_day, NEW.start_at - interval '30 minutes')))
    WHERE org_id = OLD.org_id AND lead_id = OLD.lead_id AND id = task AND status = 'open';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.update_commercial_visit_task() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER update_commercial_visit_task AFTER UPDATE OF start_at, status, user_id OR DELETE ON public.appointments
FOR EACH ROW EXECUTE FUNCTION public.update_commercial_visit_task();
