import { createClient } from 'npm:@supabase/supabase-js@2';
import { applyLeadAttribution } from '../_shared/trackingAttribution.ts';
import { DOMParser } from 'npm:linkedom@0.18.12';
import { getThemeById } from '../_shared/proposalColorThemes.ts';
import {
  generateAvailableSlotsForType,
  getZonedDateParts,
  normalizeAppointmentWindowConfig,
  zonedDateTimeToUtc,
} from '../_shared/appointmentScheduling.ts';
import { render } from './renderer.js';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});
const domain = 'solarzap.com.br';
const pages = 'tenant_landing_pages';
const intakes = 'tenant_landing_intakes';
const links = 'tenant_landing_links';
const assetBucket = 'landing-assets';
const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reserved = new Set('www api app admin adm crm mail solarzap autodiscover autoconfig cpanel webmail ftp ns1 ns2'.split(' '));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const photoKeys = ['hero', 'project1', 'project2', 'budget', 'installation', 'savings', 'about'];
const modes = ['call', 'visit'] as const;
const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const duration = 30;
const endpoints = { lead: '/api/landing/lead', availability: '/api/landing/availability', booking: '/api/landing/booking' };

type Mode = typeof modes[number];
type Draft = ReturnType<typeof cleanDraft>;
type Policies = Awaited<ReturnType<typeof schedulePolicies>>;

class ClientError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const str = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const validSlug = (value: string) => slugPattern.test(value) && !reserved.has(value);
const unwrap = <T>(result: { data: T; error: unknown }): T => {
  if (result.error) throw result.error;
  return result.data;
};
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers });
}

async function body(req: Request) {
  const reader = req.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let raw = '';
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 12_000) {
      await reader.cancel();
      throw new ClientError('Solicitação muito grande.', 413);
    }
    raw += decoder.decode(value, { stream: true });
  }
  try { return record(JSON.parse(raw + decoder.decode())); }
  catch { throw new ClientError('Solicitação inválida.'); }
}

function cleanDraft(value: unknown, org: string) {
  const raw = record(value);
  const slug = str(raw.slug, 64).toLowerCase();
  if (slug && !validSlug(slug)) throw new ClientError('Escolha um subdomínio válido e disponível.');
  const number = (input: unknown, max: number, integer = true) => {
    if (input === '' || input == null) return '';
    const value = typeof input === 'number' || typeof input === 'string' ? Number(input) : NaN;
    if (!Number.isFinite(value) || value < 0 || value > max || (integer && !Number.isInteger(value))) {
      throw new ClientError('Confira os números informados.');
    }
    return String(value);
  };
  const asset = (input: unknown) => {
    const path = str(input, 150);
    if (!path) return '';
    const [folder, file, extra] = path.split('/');
    if (folder !== org || extra !== undefined || !file || !/^[a-f0-9-]{36}\.(jpg|png|webp|gif)$/.test(file)) {
      throw new ClientError('Imagem inválida.');
    }
    return path;
  };
  const photos = record(raw.photos);
  const banks = Array.isArray(raw.banks) ? raw.banks : [];
  const testimonials = Array.isArray(raw.testimonials) ? raw.testimonials : [];
  const selected = [0, 1].map(i => str(testimonials[i], 37));
  if (selected.some(id => id && !uuid.test(id)) || (selected[0] && selected[0] === selected[1])) {
    throw new ClientError('Selecione depoimentos diferentes da sua empresa.');
  }
  return {
    slug, years: number(raw.years, 200), projects: number(raw.projects, 10_000_000),
    rating: number(raw.rating, 5, false), reviewCount: number(raw.reviewCount, 10_000_000),
    photos: Object.fromEntries(photoKeys.map(key => [key, asset(photos[key])])),
    banks: Array.from({ length: 5 }, (_, i) => {
      const bank = record(banks[i]);
      return { name: str(bank.name, 100), logo: asset(bank.logo) };
    }),
    testimonials: selected,
  };
}

