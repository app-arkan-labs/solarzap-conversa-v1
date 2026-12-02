ALTER TABLE public.notification_settings
  ADD COLUMN lead_intake_user_id uuid REFERENCES auth.users(id),
  ADD COLUMN appointment_notification_user_id uuid REFERENCES auth.users(id),
  ADD COLUMN whatsapp_member_recipients jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN member_notifications_started_at timestamptz;

CREATE FUNCTION public.protect_member_notification_settings()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.lead_intake_user_id IS NULL AND NEW.appointment_notification_user_id IS NULL
      AND NEW.whatsapp_member_recipients = '{}'::jsonb AND NEW.member_notifications_started_at IS NULL
      THEN RETURN NEW; END IF;
  ELSIF (NEW.lead_intake_user_id, NEW.appointment_notification_user_id, NEW.whatsapp_member_recipients, NEW.member_notifications_started_at)
        IS NOT DISTINCT FROM (OLD.lead_intake_user_id, OLD.appointment_notification_user_id, OLD.whatsapp_member_recipients, OLD.member_notifications_started_at)
    THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'member_notification_settings_require_backend' USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER tr_protect_member_notification_settings
BEFORE INSERT OR UPDATE ON public.notification_settings
FOR EACH ROW EXECUTE FUNCTION public.protect_member_notification_settings();

CREATE FUNCTION public.assign_lead_to_notification_intake()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_owner uuid;
BEGIN
  SELECT s.lead_intake_user_id INTO v_owner
  FROM public.notification_settings s
  JOIN public.organization_members m ON m.org_id = s.org_id AND m.user_id = s.lead_intake_user_id
  WHERE s.org_id = NEW.org_id;
  IF v_owner IS NOT NULL THEN NEW.assigned_to_user_id := v_owner; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tr_assign_lead_to_notification_intake
BEFORE INSERT ON public.leads
FOR EACH ROW EXECUTE FUNCTION public.assign_lead_to_notification_intake();

