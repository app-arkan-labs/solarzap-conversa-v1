import type Stripe from 'npm:stripe';
import { getServiceClient } from './billing.ts';
import { getSolarZapStripeClient, resolveAppUrl } from './stripe.ts';

type ServiceClient = ReturnType<typeof getServiceClient>;
const FLOW = 'solarzap_invite_trial';

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id;
}

async function loadAccount(db: ServiceClient, orgId: string) {
  const [org, price, customer] = await Promise.all([
    db.from('organizations').select('plan, status, owner_id, stripe_subscription_id, stripe_checkout_session_id, stripe_sync_version').eq('id', orgId).maybeSingle(),
    db.from('_admin_subscription_plans').select('stripe_price_id').eq('plan_key', 'solarzap').eq('is_active', true).single(),
    db.from('stripe_customers').select('stripe_customer_id').eq('org_id', orgId).maybeSingle(),
  ]);
  if (org.error || price.error || customer.error) throw new Error('solarzap_billing_lookup_failed');
  return {
    org: org.data,
    price: price.data?.stripe_price_id as string | null,
    customer: customer.data?.stripe_customer_id as string | undefined,
  };
}

type Account = Awaited<ReturnType<typeof loadAccount>>;

async function syncSubscription(
  db: ServiceClient,
  account: Account,
  subscription: Stripe.Subscription,
  event?: Stripe.Event,
  checkoutId?: string,
) {
  const orgId = subscription.metadata.org_id;
  const customer = stripeId(subscription.customer);
  const price = subscription.items.data[0]?.price?.id;
  if (subscription.metadata.flow !== FLOW || !account.org || !price || price !== account.price ||
      !customer || customer !== account.customer || subscription.items.data.length !== 1) {
    return false;
  }

  const stripeStatus = subscription.status;
  const status = ['trialing', 'active', 'past_due', 'unpaid'].includes(stripeStatus)
    ? stripeStatus
    : stripeStatus === 'incomplete' ? 'pending_checkout' : 'canceled';
  const invoice = event?.type.startsWith('invoice.') ? event.data.object as Stripe.Invoice : null;
  const eventType = event?.type || 'checkout_reconciled';
  const { data, error } = await db.rpc('sync_solarzap_stripe_subscription', {
    p_org_id: orgId,
    p_version: account.org.stripe_sync_version,
    p_event_id: event?.id ?? null,
    p_event_type: eventType,
    p_event_payload: {
      stripe_subscription_id: subscription.id,
      stripe_status: stripeStatus,
      cancel_at_period_end: subscription.cancel_at_period_end,
      trial_start: subscription.trial_start ? new Date(subscription.trial_start * 1000).toISOString() : null,
      trial_end: subscription.trial_end ? new Date(subscription.trial_end * 1000).toISOString() : null,
      ...(invoice ? {
        stripe_invoice_id: invoice.id,
        amount_paid: invoice.amount_paid,
        amount_due: invoice.amount_due,
        currency: invoice.currency,
      } : {}),
    },
    p_subscription_id: subscription.id,
    p_checkout_session_id: checkoutId ?? null,
    p_customer_id: customer,
    p_price_id: price,
    p_status: status,
    p_period_end: subscription.current_period_end
      ? new Date(subscription.current_period_end * 1000).toISOString() : null,
  });
  if (error) throw new Error('solarzap_subscription_sync_failed');
  return data === true;
}

async function completeCheckout(
  db: ServiceClient, stripe: Stripe, account: Account, session: Stripe.Checkout.Session, event?: Stripe.Event,
) {
  const orgId = session.metadata?.org_id;
  const subscriptionId = stripeId(session.subscription);
  if (!orgId || !account.price || !account.customer ||
      account.org?.stripe_checkout_session_id !== session.id ||
      stripeId(session.customer) !== account.customer ||
      session.metadata?.flow !== FLOW || session.mode !== 'subscription' || session.status !== 'complete' || !subscriptionId) {
    return false;
  }

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.metadata.org_id !== orgId) return false;
  return await syncSubscription(db, account, subscription, event, session.id);
}

async function validInvite(invite: unknown) {
  const expected = Deno.env.get('SOLARZAP_STRIPE_INVITE_HASH');
  if (!expected || typeof invite !== 'string' || !/^[a-f0-9]{48}$/.test(invite)) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invite));
  const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return actual === expected;
}

