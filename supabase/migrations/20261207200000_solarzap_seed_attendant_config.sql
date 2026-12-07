CREATE FUNCTION public.seed_new_organization_attendant_config()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.ai_settings (org_id, is_active, commercial_flow_config)
  VALUES (NEW.id, false, $template$
  {
    "attendant": {
      "texts": {
        "educationQuestion": "Faz sentido {{nome}} ??"
      },
      "education": [
        {
          "text": "{{nome}}, se sua conta continuar em {{conta}}, sem reajustes, isso representa {{gasto_anual}} em um ano e {{gasto_periodo}} em {{meses}} meses.",
          "minutes": 0
        },
        {
          "text": "Com energia solar, vamos praticamente zerar essa conta!. Você paga só a taxinha da concessionária, e todo esse dinheiro volta pro teu bolso.",
          "minutes": 0
        }
      ],
      "qualification": [
        { "text": "Oi! Vamos continuar?", "minutes": 180 },
        { "text": "{{nome}} ??", "minutes": 1440 }
      ]
    }
  }
  $template$::jsonb)
  ON CONFLICT (org_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_new_organization_attendant_config() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER seed_new_organization_attendant_config
AFTER INSERT ON public.organizations
FOR EACH ROW EXECUTE FUNCTION public.seed_new_organization_attendant_config();