CREATE FUNCTION public.enqueue_notification_ai_callback()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.created_by = 'ai' AND NEW.metadata->>'source' = 'ai_quote_handoff'
    AND coalesce(auth.role(), 'service_role') = 'service_role'
    AND EXISTS (SELECT 1 FROM public.notification_settings s WHERE s.org_id = NEW.org_id AND s.member_notifications_started_at IS NOT NULL)
  THEN
    PERFORM public.enqueue_notification_event(
      NEW.org_id, 'retorno_solicitado', 'lead_task', NEW.id::text,
      jsonb_build_object('lead_id', NEW.lead_id), 'ai:callback:' || NEW.id::text
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tr_notification_ai_callback
AFTER INSERT ON public.lead_tasks
FOR EACH ROW EXECUTE FUNCTION public.enqueue_notification_ai_callback();

CREATE FUNCTION public.enqueue_notification_appointment_reschedule()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_event_type text;
BEGIN
  IF NEW.status = 'scheduled'
    AND (NEW.start_at, NEW.status) IS DISTINCT FROM (OLD.start_at, OLD.status)
    AND EXISTS (SELECT 1 FROM public.notification_settings s WHERE s.org_id = NEW.org_id AND s.member_notifications_started_at IS NOT NULL)
  THEN
    v_event_type := CASE
      WHEN NEW.type IN ('visita', 'visit') THEN 'visita_agendada'
      WHEN NEW.type IN ('chamada', 'call', 'meeting', 'reuniao') THEN 'chamada_agendada'
    END;
    IF v_event_type IS NOT NULL THEN
      PERFORM public.enqueue_notification_event(
        NEW.org_id, v_event_type, 'appointment', NEW.id::text,
        jsonb_build_object('lead_id', NEW.lead_id, 'start_at', NEW.start_at, 'rescheduled', OLD.status = 'scheduled'),
        'appt:member:' || NEW.id::text || ':' || extract(epoch FROM clock_timestamp())::text
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tr_notification_appointment_reschedule
AFTER UPDATE OF start_at, status ON public.appointments
FOR EACH ROW EXECUTE FUNCTION public.enqueue_notification_appointment_reschedule();

CREATE FUNCTION public.resolve_member_notification(p_event_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_event public.notification_events%ROWTYPE;
  v_settings public.notification_settings%ROWTYPE;
  v_user uuid;
  v_users uuid[];
  v_phones jsonb;
  v_lead public.leads%ROWTYPE;
  v_task public.lead_tasks%ROWTYPE;
  v_appt public.appointments%ROWTYPE;
  v_payload jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO v_event FROM public.notification_events WHERE id = p_event_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'event_missing'); END IF;
  SELECT * INTO v_settings FROM public.notification_settings WHERE org_id = v_event.org_id;
  IF v_settings.member_notifications_started_at IS NULL THEN RETURN NULL; END IF;
  IF v_event.created_at < v_settings.member_notifications_started_at THEN
    RETURN jsonb_build_object('reason', 'event_before_activation');
  END IF;

  CASE v_event.event_type
    WHEN 'novo_lead' THEN
      SELECT * INTO v_lead FROM public.leads
      WHERE id::text = v_event.entity_id AND org_id = v_event.org_id
        AND created_at >= v_settings.member_notifications_started_at
        AND v_event.dedupe_key = 'lead:new:' || id::text;
      IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'lead_not_eligible'); END IF;
      v_user := v_settings.lead_intake_user_id;
      v_payload := jsonb_build_object('origin', v_lead.canal, 'campaign', to_jsonb(v_lead)->>'utm_campaign');
    WHEN 'retorno_solicitado' THEN
      SELECT t.* INTO v_task FROM public.lead_tasks t
      JOIN public.ai_settings s ON s.org_id = t.org_id AND s.quote_handoff_user_id = t.user_id AND s.is_active
      WHERE t.id::text = v_event.entity_id AND t.org_id = v_event.org_id AND t.status = 'open'
        AND t.created_by = 'ai' AND t.metadata->>'source' = 'ai_quote_handoff'
        AND v_event.dedupe_key = 'ai:callback:' || t.id::text;
      IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'callback_not_eligible'); END IF;
      SELECT * INTO v_lead FROM public.leads WHERE id = v_task.lead_id AND org_id = v_event.org_id;
      v_user := v_task.user_id;
      v_payload := jsonb_build_object('notes', v_task.notes, 'channel', v_task.channel);
    WHEN 'visita_agendada', 'chamada_agendada' THEN
      SELECT * INTO v_appt FROM public.appointments a
      WHERE a.id::text = v_event.entity_id AND a.org_id = v_event.org_id AND a.status = 'scheduled'
        AND a.start_at = (v_event.payload->>'start_at')::timestamptz AND a.start_at > now()
        AND (v_event.dedupe_key LIKE 'appt:member:' || a.id::text || ':%'
             OR v_event.dedupe_key LIKE 'appt:' || v_event.event_type || ':' || a.id::text || ':%');
      IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'appointment_not_eligible'); END IF;
      SELECT * INTO v_lead FROM public.leads WHERE id = v_appt.lead_id AND org_id = v_event.org_id;
      v_user := v_settings.appointment_notification_user_id;
      v_payload := jsonb_build_object('title', v_appt.title, 'start_at', v_appt.start_at,
        'location', v_appt.location, 'rescheduled', v_event.payload->'rescheduled');
    ELSE
      RETURN jsonb_build_object('reason', 'event_not_enabled_for_member_route');
  END CASE;

  v_users := CASE WHEN v_event.event_type IN ('visita_agendada', 'chamada_agendada')
    THEN ARRAY[v_user, v_settings.lead_intake_user_id] ELSE ARRAY[v_user] END;
  SELECT jsonb_agg(DISTINCT phones.phone) INTO v_phones
  FROM public.organization_members m
  CROSS JOIN LATERAL (
    SELECT v_settings.whatsapp_member_recipients->>m.user_id::text AS phone
  ) phones
  WHERE m.org_id = v_event.org_id AND m.user_id = ANY(v_users)
    AND phones.phone ~ '^55[1-9][0-9]9?[0-9]{8}$';
  IF v_phones IS NULL THEN RETURN jsonb_build_object('reason', 'member_whatsapp_not_configured'); END IF;

  RETURN jsonb_build_object('phones', v_phones, 'sender', v_settings.whatsapp_instance_name,
    'payload', v_payload || jsonb_build_object('lead_id', v_lead.id, 'nome', v_lead.nome));
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_member_notification(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_member_notification(uuid) TO service_role;