export async function openSolarZapCheckout(db: ServiceClient, orgId: string, userId: string, email?: string, invite?: string) {
  const account = await loadAccount(db, orgId);
  if (account.org?.owner_id !== userId || account.org.plan !== 'solarzap' || account.org.status !== 'active') {
    return { status: 403, error: 'solarzap_checkout_forbidden' };
  }
  if (!(await validInvite(invite))) return { status: 403, error: 'solarzap_invite_required' };
  if (!account.price) return { status: 503, error: 'solarzap_price_not_configured' };
  if (account.org.stripe_subscription_id) return { status: 409, error: 'subscription_already_registered' };

  const stripe = getSolarZapStripeClient();
  const appUrl = resolveAppUrl();
  const oldSession = account.org.stripe_checkout_session_id;
  if (oldSession) {
    const previous = await stripe.checkout.sessions.retrieve(oldSession);
    if (previous.status === 'complete') {
      const synced = await completeCheckout(db, stripe, account, previous);
      return synced
        ? { status: 200, url: `${appUrl}/billing?checkout=success` }
        : { status: 409, error: 'solarzap_checkout_unavailable' };
    }
    if (previous.status === 'open' && previous.url) {
      return { status: 200, url: previous.url };
    }
  }

  if (!account.customer) {
    const customer = await stripe.customers.create({
      email, metadata: { org_id: orgId, flow: FLOW },
    }, { idempotencyKey: `solarzap-customer:${orgId}` });
    const { error } = await db.from('stripe_customers').insert({
      org_id: orgId, stripe_customer_id: customer.id, email,
    });
    if (error && error.code !== '23505') throw new Error('solarzap_customer_write_failed');
    const { data, error: lookupError } = await db.from('stripe_customers').select('stripe_customer_id').eq('org_id', orgId).single();
    if (lookupError || data?.stripe_customer_id !== customer.id) throw new Error('solarzap_customer_conflict');
    account.customer = customer.id;
  }

  const metadata = { org_id: orgId, flow: FLOW };
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: account.customer,
    payment_method_types: ['card'],
    payment_method_collection: 'always',
    line_items: [{ price: account.price, quantity: 1 }],
    subscription_data: {
      trial_period_days: 30,
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata,
    },
    locale: 'pt-BR',
    success_url: `${appUrl}/billing?checkout=success`,
    cancel_url: `${appUrl}/billing?checkout=cancel`,
    metadata,
  }, { idempotencyKey: `solarzap-invite-checkout:${orgId}:${oldSession || 'initial'}` });

  const update = db.from('organizations').update({ stripe_checkout_session_id: session.id })
    .eq('id', orgId).is('stripe_subscription_id', null);
  const { data, error } = await (oldSession ? update.eq('stripe_checkout_session_id', oldSession) : update.is('stripe_checkout_session_id', null))
    .select('stripe_checkout_session_id').maybeSingle();
  if (error) throw new Error('solarzap_checkout_write_failed');
  if (!data) {
    const current = await loadAccount(db, orgId);
    if (current.org?.stripe_checkout_session_id !== session.id) throw new Error('solarzap_checkout_conflict');
  }
  return session.url ? { status: 200, url: session.url } : { status: 409, error: 'solarzap_checkout_unavailable' };
}

export async function syncSolarZapStripeEvent(db: ServiceClient, stripe: Stripe, event: Stripe.Event) {
  const eventBody = event.data.object;
  if (event.type === 'checkout.session.completed') {
    const session = eventBody as Stripe.Checkout.Session;
    const orgId = session.metadata?.org_id;
    if (!orgId || session.metadata?.flow !== FLOW) return false;
    const account = await loadAccount(db, orgId);
    if (!account.org) return false;
    return await completeCheckout(db, stripe, account, session, event);
  }

  let metadata: Stripe.Metadata | null | undefined;
  let subscriptionId: string | undefined;
  if (event.type === 'invoice.payment_succeeded' || event.type === 'invoice.payment_failed') {
    const invoice = eventBody as Stripe.Invoice;
    if (!invoice.amount_due) return false;
    metadata = invoice.subscription_details?.metadata;
    subscriptionId = stripeId(invoice.subscription);
  } else if (event.type.startsWith('customer.subscription.')) {
    const subscription = eventBody as Stripe.Subscription;
    metadata = subscription.metadata;
    subscriptionId = subscription.id;
  }
  const orgId = metadata?.org_id;
  if (!orgId || metadata?.flow !== FLOW || !subscriptionId) return false;
  const account = await loadAccount(db, orgId);
  if (!account.org || account.org.plan !== 'solarzap') return false;
  if (!account.org.stripe_subscription_id) throw new Error('solarzap_checkout_sync_pending');
  if (account.org.stripe_subscription_id !== subscriptionId) return false;

  // Read Stripe's current state instead of overwriting it with a delayed event snapshot.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  return await syncSubscription(db, account, subscription, event);
}