async function companyData(org: string) {
  const [organization, profile, testimonials, faq] = await Promise.all([
    db.from('organizations').select('name').eq('id', org).single().then(unwrap),
    db.from('company_profile').select(
      'company_name,elevator_pitch,service_area_summary,differentials,warranty_info,installation_process,payment_policy_summary,payment_options,supports_financing,technical_visit_is_free,technical_visit_fee_notes,business_hours_text,public_whatsapp,public_phone,proposal_logo_url,proposal_theme,proposal_secondary_color',
    ).eq('org_id', org).maybeSingle().then(unwrap),
    db.from('testimonials').select('id,display_name,quote_short,type,media_url').eq('org_id', org)
      .order('created_at', { ascending: false }).then(unwrap),
    db.from('objection_responses').select('question,response').eq('org_id', org)
      .order('priority').then(unwrap),
  ]);
  return {
    name: profile?.company_name || organization?.name,
    description: profile?.elevator_pitch,
    region: profile?.service_area_summary,
    differentials: profile?.differentials,
    guarantee: profile?.warranty_info,
    installationProcess: profile?.installation_process,
    paymentPolicy: profile?.payment_policy_summary || profile?.payment_options,
    acceptsFinancing: profile?.supports_financing,
    freeVisit: profile?.technical_visit_is_free,
    visitPolicy: profile?.technical_visit_fee_notes,
    businessHours: profile?.business_hours_text,
    phone: profile?.public_whatsapp || profile?.public_phone,
    logo: profile?.proposal_logo_url,
    primaryColor: profile?.proposal_theme ? getThemeById(profile.proposal_theme).swatch : undefined,
    secondaryColor: profile?.proposal_secondary_color,
    testimonials: (testimonials ?? []).map(row => ({
      id: row.id, name: row.display_name, text: row.quote_short,
      projectPhoto: row.type === 'image' ? row.media_url : undefined,
    })),
    faq: faq ?? [],
  };
}

async function schedulePolicies(org: string) {
  const settings = unwrap(await db.from('ai_settings').select(
    'timezone,appointment_window_config,auto_schedule_call_enabled,auto_schedule_visit_enabled,auto_schedule_call_min_days,auto_schedule_visit_min_days,auto_schedule_call_assign_to_user_id,auto_schedule_visit_assign_to_user_id',
  ).eq('org_id', org).maybeSingle());
  let timezone = settings?.timezone || 'America/Sao_Paulo';
  try { new Intl.DateTimeFormat('pt-BR', { timeZone: timezone }); }
  catch { timezone = 'America/Sao_Paulo'; }
  const windows = normalizeAppointmentWindowConfig(settings?.appointment_window_config);
  return {
    timezone,
    call: { rule: windows.call, enabled: settings?.auto_schedule_call_enabled !== false,
      minDays: settings?.auto_schedule_call_min_days ?? 0, assignee: settings?.auto_schedule_call_assign_to_user_id },
    visit: { rule: windows.visit, enabled: settings?.auto_schedule_visit_enabled !== false,
      minDays: settings?.auto_schedule_visit_min_days ?? 0, assignee: settings?.auto_schedule_visit_assign_to_user_id },
  };
}

function displayBooking(policy: Policies) {
  const enabled = modes.filter(kind => policy[kind].enabled);
  const options = Object.fromEntries(enabled.map(kind => {
    const { rule, minDays } = policy[kind];
    return [kind, { ...rule, days: rule.days.map(day => weekdays.indexOf(day)), minDays, duration }];
  }));
  return { timezone: policy.timezone, type: enabled[0], enabled, ...options, ...options[enabled[0]] };
}

async function imageUrls(draft: Draft, requireAll = false) {
  const paths = [...new Set([...Object.values(draft.photos), ...draft.banks.map(bank => bank.logo)].filter(Boolean))];
  const signed = paths.length ? unwrap(await db.storage.from(assetBucket).createSignedUrls(paths, 3600)) : [];
  const urls = new Map(signed?.map(asset => [asset.path, asset.signedUrl]));
  if (requireAll && paths.some(path => !urls.get(path))) throw new ClientError('Reenvie as imagens que não estão disponíveis.');
  return {
    ...draft,
    photos: Object.fromEntries(Object.entries(draft.photos).map(([key, path]) => [key, urls.get(path) || ''])),
    banks: draft.banks.map(bank => ({ ...bank, logo: urls.get(bank.logo) || '' })),
  };
}

