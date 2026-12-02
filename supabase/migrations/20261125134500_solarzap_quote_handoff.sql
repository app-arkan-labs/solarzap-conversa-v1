ALTER TABLE public.ai_settings
  ADD COLUMN IF NOT EXISTS quote_handoff_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.record_ai_quote_handoff(
  p_org_id uuid,
  p_lead_id bigint,
  p_interaction_id bigint,
  p_notes text,
  p_channel text
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_assignee uuid;
  v_task uuid;
BEGIN
  SELECT s.quote_handoff_user_id INTO v_assignee
  FROM public.ai_settings s
  JOIN public.organization_members m
    ON m.org_id = s.org_id AND m.user_id = s.quote_handoff_user_id
  WHERE s.org_id = p_org_id AND s.is_active;

  IF v_assignee IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.interacoes
    WHERE id = p_interaction_id AND org_id = p_org_id AND lead_id = p_lead_id
      AND tipo = 'mensagem_cliente' AND wa_from_me IS NOT TRUE
  ) THEN
    RETURN NULL;
  END IF;

  PERFORM 1 FROM public.leads
  WHERE id = p_lead_id AND org_id = p_org_id AND ai_enabled IS NOT FALSE
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_task := md5(concat_ws(':', 'ai-quote-handoff', p_org_id, p_lead_id, p_interaction_id))::uuid;
  INSERT INTO public.lead_tasks (
    id, org_id, lead_id, user_id, title, notes, channel, status, priority, created_by, metadata
  ) VALUES (
    v_task, p_org_id, p_lead_id, v_assignee, 'Retornar pedido de orçamento', left(p_notes, 1500),
    CASE WHEN p_channel = 'whatsapp' THEN 'whatsapp' END, 'open', 'high', 'ai',
    jsonb_build_object('source', 'ai_quote_handoff', 'interaction_id', p_interaction_id)
  )
  ON CONFLICT (id) DO NOTHING;

  UPDATE public.leads SET assigned_to_user_id = v_assignee, follow_up_enabled = false
  WHERE id = p_lead_id AND org_id = p_org_id
    AND (assigned_to_user_id IS DISTINCT FROM v_assignee OR follow_up_enabled IS DISTINCT FROM false);

  RETURN v_task;
END;
$$;

REVOKE ALL ON FUNCTION public.record_ai_quote_handoff(uuid,bigint,bigint,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ai_quote_handoff(uuid,bigint,bigint,text,text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
