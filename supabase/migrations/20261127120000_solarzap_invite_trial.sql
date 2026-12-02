ALTER TABLE public.organizations ADD COLUMN stripe_sync_version integer NOT NULL DEFAULT 0;

REVOKE EXECUTE ON FUNCTION public.confirm_solarzap_initial_pix(uuid, timestamptz, text, integer, uuid) FROM service_role;

CREATE OR REPLACE FUNCTION public.sync_solarzap_stripe_subscription(
  p_org_id uuid, p_version integer, p_event_id text, p_event_type text, p_event_payload jsonb,
  p_subscription_id text, p_checkout_session_id text, p_customer_id text, p_price_id text,
  p_status text, p_period_end timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_org public.organizations%ROWTYPE;
  v_limits jsonb;
BEGIN
  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND OR v_org.plan IS DISTINCT FROM 'solarzap' THEN RETURN false; END IF;

  IF EXISTS (SELECT 1 FROM public.billing_events WHERE stripe_event_id = p_event_id) THEN RETURN true; END IF;

  IF v_org.stripe_sync_version <> p_version THEN
    RAISE EXCEPTION 'stripe_sync_conflict' USING ERRCODE = '40001';
  END IF;

  IF v_org.stripe_subscription_id IS DISTINCT FROM p_subscription_id
    AND (v_org.stripe_subscription_id IS NOT NULL OR p_checkout_session_id IS NULL
         OR v_org.stripe_checkout_session_id IS DISTINCT FROM p_checkout_session_id) THEN
    RETURN false;
  END IF;

  SELECT limits INTO v_limits FROM public._admin_subscription_plans
  WHERE plan_key = 'solarzap' AND stripe_price_id = p_price_id;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.stripe_customers WHERE org_id = p_org_id AND stripe_customer_id = p_customer_id
  ) THEN RETURN false; END IF;

  UPDATE public.organizations
  SET stripe_subscription_id = p_subscription_id, stripe_customer_id = p_customer_id,
      stripe_price_id = p_price_id, stripe_sync_version = stripe_sync_version + 1,
      subscription_status = p_status, current_period_end = p_period_end,
      trial_started_at = (p_event_payload->>'trial_start')::timestamptz,
      trial_ends_at = CASE WHEN p_status = 'trialing' THEN (p_event_payload->>'trial_end')::timestamptz END,
      trial_days = 30, plan_limits = v_limits,
      onboarding_state = CASE WHEN p_status IN ('trialing', 'active')
                                   AND onboarding_state = '"pending_checkout"'::jsonb
                              THEN '"active"'::jsonb ELSE onboarding_state END,
      grace_ends_at = CASE WHEN p_status = 'past_due'
                            THEN coalesce(v_org.grace_ends_at, now() + interval '7 days') END,
      updated_at = now()
  WHERE id = p_org_id;

  IF p_event_id IS NOT NULL THEN
    INSERT INTO public.billing_events (org_id, stripe_event_id, event_type, payload)
    VALUES (p_org_id, p_event_id, p_event_type, p_event_payload);
  END IF;

  INSERT INTO public.org_billing_timeline (org_id, actor, event_type, payload)
  VALUES (p_org_id, 'stripe_webhook', p_event_type, p_event_payload);
  RETURN true;
END;
$$;