function html(company: Record<string, unknown>, draft: Awaited<ReturnType<typeof imageUrls>>, policy: Policies, live: boolean) {
  return render(DOMParser, { ...company, booking: displayBooking(policy) }, draft,
    live ? { mode: 'live', endpoints } : { mode: 'preview' });
}

async function admin(req: Request) {
  const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) throw new ClientError('Entre na sua conta para continuar.', 401);
  const { data: session, error } = await db.auth.getUser(token);
  if (error || !session.user) throw new ClientError('Sessão inválida.', 401);
  const input = await body(req);
  const org = str(input.orgId, 37);
  if (!uuid.test(org)) throw new ClientError('Organização inválida.');
  const membership = unwrap(await db.from('organization_members').select('role')
    .eq('org_id', org).eq('user_id', session.user.id).maybeSingle());
  if (!membership || !['owner', 'admin'].includes(membership.role)) throw new ClientError('Acesso restrito.', 403);

  const action = input.action;
  if (action === 'unpublish') {
    unwrap(await db.from(pages).update({ published_slug: null, published_company: null, published_draft: null }).eq('org_id', org));
    return json({ url: null });
  }
  if (action === 'load') {
    const [page, company] = await Promise.all([
      db.from(pages).select('draft,published_slug').eq('org_id', org).maybeSingle().then(unwrap),
      companyData(org),
    ]);
    const draft = cleanDraft(page?.draft, org);
    return json({ draft, images: await imageUrls(draft), name: company.name, testimonials: company.testimonials,
      url: page?.published_slug ? `https://${page.published_slug}.${domain}` : null });
  }
  if (action !== 'save' && action !== 'preview' && action !== 'publish') throw new ClientError('Ação inválida.');
  const draft = cleanDraft(input.draft, org);
  if (action === 'save') {
    unwrap(await db.from(pages).upsert({ org_id: org, draft }));
    return json({ saved: true });
  }
  const [company, policy, images] = await Promise.all([companyData(org), schedulePolicies(org), imageUrls(draft, true)]);
  const found = new Set(company.testimonials.map(row => row.id));
  if (draft.testimonials.some(id => id && !found.has(id))) throw new ClientError('Atualize a seleção de depoimentos.');
  company.testimonials = company.testimonials.filter(row => draft.testimonials.includes(row.id));
  if (action === 'preview') return json({ html: html(company, images, policy, false) });

  if (!draft.slug || !company.name?.trim()) throw new ClientError('Informe o subdomínio e o nome da empresa.');
  html(company, images, policy, true);
  if (unwrap(await db.from(links).select('slug').eq('slug', draft.slug).maybeSingle())) {
    throw new ClientError('Este subdomínio já está em uso.', 409);
  }
  const url = `https://${draft.slug}.${domain}`;
  const probe = await fetch(url + '/.well-known/solarzap-landing', {
    redirect: 'error', signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  if (!probe?.ok || (await probe.text()) !== draft.slug + '.' + domain) {
    throw new ClientError('O subdomínio ainda não está atendido pela VPS com HTTPS.', 503);
  }
  const publish = await db.from(pages).upsert({
    org_id: org, draft, published_slug: draft.slug, published_company: company, published_draft: draft,
  });
  if (publish.error?.code === '23505') throw new ClientError('Este subdomínio já está em uso.', 409);
  unwrap(publish);
  return json({ url });
}

// Entrada do ARKANO: liga um site hospedado lá a uma empresa daqui. Só com a chave compartilhada.
async function bridge(req: Request) {
  const key = Deno.env.get('ARKANO_BRIDGE_KEY') || '';
  const sent = req.headers.get('x-arkano-key') || '';
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(key), digest(sent)]);
  if (key.length < 32 || a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0)) throw new ClientError('Acesso negado.', 401);
  const input = await body(req);
  if (input.action === 'orgs') {
    const [orgs, linked] = await Promise.all([
      db.from('organizations').select('id,name').order('name').then(unwrap),
      db.from(links).select('slug,org_id').then(unwrap),
    ]);
    return json({ orgs, links: linked });
  }
  // Leitura comercial de uma empresa para a agência: sem nome, telefone nem conversa.
  if (input.action === 'commercial') {
    const org = str(input.orgId, 37);
    const since = Date.parse(str(input.since, 40));
    const after = Number(input.after ?? 0);
    if (!uuid.test(org) || !Number.isFinite(since) || !Number.isSafeInteger(after) || after < 0) throw new ClientError('Consulta inválida.');
    const [company, leads] = await Promise.all([
      db.from('organizations').select('id,name').eq('id', org).maybeSingle().then(unwrap),
      db.rpc('arkano_agency_feed', { p_org: org, p_since: new Date(since).toISOString(), p_after: after, p_limit: 500 }).then(unwrap),
    ]);
    if (!company) throw new ClientError('Empresa não encontrada no SolarZap.', 404);
    const rows = leads as { id: number }[];
    return json({ org: company, leads: rows, next: rows.length === 500 ? rows[499].id : null });
  }
  const slug = str(input.slug, 64).toLowerCase();
  if (!validSlug(slug)) throw new ClientError('Endereço inválido.');
  if (input.action === 'disconnect') {
    unwrap(await db.from(links).delete().eq('slug', slug));
    return json({ connected: false });
  }
  if (input.action !== 'connect') throw new ClientError('Ação inválida.');
  const org = str(input.orgId, 37);
  if (!uuid.test(org)) throw new ClientError('Empresa inválida.');
  const [company, page, members] = await Promise.all([
    db.from('organizations').select('id,name').eq('id', org).maybeSingle().then(unwrap),
    db.from(pages).select('org_id').eq('published_slug', slug).maybeSingle().then(unwrap),
    db.from('organization_members').select('user_id').eq('org_id', org).in('role', ['owner', 'admin']).limit(1).then(unwrap),
  ]);
  if (!company) throw new ClientError('Empresa não encontrada no SolarZap.', 404);
  if (page) throw new ClientError('Este endereço já é de uma página publicada no SolarZap.', 409);
  if (!members?.length) throw new ClientError('A empresa ainda não tem um administrador no SolarZap.', 409);
  // Trocar de empresa exige desconectar antes: um site nunca muda de dono por engano.
  const current = unwrap(await db.from(links).select('org_id').eq('slug', slug).maybeSingle());
  if (current && current.org_id !== org) throw new ClientError('Este site já está ligado a outra empresa.', 409);
  if (!current) unwrap(await db.from(links).insert({ slug, org_id: org }));
  const test = await db.rpc('test_tenant_landing_link', { p_org: org, p_slug: slug, p_user: members[0].user_id });
  if (test.error || test.data !== true) {
    if (test.error) console.error('tenant-landing link test', test.error.message);
    if (!current) unwrap(await db.from(links).delete().eq('slug', slug));
    throw new ClientError('O contato de teste não chegou à empresa. O site continua em demonstração.', 409);
  }
  return json({ connected: true, org: company, agenda: displayBooking(await schedulePolicies(org)).enabled.length > 0 });
}

