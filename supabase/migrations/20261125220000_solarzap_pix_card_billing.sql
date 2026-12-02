INSERT INTO public._admin_subscription_plans (
  plan_key, display_name, price_cents, billing_cycle, stripe_price_id, limits, features, sort_order
)
SELECT 'solarzap', 'SolarZap', 29700, 'monthly', NULL, limits, features, 5
FROM public._admin_subscription_plans
WHERE plan_key = 'unlimited'
ON CONFLICT (plan_key) DO NOTHING;

CREATE TABLE public.solarzap_initial_pix (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  paid_at timestamptz NOT NULL,
  trial_end timestamptz NOT NULL,
  pix_reference text NOT NULL UNIQUE,
  amount_cents integer NOT NULL CHECK (amount_cents = 29700),
  confirmed_by uuid NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  stripe_sync_version integer NOT NULL DEFAULT 0
);

ALTER TABLE public.solarzap_initial_pix ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.solarzap_initial_pix FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.solarzap_initial_pix TO service_role;

-- Keep the existing bootstrap entry point and preserve organizations already created.
CREATE OR REPLACE FUNCTION public.bootstrap_unlimited_signup_org(p_owner_id uuid, p_name text)
RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_org_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('solarzap-signup:' || p_owner_id::text, 0));

  SELECT id INTO v_org_id FROM public.organizations
  WHERE owner_id = p_owner_id ORDER BY created_at, id LIMIT 1;
  IF v_org_id IS NOT NULL THEN RETURN v_org_id; END IF;

  INSERT INTO public.organizations (name, owner_id, plan, plan_limits, subscription_status, onboarding_state)
  VALUES (p_name, p_owner_id, 'solarzap', '{}'::jsonb, 'pending_checkout', '"pending_checkout"'::jsonb)
  RETURNING id INTO v_org_id;
  RETURN v_org_id;
END;
$$;

CREATE FUNCTION public.confirm_solarzap_initial_pix(
  p_org_id uuid, p_paid_at timestamptz, p_reference text, p_amount_cents integer, p_admin_id uuid
) RETURNS timestamptz
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_org public.organizations%ROWTYPE;
  v_existing public.solarzap_initial_pix%ROWTYPE;
  v_paid_at timestamptz := date_trunc('second', p_paid_at);
  v_trial_end timestamptz := v_paid_at + interval '720 hours';
  v_reference text := upper(btrim(p_reference));
  v_limits jsonb;
BEGIN
  IF p_amount_cents IS DISTINCT FROM 29700 OR v_paid_at IS NULL OR v_paid_at > now()
     OR v_trial_end <= now() OR v_reference IS NULL OR v_reference !~ '^[A-Z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'pix_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND OR v_org.plan IS DISTINCT FROM 'solarzap' OR v_org.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'pix_org_ineligible' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing FROM public.solarzap_initial_pix WHERE org_id = p_org_id;
  IF FOUND THEN
    IF v_existing.pix_reference = v_reference AND v_existing.paid_at = v_paid_at THEN
      RETURN v_existing.trial_end;
    END IF;
    RAISE EXCEPTION 'pix_already_confirmed' USING ERRCODE = '23505';
  END IF;

  IF v_org.stripe_subscription_id IS NOT NULL OR v_org.subscription_status NOT IN ('pending_checkout', 'canceled') THEN
    RAISE EXCEPTION 'pix_org_ineligible' USING ERRCODE = '22023';
  END IF;

  SELECT limits INTO STRICT v_limits FROM public._admin_subscription_plans
  WHERE plan_key = 'solarzap' AND is_active AND stripe_price_id IS NOT NULL;

  INSERT INTO public.solarzap_initial_pix (org_id, paid_at, trial_end, pix_reference, amount_cents, confirmed_by)
  VALUES (p_org_id, v_paid_at, v_trial_end, v_reference, p_amount_cents, p_admin_id);

  UPDATE public.organizations
  SET plan_limits = v_limits, subscription_status = 'trialing', trial_started_at = v_paid_at,
      trial_ends_at = v_trial_end, trial_days = 30, onboarding_state = '"active"'::jsonb,
      grace_ends_at = NULL, updated_at = now()
  WHERE id = p_org_id;

  INSERT INTO public.org_billing_timeline (org_id, event_type, actor, payload)
  VALUES (p_org_id, 'initial_pix_confirmed', 'admin',
          jsonb_build_object('paid_at', v_paid_at, 'amount_cents', p_amount_cents,
                             'confirmed_by', p_admin_id, 'trial_end', v_trial_end));
  RETURN v_trial_end;
END;
$$;

