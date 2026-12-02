import T from './template.js';
import { landingRuntime } from './landing-runtime.js';
const validSlug = (s) =>
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s || '') &&
  !['www', 'api', 'app', 'admin', 'mail', 'solarzap'].includes(s);
const text = (v) => String(v ?? '').trim();
const color = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : fallback);
const imgURL = (v) => {
  v = text(v);
  if (/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(v))
    return v;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' ||
      (u.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(u.hostname))
      ? u.href
      : '';
  } catch {
    return '';
  }
};
const empty = () => ({
  slug: '',
  years: '',
  projects: '',
  rating: '',
  reviewCount: '',
  photos: {
    hero: '',
    project1: '',
    project2: '',
    budget: '',
    installation: '',
    savings: '',
    about: '',
  },
  banks: Array.from({ length: 5 }, () => ({ name: '', logo: '' })),
  testimonials: ['', ''],
  bookingType: '',
});
const normalize = (d) => {
  const e = empty();
  return {
    ...e,
    ...d,
    photos: { ...e.photos, ...d?.photos },
    banks: e.banks.map((b, i) => ({ ...b, ...d?.banks?.[i] })),
    testimonials: e.testimonials.map((_, i) => text(d?.testimonials?.[i])),
  };
};
const safeJSON = (v) =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
function render(DOMParser, company, settings, options = {}) {
  const c = company || {},
    d = normalize(settings),
    mode = options.mode === 'live' ? 'live' : 'preview';
  if (
    mode === 'live' &&
    (!validSlug(d.slug) ||
      !text(c.name) ||
      !['lead', 'availability', 'booking'].every(
        (k) =>
          typeof options.endpoints?.[k] === 'string' &&
          /^\/(?!\/)[^\s]*$/.test(options.endpoints[k]),
      ))
  )
    throw Error(
      'Dados da empresa, subdomínio e endpoints reais são obrigatórios.',
    );
  const doc = new DOMParser().parseFromString(T.html, 'text/html'),
    $ = (s) => doc.querySelector(s),
    all = (s) => [...doc.querySelectorAll(s)],
    name = text(c.name) || 'Sua empresa solar';
  const set = (s, v) => {
    const el = $(s);
    if (el) el.textContent = v;
  };
  const remove = (s) => all(s).forEach((e) => e.remove());
  const image = (el, v, alt) => {
    const u = imgURL(v);
    if (!el || !u) return false;
    el.src = u;
    if (alt) el.alt = alt;
    return true;
  };
  doc.title = name + ' | Energia solar';
  doc.querySelector('meta[name="description"]').content =
    'Solicite seu orçamento de energia solar com ' + name + '.';
  all('.brand').forEach((el, i) => {
    el.setAttribute('aria-label', name);
    const logo = el.querySelector('img'),
      label = el.querySelector('span');
    if (image(logo, i ? c.logoLight || c.logo : c.logo, name)) {
      label?.remove();
    } else {
      logo?.remove();
      if (label) label.textContent = name;
      el.classList.add('text-brand');
    }
  });
  set('.footer-inner > span', '© ' + name + ' · Energia para o seu futuro.');
  const primary = color(c.primaryColor, '#0d2946'),
    secondary = color(c.secondaryColor, '#f95026');
  const mix = (a, b, w) =>
    '#' +
    [1, 3, 5]
      .map((i) =>
        Math.round(
          parseInt(a.slice(i, i + 2), 16) * (1 - w) +
            parseInt(b.slice(i, i + 2), 16) * w,
        )
          .toString(16)
          .padStart(2, '0'),
      )
      .join('');
  let css = $('#landing-css').textContent;
  const replacements = {
    '#0d2946': primary,
    '#f95026': secondary,
    '#f9512b': secondary,
    '#d83c16': mix(secondary, '#000000', 0.19),
    '#ff734c': mix(secondary, '#ffffff', 0.17),
    '#ff7049': mix(secondary, '#ffffff', 0.17),
    '#ff8058': mix(secondary, '#ffffff', 0.25),
    '#ff9c65': mix(secondary, '#ffffff', 0.32),
    '#fff2eb': mix(secondary, '#ffffff', 0.92),
    '#fff0eb': mix(secondary, '#ffffff', 0.92),
    '#ffe5d8': mix(secondary, '#ffffff', 0.84),
    '#081e33': mix(primary, '#000000', 0.3),
    '#091d30': mix(primary, '#000000', 0.26),
    '#0a2338': mix(primary, '#000000', 0.22),
    '#102e43': mix(primary, '#ffffff', 0.06),
    '#102d45': primary,
    '#173b53': mix(primary, '#ffffff', 0.1),
    '#17384f': mix(primary, '#ffffff', 0.08),
    '#102e40': mix(primary, '#000000', 0.1),
  };
  css = css.replace(/#[0-9a-f]{6}(?:[0-9a-f]{2})?\b/gi, (m) =>
    replacements[m.slice(0, 7).toLowerCase()]
      ? replacements[m.slice(0, 7).toLowerCase()] + m.slice(7)
      : m,
  );
  // Change the two background photos without replacing their gradients or positioning.
  for (const [key, slot] of [
    ['hero', 'hero'],
    ['monitoramento', 'about'],
  ]) {
    const old = T.assets?.[key],
      u = imgURL(d.photos[slot]);
    if (old && u)
      css = css
        .split(old)
        .join(u.replace(/["'()\\\n\r]/g, (ch) => encodeURIComponent(ch)));
  }
  $('#landing-css').textContent =
    css +
    `\n.text-brand span{font-size:17px;letter-spacing:-.02em;border:0;padding:0;white-space:normal}.brand img{width:auto;max-width:190px;max-height:52px;object-fit:contain}.footer-brand img{max-height:44px}.trustitems{justify-content:center;flex-wrap:wrap;gap:12px 36px}.trustitems:empty{display:none}.banks{display:flex!important;flex-wrap:wrap;justify-content:center}.banks .bank-slot{width:min(200px,45%);min-height:100px;background:white;border:1px solid #e2e8ed;border-radius:12px;display:grid;place-items:center;padding:18px;text-align:center}.banks .bank-slot img{width:100%;height:75px;object-fit:contain;aspect-ratio:auto;border-radius:0}.project-grid:has(.project:only-child){grid-template-columns:minmax(0,560px);justify-content:center}.project .review-body h3{min-height:0}.company-location{margin-top:15px;color:inherit}.about .company-differentials{margin-top:14px}.hero-review:empty{display:none}.hero-benefits:empty{display:none}.project-img:empty{display:none}@media(max-width:720px){.brand img{max-width:135px;max-height:42px}.text-brand span{font-size:13px}.banks .bank-slot{min-height:85px;padding:10px}.banks .bank-slot img{height:57px}}`;
  // Trust and hero content from company snapshot; no invented metrics or certification badges.
  const trust = $('.trustitems');
  trust.replaceChildren();
  function trustItem(icon, v) {
    if (!v) return;
    const el = doc.createElement('span'),
      i = doc.createElement('i');
    i.textContent = icon;
    el.append(i, ' ' + v);
    trust.append(el);
  }
  if (Number(d.years) > 0) trustItem('✦', d.years + ' anos de mercado');
  if (Number(d.projects) > 0)
    trustItem(
      '✓',
      Number(d.projects).toLocaleString('pt-BR') + ' projetos realizados',
    );
  if (Number(d.rating) > 0)
    trustItem(
      '★',
      Number(d.rating).toLocaleString('pt-BR', {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }) +
        ' no Google' +
        (Number(d.reviewCount) > 0
          ? ' · ' + d.reviewCount + ' avaliações'
          : ''),
    );
  if (text(c.region)) trustItem('⌖', text(c.region));
  if (!trust.children.length) remove('.trustbar');
  const hb = $('.hero-benefits'),
    oldItems = [...hb.children];
  const benefits = [
    text(c.guarantee),
    text(c.installationTime),
    text(c.differentials),
  ]
    .filter(Boolean)
    .slice(0, 3);
  hb.replaceChildren();
  benefits.forEach((v, i) => {
    const e = oldItems[i].cloneNode(true);
    [...e.childNodes]
      .filter((n) => n.nodeType === 3)
      .forEach((n) => n.remove());
    e.append(' ' + v);
    hb.append(e);
  });
  const reviews = Array.isArray(c.testimonials) ? c.testimonials : [];
  const selected = d.testimonials.map((id) =>
    reviews.find((r) => String(r.id) === id),
  );
  const projectEls = all('.project');
  projectEls.forEach((el, i) => {
    const r = selected[i];
    const u = imgURL(d.photos['project' + (i + 1)] || r?.projectPhoto);
    if (!r || !text(r.text) || !text(r.name)) {
      el.remove();
      return;
    }
    const p = el.querySelector('.project-img');
    if (!image(p.querySelector('img'), u, 'Projeto de ' + r.name)) p.remove();
    el.querySelector('h3').textContent =
      text(r.title) || 'Depoimento de ' + text(r.name);
    el.querySelector('.review-body p').textContent = text(r.text);
    el.querySelector('.review-person b').textContent = text(r.name);
    el.querySelector('.avatar').textContent = text(r.name)
      .slice(0, 1)
      .toUpperCase();
    const stars = el.querySelector('.stars');
    if (Number(r.rating) > 0 && Number(r.rating) <= 5) {
      stars.textContent =
        '★'.repeat(Math.round(Number(r.rating))) +
        ' ' +
        Number(r.rating).toLocaleString('pt-BR', { minimumFractionDigits: 1 });
    } else stars.remove();
    if (text(r.source).toLowerCase() !== 'google')
      el.querySelector('.google')?.remove();
  });
  const first = selected.find((r) => r && text(r.text) && text(r.name));
  if (first) {
    const hero = $('.hero-review');
    hero.querySelector('p').textContent =
      text(first.title) ||
      text(first.text).slice(0, 160) +
        (text(first.text).length > 160 ? '…' : '');
    hero.querySelector('.review-source').textContent =
      text(first.name) + (text(first.source) ? ' · ' + text(first.source) : '');
    const stars = hero.querySelector('.stars');
    if (Number(first.rating) > 0 && Number(first.rating) <= 5)
      stars.textContent =
        '★'.repeat(Math.round(Number(first.rating))) +
        ' ' +
        Number(first.rating).toLocaleString('pt-BR', {
          minimumFractionDigits: 1,
        });
    else stars.remove();
    if (text(first.source).toLowerCase() !== 'google')
      hero.querySelector('.google-mark')?.remove();
  } else remove('.hero-review');
  if (!$('.project-grid').children.length) {
    remove('.projects');
    remove('.navlinks a[href="#projetos"]');
  } else
    set(
      '.projects .section-head p',
      'Conheça experiências de clientes da ' + name + '.',
    );
  const bankBox = $('.banks');
  bankBox.replaceChildren();
  d.banks.forEach((b) => {
    if (!text(b.name)) return;
    const el = doc.createElement('div');
    el.className = 'bank-slot';
    const im = doc.createElement('img');
    if (image(im, b.logo, b.name)) el.append(im);
    else el.textContent = text(b.name);
    bankBox.append(el);
  });
  if (c.acceptsFinancing === false) remove('.finance');
  else if (!bankBox.children.length) bankBox.remove();
  all('.step-photo img').forEach((el, i) =>
    image(el, d.photos[['budget', 'installation', 'savings'][i]], el.alt),
  );
  if (text(c.installationProcess))
    set(
      '.process-step:nth-child(2) .step-description p',
      text(c.installationProcess),
    );
  if (text(c.support))
    set('.process-step:nth-child(3) .step-description p', text(c.support));
  set(
    '.about p',
    text(c.description) ||
      name + ' oferece soluções de energia solar para casas e empresas.',
  );
  if (text(c.region)) {
    const p = doc.createElement('p');
    p.className = 'company-location';
    p.textContent = 'Atendimento: ' + text(c.region);
    $('.about p').after(p);
  }
  if (text(c.differentials)) {
    const p = doc.createElement('p');
    p.className = 'company-differentials';
    p.textContent = text(c.differentials);
    $('.about p').after(p);
  }
  const faq = all('.faq-list details p');
  if (c.acceptsFinancing === false)
    faq[0].textContent =
      text(c.paymentPolicy) ||
      'Solicite uma proposta personalizada para conhecer as condições de pagamento.';
  else if (text(c.paymentPolicy)) faq[0].textContent = text(c.paymentPolicy);
  faq[2].textContent =
    [text(c.guarantee), text(c.support)].filter(Boolean).join(' ') ||
    'Nossa equipe pode orientar você sobre as garantias dos equipamentos e o suporte.';
  for (const item of c.faq || []) {
    if (!text(item.question) || !text(item.response)) continue;
    const details = doc.createElement('details'),
      summary = doc.createElement('summary'),
      answer = doc.createElement('p');
    summary.textContent = text(item.question);
    answer.textContent = text(item.response);
    details.append(summary, answer);
    $('.faq-list').append(details);
  }
  if (text(c.businessHours) || text(c.phone)) {
    const p = doc.createElement('p');
    p.className = 'company-location';
    p.textContent = [text(c.businessHours), text(c.phone)]
      .filter(Boolean)
      .join(' ? ');
    $('.about p').after(p);
  }
  const booking = c.booking || {},
    kind = booking.type || 'call';
  const bp = all('.booking-info > p');
  bp[0].classList.add('booking-duration');
  bp[1].classList.add('booking-channel');
  if (booking.enabled?.length > 1) {
    const select = doc.createElement('select');
    select.id = 'booking-type';
    select.setAttribute('aria-label', 'Tipo de atendimento');
    select.className = 'time-slot';
    for (const [value, label] of [
      ['call', 'Liga??o'],
      ['visit', 'Visita técnica'],
    ]) {
      const option = doc.createElement('option');
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    $('.booking-info h2').after(select);
  }
  set(
    '.time-pane .secure',
    'Horários no fuso ' +
      (booking.timezone || 'America/Sao_Paulo').replace(
        'America/Sao_Paulo',
        'de Bras?lia',
      ) +
      '.',
  );
  if (mode === 'live')
    set(
      '#privacy-dialog p',
      'Os dados informados neste formulário são utilizados por ' +
        name +
        ' para atender sua solicitação de orçamento e agendamento.',
    );
  const runtime = {
    mode,
    company: name,
    slug: d.slug || 'preview',
    booking: { ...booking, type: kind },
    freeVisit: c.freeVisit,
    visitPolicy: c.visitPolicy,
    endpoints: mode === 'live' ? options.endpoints : {},
  };
  const conf = doc.createElement('script');
  conf.textContent = 'window.SolarZapLandingRuntime=' + safeJSON(runtime) + ';';
  doc.body.append(conf);
  const sc = doc.createElement('script');
  sc.textContent = '(' + landingRuntime.toString() + ')();';
  doc.body.append(sc);
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}
export { empty, normalize, render, validSlug };