async function siteConfig(org: string | undefined) {
  if (!org) return json({ connected: false });
  const [policy, profile] = await Promise.all([
    schedulePolicies(org),
    db.from('company_profile').select('technical_visit_is_free,technical_visit_fee_notes').eq('org_id', org).maybeSingle().then(unwrap),
  ]);
  return json({ connected: true, booking: displayBooking(policy),
    freeVisit: profile?.technical_visit_is_free, visitPolicy: profile?.technical_visit_fee_notes });
}

async function consumeLimit(org: string) {
  const result = unwrap(await db.rpc('tracking_consume_webhook_rate_limit', { p_org_id: org }));
  if (!result?.[0]?.allowed) throw new ClientError('Tente novamente em instantes.', 429);
}

async function capture(org: string, slug: string, input: Record<string, unknown>) {
  const token = str(input.submissionId, 37);
  const phone = str(input.phone, 32).replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  const name = str(input.name, 120);
  const location = str(input.location, 250);
  const type = str(input.type, 40);
  const roof = str(input.roof, 80);
  const timing = str(input.timing, 100);
  const bill = Number(input.bill);
  if (!uuid.test(token) || !/^[1-9]\d(?:9\d{8}|[2-5]\d{7})$/.test(phone) ||
    name.length < 2 || location.length < 3 || !['Minha casa', 'Minha empresa'].includes(type) ||
    !roof || !timing || !Number.isFinite(bill) || bill < 200 || bill > 2500) {
    throw new ClientError('Confira os dados do formulário.');
  }
  await consumeLimit(org);
  const members = unwrap(await db.from('organization_members').select('user_id,role').eq('org_id', org)
    .in('role', ['owner', 'admin']).order('created_at').order('user_id'));
  const user = members?.find(member => member.role === 'owner')?.user_id || members?.[0]?.user_id;
  if (!user) throw new Error('Organization missing owner or admin');
  const utm = Object.fromEntries(Object.entries(record(input.utm))
    .filter(([key]) => /^(utm_[a-z_]{1,32}|gclid|fbclid)$/.test(key))
    .slice(0, 16).map(([key, value]) => [key, str(value, 300)]));
  const money = bill.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
  const billRange = bill < 300 ? 'Menos de R$ 300' : bill >= 2500 ? 'R$ 2.500 ou mais' : money;
  const leadId = unwrap(await db.rpc('capture_tenant_landing_lead', {
    p_org: org, p_slug: slug, p_token: token, p_user: user, p_phone: `+55${phone}`, p_name: name,
    p_details: { type, bill, billRange, roof, timing, location, name, phone: `+55${phone}`, utm },
  }));
  if (!leadId) throw new ClientError('Página indisponível.', 404);
  // O link marcado do anúncio vira atribuição do lead; falhar aqui nunca perde o contato.
  if (Object.values(utm).some(Boolean)) {
    try {
      const intake = unwrap(await db.from(intakes).select('lead_id').eq('org_id', org).eq('token', token).maybeSingle());
      if (intake) await applyLeadAttribution(db, { ...utm, orgId: org, leadId: Number(intake.lead_id), user_phone: `+55${phone}` });
    } catch (error) {
      console.warn('tenant-landing attribution', error instanceof Error ? error.message : 'failed');
    }
  }
  return json({ leadId });
}

