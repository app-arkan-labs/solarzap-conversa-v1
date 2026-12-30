-- Sites feitos e hospedados no ARKANO, ligados a uma empresa do SolarZap pelo endereço.
-- As páginas publicadas pelo próprio SolarZap (tenant_landing_pages) não mudam.
-- Rollback: recriar as duas funções de 20261124120000 e DROP TABLE public.tenant_landing_links.
BEGIN;

CREATE TABLE IF NOT EXISTS public.tenant_landing_links (
  slug text PRIMARY KEY CHECK (
    slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
    AND slug NOT IN ('www','api','app','admin','adm','crm','mail','solarzap','autodiscover','autoconfig','cpanel','webmail','ftp','ns1','ns2')
  ),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tenant_landing_links_org_idx ON public.tenant_landing_links(org_id);
ALTER TABLE public.tenant_landing_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_landing_links FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tenant_landing_links TO service_role;

CREATE OR REPLACE FUNCTION public.capture_tenant_landing_lead(
  p_org uuid, p_slug text, p_token uuid, p_user uuid, p_phone text, p_name text, p_details jsonb
) RETURNS uuid
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_lead bigint;
BEGIN
  PERFORM 1 FROM public.tenant_landing_pages
    WHERE org_id = p_org AND published_slug = p_slug FOR SHARE;
  IF NOT FOUND THEN
    PERFORM 1 FROM public.tenant_landing_links WHERE org_id = p_org AND slug = p_slug FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_org::text || ':' || p_token::text, 0));
  IF EXISTS (SELECT 1 FROM public.tenant_landing_intakes WHERE org_id = p_org AND token = p_token) THEN
    RETURN p_token;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_org::text || ':' || p_phone, 0));
  SELECT id INTO v_lead FROM public.upsert_lead_canonical(
    p_user, p_org, null, p_phone, p_phone, p_name, p_name, 'landing_page'
  );

  UPDATE public.leads
  SET canal = 'landing_page',
      tipo_cliente = CASE p_details->>'type' WHEN 'Minha casa' THEN 'residencial' ELSE 'comercial' END,
      conta_luz_mensal = (p_details->>'bill')::numeric,
      lead_stage_data = coalesce(lead_stage_data, '{}'::jsonb) || jsonb_build_object('landing_page', p_details),
      observacoes = CASE WHEN lead_stage_data->'landing_page' = p_details THEN observacoes ELSE
        concat_ws(E'

', nullif(observacoes, ''), concat_ws(E'
',
          'Landing Page', 'Imóvel: ' || (p_details->>'type'),
          'Conta de energia: ' || (p_details->>'billRange'), 'Telhado: ' || (p_details->>'roof'),
          'Prazo: ' || (p_details->>'timing'), 'Localização: ' || (p_details->>'location'))) END
  WHERE id = v_lead AND org_id = p_org;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.tenant_landing_intakes (org_id, token, lead_id) VALUES (p_org, p_token, v_lead);
  RETURN p_token;
END;
$$;

CREATE OR REPLACE FUNCTION public.book_tenant_landing_appointment(
  p_org uuid, p_slug text, p_token uuid, p_user uuid, p_type text, p_start timestamptz, p_end timestamptz
) RETURNS uuid
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_lead bigint;
  v_booking uuid;
BEGIN
  PERFORM 1 FROM public.tenant_landing_pages
    WHERE org_id = p_org AND published_slug = p_slug FOR SHARE;
  IF NOT FOUND THEN
    PERFORM 1 FROM public.tenant_landing_links WHERE org_id = p_org AND slug = p_slug FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;

  SELECT lead_id, appointment_id INTO v_lead, v_booking
  FROM public.tenant_landing_intakes
  WHERE org_id = p_org AND token = p_token AND created_at >= now() - interval '1 day'
  FOR UPDATE;
  IF v_booking IS NOT NULL THEN RETURN v_booking; END IF;

  IF v_lead IS NULL OR p_type NOT IN ('call', 'visit') OR p_end <= p_start OR p_start <= now()
     OR NOT EXISTS (SELECT 1 FROM public.organization_members WHERE org_id = p_org AND user_id = p_user)
  THEN RETURN NULL; END IF;

  -- Serialize the conflict check with the existing appointment writers.
  LOCK TABLE public.appointments IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM public.appointments
    WHERE org_id = p_org AND status IN ('scheduled', 'confirmed')
      AND ((lead_id = v_lead AND end_at > now()) OR
           (user_id = p_user AND start_at < p_end AND end_at > p_start))
  ) THEN RETURN NULL; END IF;

  INSERT INTO public.appointments (org_id, user_id, lead_id, title, type, start_at, end_at, notes, location)
  SELECT p_org, p_user, l.id, CASE p_type WHEN 'call' THEN 'Consulta solar' ELSE 'Visita técnica' END,
    CASE p_type WHEN 'call' THEN 'chamada' ELSE 'visita' END, p_start, p_end, 'Agendado pela Landing Page',
    CASE WHEN p_type = 'visit' THEN l.lead_stage_data->'landing_page'->>'location' END
  FROM public.leads l WHERE l.id = v_lead AND l.org_id = p_org
  RETURNING id INTO v_booking;
  IF v_booking IS NULL THEN RETURN NULL; END IF;

  UPDATE public.leads
    SET status_pipeline = CASE p_type WHEN 'call' THEN 'chamada_agendada' ELSE 'visita_agendada' END
    WHERE id = v_lead AND org_id = p_org AND status_pipeline IN (
      'novo_lead', 'respondeu', 'qualificado', 'nao_compareceu', 'chamada_agendada', 'visita_agendada'
    );

  UPDATE public.tenant_landing_intakes SET appointment_id = v_booking
    WHERE org_id = p_org AND token = p_token;
  RETURN v_booking;
END;
$$;

COMMIT;
