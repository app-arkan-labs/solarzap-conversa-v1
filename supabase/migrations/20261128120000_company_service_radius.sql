ALTER TABLE public.company_profile
  ADD COLUMN service_radius_km integer CHECK (service_radius_km > 0);

COMMENT ON COLUMN public.company_profile.service_radius_km IS
  'Raio de atendimento em km em linha reta entre os centros dos municípios. NULL preserva a cobertura informada no perfil.';