async function booking(org: string, slug: string, action: string, input: Record<string, unknown>) {
  const token = str(input.leadId, 37);
  const date = str(input.date, 11);
  const time = str(input.time, 6);
  const kind = input.type === 'visit' ? 'visit' : input.type === 'call' ? 'call' : null;
  const utcDate = new Date(date + 'T00:00:00Z');
  if (!uuid.test(token) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+utcDate) ||
    utcDate.toISOString().slice(0, 10) !== date || !kind ||
    (action === 'booking' && !/^\d{2}:\d{2}$/.test(time))) throw new ClientError('Data ou solicitação inválida.');

  const intake = unwrap(await db.from(intakes).select('lead_id,appointment_id').eq('org_id', org)
    .eq('token', token).gte('created_at', new Date(Date.now() - 86_400_000).toISOString()).maybeSingle());
  if (!intake) throw new ClientError('Envie o formulário para agendar.', 404);
  if (intake.appointment_id) return json(action === 'booking' ? { bookingId: intake.appointment_id } : { slots: [] });

  const [policy, lead] = await Promise.all([
    schedulePolicies(org),
    db.from('leads').select('user_id,assigned_to_user_id').eq('org_id', org).eq('id', intake.lead_id).single().then(unwrap),
  ]);
  const { rule, minDays, assignee, enabled } = policy[kind];
  const responsible = assignee || lead?.assigned_to_user_id || lead?.user_id;
  const member = responsible && unwrap(await db.from('organization_members').select('user_id')
    .eq('org_id', org).eq('user_id', responsible).maybeSingle());
  const now = new Date();
  const local = getZonedDateParts(now, policy.timezone);
  const offset = (+utcDate - Date.UTC(local.year, local.month - 1, local.day)) / 86_400_000;
  if (!enabled || !member || offset < minDays || offset > 60) {
    if (action === 'availability') return json({ slots: [] });
    throw new ClientError('Horário indisponível.', 409);
  }
  const [year, month, day] = date.split('-').map(Number);
  const startDay = zonedDateTimeToUtc(year, month, day, 0, 0, 0, policy.timezone);
  const next = new Date(+utcDate + 86_400_000);
  const endDay = zonedDateTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, policy.timezone);
  const appointments = unwrap(await db.from('appointments').select('start_at,end_at')
    .eq('org_id', org).eq('user_id', responsible as string).in('status', ['scheduled', 'confirmed'])
    .lt('start_at', endDay.toISOString()).gt('end_at', startDay.toISOString()));
  const available = generateAvailableSlotsForType({
    now, timeZone: policy.timezone, windowRule: rule, minLeadDays: offset, lookaheadDays: offset,
    slotMinutes: duration, limit: 48,
    busyRanges: (appointments ?? []).map(row => ({ startMs: Date.parse(row.start_at), endMs: Date.parse(row.end_at) })),
  });
  const label = (iso: string) => {
    const { hour, minute } = getZonedDateParts(new Date(iso), policy.timezone);
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  };
  if (action === 'availability') return json({ slots: available.map(label) });

  const start = available.find(iso => label(iso) === time);
  if (!start) throw new ClientError('Horário indisponível.', 409);
  await consumeLimit(org);
  const bookingId = unwrap(await db.rpc('book_tenant_landing_appointment', {
    p_org: org, p_slug: slug, p_token: token, p_user: responsible, p_type: kind,
    p_start: start, p_end: new Date(Date.parse(start) + duration * 60_000).toISOString(),
  }));
  if (!bookingId) throw new ClientError('Horário indisponível.', 409);
  return json({ bookingId });
}