CREATE FUNCTION public.sync_solarzap_stripe_subscription(
  p_org_id uuid, p_version integer, p_event_id text, p_event_type text, p_event_payload jsonb,
  p_subscription_id text, p_checkout_session_id text, p_customer_id text, p_price_id text,
  p_status text, p_period_end timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_org public.organizations%ROWTYPE;
  v_pix public.solarzap_initial_pix%ROWTYPE;
BEGIN
  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND OR v_org.plan IS DISTINCT FROM 'solarzap' THEN RETURN false; END IF;

  IF EXISTS (SELECT 1 FROM public.billing_events WHERE stripe_event_id = p_event_id) THEN RETURN true; END IF;

  SELECT * INTO STRICT v_pix FROM public.solarzap_initial_pix WHERE org_id = p_org_id;
  IF v_pix.stripe_sync_version <> p_version THEN
    RAISE EXCEPTION 'stripe_sync_conflict' USING ERRCODE = '40001';
  END IF;

  IF v_org.stripe_subscription_id IS DISTINCT FROM p_subscription_id
    AND (v_org.stripe_subscription_id IS NOT NULL OR p_checkout_session_id IS NULL
         OR v_org.stripe_checkout_session_id IS DISTINCT FROM p_checkout_session_id) THEN
    RETURN false;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.stripe_customers WHERE org_id = p_org_id AND stripe_customer_id = p_customer_id
  ) OR NOT EXISTS (
    SELECT 1 FROM public._admin_subscription_plans WHERE plan_key = 'solarzap' AND stripe_price_id = p_price_id
  ) THEN RETURN false; END IF;

  UPDATE public.organizations
  SET stripe_subscription_id = p_subscription_id, stripe_customer_id = p_customer_id,
      stripe_price_id = p_price_id, subscription_status = p_status, current_period_end = p_period_end,
      trial_ends_at = CASE WHEN p_status = 'trialing' THEN v_pix.trial_end END,
      grace_ends_at = CASE WHEN p_status = 'past_due'
                            THEN coalesce(v_org.grace_ends_at, now() + interval '7 days') END,
      updated_at = now()
  WHERE id = p_org_id;

  UPDATE public.solarzap_initial_pix SET stripe_sync_version = stripe_sync_version + 1 WHERE org_id = p_org_id;

  IF p_event_id IS NOT NULL THEN
    INSERT INTO public.billing_events (org_id, stripe_event_id, event_type, payload)
    VALUES (p_org_id, p_event_id, p_event_type, p_event_payload);
  END IF;

  INSERT INTO public.org_billing_timeline (org_id, actor, event_type, payload)
  VALUES (p_org_id, 'stripe_webhook', p_event_type, p_event_payload);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_solarzap_initial_pix(uuid, timestamptz, text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_solarzap_initial_pix(uuid, timestamptz, text, integer, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.sync_solarzap_stripe_subscription(uuid, integer, text, text, jsonb, text, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_solarzap_stripe_subscription(uuid, integer, text, text, jsonb, text, text, text, text, text, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.pending_checkout_cleanup()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.organizations
  SET subscription_status = 'canceled', updated_at = now()
  WHERE subscription_status = 'pending_checkout'
    AND plan IS DISTINCT FROM 'solarzap'
    AND created_at < now() - interval '48 hours';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_org_access_state()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_trial_count integer;
  v_grace_count integer;
BEGIN
  UPDATE public.organizations
  SET subscription_status = 'canceled', updated_at = now()
  WHERE subscription_status = 'trialing' AND trial_ends_at <= now()
    AND (plan IS DISTINCT FROM 'solarzap' OR stripe_subscription_id IS NULL);
  GET DIAGNOSTICS v_trial_count = ROW_COUNT;

  UPDATE public.organizations
  SET subscription_status = 'unpaid', updated_at = now()
  WHERE subscription_status = 'past_due' AND grace_ends_at <= now();
  GET DIAGNOSTICS v_grace_count = ROW_COUNT;
  RETURN v_trial_count + v_grace_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.migrate_legacy_org_to_trial(p_org_id uuid, p_days integer DEFAULT 7)
RETURNS TABLE (org_id uuid, previous_status text, new_status text, trial_ends_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_prev text;
  v_plan text;
  v_days integer := greatest(1, least(coalesce(p_days, 7), 30));
BEGIN
  SELECT o.subscription_status, o.plan INTO v_prev, v_plan
  FROM public.organizations o WHERE o.id = p_org_id FOR UPDATE;
  IF v_prev IS NULL THEN RAISE EXCEPTION 'organization_not_found'; END IF;
  IF v_plan = 'solarzap' THEN RAISE EXCEPTION 'solarzap_initial_pix_required'; END IF;

  UPDATE public.organizations
  SET subscription_status = 'trialing', trial_started_at = coalesce(trial_started_at, now()),
      trial_ends_at = now() + make_interval(days => v_days), grace_ends_at = NULL,
      onboarding_state = coalesce(onboarding_state, '{}'::jsonb), updated_at = now()
  WHERE id = p_org_id;

  INSERT INTO public.org_billing_timeline (org_id, event_type, actor, payload)
  VALUES (p_org_id, 'legacy_migrated_to_trial', 'org_admin', jsonb_build_object('previous_status', v_prev, 'days', v_days));

  RETURN QUERY SELECT o.id, v_prev, o.subscription_status, o.trial_ends_at
  FROM public.organizations o WHERE o.id = p_org_id;
END;
$$;

REVOKE ALL ON FUNCTION public.migrate_legacy_org_to_trial(uuid, integer) FROM PUBLIC, anon, authenticated;
