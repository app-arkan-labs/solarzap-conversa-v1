-- Confere se um site ligado entrega o contato na empresa certa, sem deixar nada gravado:
-- o contato simulado (e qualquer aviso que ele gere) é desfeito na mesma operação.
-- Rollback: DROP FUNCTION public.test_tenant_landing_link(uuid, text, uuid);
CREATE OR REPLACE FUNCTION public.test_tenant_landing_link(p_org uuid, p_slug text, p_user uuid)
RETURNS boolean
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_token uuid := gen_random_uuid();
  v_ok boolean := false;
BEGIN
  BEGIN
    PERFORM public.capture_tenant_landing_lead(
      p_org, p_slug, v_token, p_user, '+5511900000917', 'Teste de conexão',
      '{"type":"Minha casa","bill":300,"billRange":"R$ 300","roof":"Laje","timing":"Teste","location":"Teste"}'::jsonb
    );
    SELECT EXISTS (
      SELECT 1 FROM public.tenant_landing_intakes i JOIN public.leads l ON l.id = i.lead_id
      WHERE i.org_id = p_org AND i.token = v_token AND l.org_id = p_org
    ) INTO v_ok;
    RAISE EXCEPTION USING ERRCODE = 'ZZ001';
  EXCEPTION WHEN SQLSTATE 'ZZ001' THEN NULL;
  END;
  RETURN v_ok;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.test_tenant_landing_link(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.test_tenant_landing_link(uuid, text, uuid) TO service_role;