async function handle(req: Request) {
  const url = new URL(req.url);
  const route = url.pathname.split('/tenant-landing')[1]?.replace(/\/$/, '') ?? '';
  if (!route && req.method === 'POST') return admin(req);
  if (route === '/bridge' && req.method === 'POST') return bridge(req);
  if (!route.startsWith('/public')) throw new ClientError('Rota indisponível.', 404);
  const host = req.headers.get('x-solarzap-landing-host')?.toLowerCase() || '';
  const slug = host.endsWith('.' + domain) ? host.slice(0, -domain.length - 1) : '';
  if (!validSlug(slug)) throw new ClientError('Página indisponível.', 404);
  if (route === '/public/probe' && req.method === 'GET') return new Response(host, { headers });
  const page = unwrap(await db.from(pages).select('org_id,published_company,published_draft')
    .eq('published_slug', slug).maybeSingle());
  const link = page ? null : unwrap(await db.from(links).select('org_id').eq('slug', slug).maybeSingle());
  const org = page?.org_id ?? link?.org_id;
  if (page && route === '/public' && ['GET', 'HEAD'].includes(req.method)) {
    const [policy, images] = await Promise.all([schedulePolicies(org), imageUrls(page.published_draft)]);
    return new Response(req.method === 'HEAD' ? null : html(page.published_company, images, policy, true), {
      headers: {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    });
  }
  if (!org && route !== '/public/availability') throw new ClientError('Página indisponível.', 404);
  if (req.method !== 'POST' || !['/public/lead', '/public/availability', '/public/booking'].includes(route)) {
    throw new ClientError('Rota indisponível.', 404);
  }
  const origin = req.headers.get('origin');
  if (origin && origin !== `https://${host}`) throw new ClientError('Origem inválida.', 403);
  const input = await body(req);
  // O site do ARKANO pergunta aqui se já foi ligado a uma empresa e quais dias ela atende.
  if (route === '/public/availability' && input.config === true) return siteConfig(org);
  if (!org) throw new ClientError('Página indisponível.', 404);
  return route === '/public/lead' ? capture(org, slug, input) : booking(org, slug, route.slice(8), input);
}

Deno.serve(async req => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
  const isAdmin = new URL(req.url).pathname.replace(/\/$/, '').endsWith('/tenant-landing');
  if (req.method === 'OPTIONS' && isAdmin) return new Response(null, { headers: cors });
  let response: Response;
  try { response = await handle(req); }
  catch (error) {
    if (error instanceof ClientError) response = json({ error: error.message }, error.status);
    else {
      console.error('tenant-landing failure', record(error).code || (error instanceof Error ? error.name : 'unknown'));
      response = json({ error: 'Não foi possível concluir a solicitação.' }, 500);
    }
  }
  if (isAdmin) for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
  return response;
});
