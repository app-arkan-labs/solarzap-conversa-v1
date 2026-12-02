export function landingRuntime() {
  'use strict';
  const $ = (id) => document.getElementById(id),
    money = (v) =>
      Number(v).toLocaleString('pt-BR', {
        style: 'currency',
        currency: 'BRL',
        maximumFractionDigits: 0,
      });
  const runtime = window.SolarZapLandingRuntime;
  const lead = {
    type: '',
    bill: 300,
    billRange: 'R$ 300',
    roof: '',
    timing: '',
    location: '',
    name: '',
    phone: '',
    leadId: history.state?.leadId,
  };
  let step = 0,
    selectedDay = null,
    selectedTime = null,
    calendar = new Date(),
    submissionId = null,
    bookingPending = false,
    confirmed = false;
  let kind = runtime.booking.type;
  const bookingRule = () => runtime.booking[kind] || runtime.booking;
  const roofs = [
    ['Telha cerâmica', 'M3 13 12 5l9 8M5 13h14v6H5zM7 12l5-4 5 4M9 13v6m6-6v6'],
    [
      'Fibrocimento',
      'M3 9l18-4v11l-18 4zM3 12l18-4M3 16l18-4M7 8v11m5-12v11m5-12v11',
    ],
    ['Telha metálica', 'M3 8l18-4v12l-18 4zM7 7v12m5-13v12m5-13v12M3 16l18-4'],
    ['Laje', 'M3 10l9-5 9 5-9 5zM3 10v5l9 5 9-5v-5M12 15v5'],
    ['Outro / Não sei informar', 'M9 8a3 3 0 0 1 6 0c0 2-3 2-3 5m0 4h.01'],
  ];
  const types = ['Minha casa', 'Minha empresa'],
    timings = [
      'O mais rápido possível',
      'Dentro de 1 a 3 meses',
      'Dentro de 4 a 6 meses',
      'Ainda estou apenas pesquisando',
    ];
  const escapeHTML = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c],
    );
  function billText(v) {
    return v < 300
      ? 'Menos de R$ 300'
      : v >= 2500
        ? 'R$ 2.500 ou mais'
        : money(v);
  }
  function render() {
    const q = $('question');
    $('step-label').textContent = `ETAPA ${step + 1} DE 6`;
    $('percent').textContent = `${Math.round(((step + 1) * 100) / 6)}%`;
    $('progress-fill').style.width = `${Math.round(((step + 1) * 100) / 6)}%`;
    $('back').hidden = step === 0;
    $('next').hidden = step === 0 || step === 2 || step === 3;
    $('next').innerHTML =
      step === 5
        ? 'Receber meu orçamento <span>→</span>'
        : 'Continuar <span>→</span>';
    $('form-error').textContent = '';
    let body = '';
    if (step === 0) {
      body = `<h3>Onde será a instalação?</h3><div class="type-grid">${types.map((v, i) => `<button type="button" class="choice ${lead.type === v ? 'selected' : ''}" data-type="${v}" aria-pressed="${lead.type === v}"><span class="choice-icon">${i ? `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M9 7h1m4 0h1M9 11h1m4 0h1M9 15h1m4 0h1M10 21v-3h4v3"/></svg>` : `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5V21H3Z"/><path d="M9 21v-7h6v7"/></svg>`}</span><strong>${v}</strong><span class="choice-arrow">→</span></button>`).join('')}</div><p class="choice-help">Selecione uma opção para continuar.</p>`;
    }
    if (step === 1) {
      body = `<h3>Qual o valor médio da sua conta de energia?</h3><p class="form-range-val" id="form-range-val">${escapeHTML(lead.billRange || billText(lead.bill))}</p><input type="range" min="200" max="2500" step="50" value="${Math.max(200, Math.min(2500, lead.bill))}" id="form-range" aria-label="Valor médio da conta de energia"><div class="range-ends"><span>Até R$ 300</span><span>R$ 2.500+</span></div>`;
    }
    if (step === 2) {
      body = `<h3>Qual é o tipo de telhado do imóvel?</h3><div class="roof-grid">${roofs.map(([v, path]) => `<button type="button" class="choice roof-choice ${lead.roof === v ? 'selected' : ''}" data-roof="${v}" aria-pressed="${lead.roof === v}"><span class="choice-icon"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg></span><strong>${v}</strong><span class="choice-arrow">→</span></button>`).join('')}</div><p class="choice-help">Selecione uma opção para continuar.</p>`;
    }
    if (step === 3) {
      body = `<h3>Em quanto tempo você pretende instalar energia solar?</h3><div class="choices">${timings.map((v) => `<button type="button" class="choice ${lead.timing === v ? 'selected' : ''}" data-timing="${v}" aria-pressed="${lead.timing === v}">${v}<span class="choice-arrow">→</span></button>`).join('')}</div>`;
    }
    if (step === 4) {
      body = `<h3>Em que bairro está a propriedade?</h3><div class="field"><label for="location">Bairro e cidade</label><input id="location" autocomplete="address-level2" placeholder="Ex.: Centro, Marília - SP" value="${escapeHTML(lead.location)}" required></div>`;
    }
    if (step === 5) {
      body = `<h3>Para onde devemos enviar seu orçamento?</h3><div class="field"><label for="name">Nome</label><input id="name" autocomplete="name" placeholder="Seu nome" value="${escapeHTML(lead.name)}" required></div><div class="field"><label for="phone">WhatsApp</label><input id="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(00) 00000-0000" value="${escapeHTML(lead.phone)}" required></div>`;
    }
    q.innerHTML = `<div class="question-inner">${body}</div>`;
    $('lead-form').classList.toggle(
      'auto-step',
      step === 0 || step === 2 || step === 3,
    );
    $('lead-form').dataset.step = step + 1;
    q.querySelectorAll('[data-type],[data-roof],[data-timing]').forEach((b) =>
      b.addEventListener('click', () => {
        if (b.dataset.type) lead.type = b.dataset.type;
        else if (b.dataset.roof) lead.roof = b.dataset.roof;
        else lead.timing = b.dataset.timing;
        step++;
        render();
      }),
    );
    if ($('form-range')) paintRange($('form-range'));
    if ($('form-range'))
      $('form-range').addEventListener('input', (e) => {
        lead.bill = +e.target.value;
        lead.billRange = billText(lead.bill);
        $('form-range-val').textContent = lead.billRange;
        paintRange(e.target);
      });
    if ($('location'))
      $('location').addEventListener(
        'input',
        (e) => (lead.location = e.target.value),
      );
    if ($('name'))
      $('name').addEventListener('input', (e) => (lead.name = e.target.value));
    if ($('phone'))
      $('phone').addEventListener('input', (e) => {
        const d = e.target.value.replace(/\D/g, '').slice(0, 11);
        e.target.value =
          d.length > 7
            ? `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`
            : d.length > 2
              ? `(${d.slice(0, 2)}) ${d.slice(2)}`
              : d;
        lead.phone = e.target.value;
      });
  }
  $('lead-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    let error = '';
    if (step === 0 && !lead.type) error = 'Selecione o tipo de propriedade.';
    if (step === 2 && !lead.roof) error = 'Selecione o tipo de telhado.';
    if (step === 3 && !lead.timing) error = 'Selecione o prazo desejado.';
    if (step === 4 && lead.location.trim().length < 3)
      error = 'Informe o bairro e a cidade.';
    if (
      step === 5 &&
      (lead.name.trim().length < 2 || lead.phone.replace(/\D/g, '').length < 10)
    )
      error = 'Informe seu nome e um WhatsApp válido.';
    if (error) {
      $('form-error').textContent = error;
      return;
    }
    if (step < 5) {
      step++;
      render();
    } else {
      if (runtime.mode === 'live') {
        const b = $('next');
        b.disabled = true;
        try {
          const result = await request('lead', {
            ...lead,
            submissionId: (submissionId ??= crypto.randomUUID()),
            utm: Object.fromEntries(
              [...new URLSearchParams(location.search)].filter(
                ([k]) =>
                  k.startsWith('utm_') || ['fbclid', 'gclid'].includes(k),
              ),
            ),
          });
          if (!result.leadId) throw Error('Lead não registrado');
          lead.leadId = result.leadId;
          submissionId = null;
          confirmed = false;
          selectedDay = selectedTime = null;
          $('booking-status').textContent = '';
          if (bookingType) bookingType.disabled = false;
        } catch (e) {
          $('form-error').textContent =
            'Não foi possível enviar. Tente novamente.';
          return;
        } finally {
          b.disabled = false;
        }
      }
      if (runtime.mode === 'live')
        history.pushState({ leadId: lead.leadId }, '', '#agendamento');
      else location.hash = 'agendamento';
      route();
    }
  });
  $('back').onclick = () => {
    if (step > 0) {
      step--;
      render();
    }
  };
  function paintRange(e) {
    const pct = ((e.value - e.min) / (e.max - e.min)) * 100;
    e.style.setProperty('--range-progress', pct + '%');
  }
  function updateCost() {
    paintRange($('cost-range'));
    const v = +$('cost-range').value;
    $('cost-value').textContent = money(v);
    $('month').textContent = money(v);
    $('year').textContent = money(v * 12);
    $('three').textContent = money(v * 120);
  }
  $('cost-range').addEventListener('input', updateCost);
  updateCost();
  function toForm(sync) {
    if (sync) {
      lead.bill = +$('cost-range').value;
      lead.billRange = billText(lead.bill);
      if (step === 1) render();
    }
    if (location.hash === '#agendamento') {
      location.hash = 'inicio';
      route();
    }
    $('orcamento').scrollIntoView({
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth',
      block: 'center',
    });
    $('orcamento').animate(
      [
        { boxShadow: '0 0 0 0 #f9502680' },
        { boxShadow: '0 0 0 12px #f9502600' },
      ],
      { duration: 800 },
    );
  }
  document
    .querySelectorAll('.to-form')
    .forEach((b) => (b.onclick = () => toForm(b.dataset.sync)));
  async function request(kind, payload) {
    const url = runtime.endpoints?.[kind];
    if (!url) throw Error('Integração indisponível');
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw Error('Solicitação não concluída');
    return response.json();
  }
  function localNow() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: runtime.booking?.timezone || 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const g = (k) => +parts.find((p) => p.type === k).value;
    return new Date(g('year'), g('month') - 1, g('day'));
  }
  const today = localNow();
  calendar = new Date(today.getFullYear(), today.getMonth(), 1);
  const dateLabel = (d) =>
    d.toLocaleDateString('pt-BR', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
  const sameDay = (a, b) => a && b && a.toDateString() === b.toDateString();
  function renderCalendar() {
    const y = calendar.getFullYear(),
      m = calendar.getMonth();
    $('calendar-month').textContent = calendar.toLocaleDateString('pt-BR', {
      month: 'long',
      year: 'numeric',
    });
    $('prev-month').disabled =
      y === today.getFullYear() && m === today.getMonth();
    $('next-month').disabled =
      y * 12 + m - (today.getFullYear() * 12 + today.getMonth()) >= 2;
    const box = $('calendar-days');
    box.innerHTML = '';
    for (let i = 0; i < new Date(y, m, 1).getDay(); i++)
      box.append(document.createElement('span'));
    const maxDate = new Date(today);
    maxDate.setDate(maxDate.getDate() + 60);
    for (let i = 1; i <= new Date(y, m + 1, 0).getDate(); i++) {
      const d = new Date(y, m, i),
        b = document.createElement('button');
      b.type = 'button';
      b.textContent = i;
      b.setAttribute('aria-label', dateLabel(d));
      b.disabled =
        confirmed ||
        bookingPending ||
        d < today ||
        d > maxDate ||
        !(bookingRule().days || []).includes(d.getDay()) ||
        d < minDate();
      if (sameDay(d, selectedDay)) b.classList.add('active');
      b.onclick = () => {
        selectedDay = d;
        selectedTime = null;
        $('booking-status').textContent = '';
        renderCalendar();
        renderTimes();
      };
      box.append(b);
    }
  }
  function minDate() {
    const d = new Date(today);
    d.setDate(d.getDate() + Number(bookingRule().minDays ?? 0));
    return d;
  }
  function dateISO(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  let slotRequest = 0;
  async function renderTimes() {
    const req = ++slotRequest,
      box = $('time-slots');
    box.replaceChildren();
    $('selected-date').textContent = selectedDay
      ? dateLabel(selectedDay)
      : 'Selecione um dia';
    $('confirm-booking').disabled = true;
    if (confirmed || bookingPending || !selectedDay) return;
    if (runtime.mode !== 'live') {
      box.textContent =
        'A disponibilidade será consultada na página publicada.';
      return;
    }
    box.textContent = 'Carregando horários…';
    let available;
    try {
      const result = await request('availability', {
        date: dateISO(selectedDay),
        leadId: lead.leadId,
        type: kind,
      });
      available = Array.isArray(result.slots) ? result.slots : [];
    } catch {
      if (req === slotRequest)
        box.textContent =
          'Não foi possível consultar os horários. Selecione o dia novamente.';
      return;
    }
    if (req !== slotRequest) return;
    box.replaceChildren();
    if (!available.includes(selectedTime)) selectedTime = null;
    if (!available.length)
      box.textContent = 'Nenhum horário disponível neste dia.';
    available
      .filter((t) => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t))
      .forEach((t) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'time-slot' + (selectedTime === t ? ' active' : '');
        b.textContent = t;
        b.onclick = () => {
          selectedTime = t;
          $('booking-status').textContent = '';
          box
            .querySelectorAll('button')
            .forEach((el) =>
              el.classList.toggle('active', el.textContent === t),
            );
          $('confirm-booking').disabled = false;
        };
        box.append(b);
      });
    $('confirm-booking').disabled = !selectedTime;
  }
  $('prev-month').onclick = () => {
    calendar.setMonth(calendar.getMonth() - 1);
    renderCalendar();
  };
  $('next-month').onclick = () => {
    calendar.setMonth(calendar.getMonth() + 1);
    renderCalendar();
  };
  $('confirm-booking').onclick = async () => {
    if (confirmed || bookingPending || !selectedDay || !selectedTime || !lead.leadId) return;
    const day = selectedDay, time = selectedTime;
    bookingPending = true;
    if (bookingType) bookingType.disabled = true;
    renderCalendar();
    renderTimes();
    try {
      const result = await request('booking', {
        leadId: lead.leadId,
        date: dateISO(day),
        time,
        type: kind,
      });
      if (!result.bookingId) throw Error('Agendamento não confirmado');
      confirmed = true;
      $('booking-status').textContent =
        'Agendamento confirmado: ' + dateLabel(day) + ', às ' + time + '.';
    } catch {
      $('booking-status').textContent =
        'Não foi possível confirmar o horário. Escolha novamente.';
    } finally {
      bookingPending = false;
      if (bookingType) bookingType.disabled = confirmed;
      renderCalendar();
      await renderTimes();
    }
  };
  function bookingInfo() {
    const visit = kind === 'visit';
    const title = visit
      ? runtime.freeVisit === true
        ? 'Visita técnica gratuita'
        : 'Visita técnica'
      : 'Consulta solar gratuita';
    const headline = document.querySelector('.booking-title h1'),
      em = document.createElement('em');
    em.textContent = title.charAt(0).toLowerCase() + title.slice(1) + '.';
    headline.replaceChildren(
      'O próximo passo é agendar',
      document.createElement('br'),
      em,
    );
    document.querySelector('.booking-info h2').textContent = title;
    document.querySelector('.booking-duration').textContent =
      '◷ ' + (bookingRule().duration || 30) + ' minutos';
    document.querySelector('.booking-channel').textContent = visit
      ? runtime.visitPolicy || 'Atendimento presencial'
      : 'Atendimento por telefone ou WhatsApp';
  }
  const bookingType = $('booking-type');
  if (bookingType)
    bookingType.onchange = () => {
      kind = bookingType.value;
      selectedDay = selectedTime = null;
      $('booking-status').textContent = '';
      bookingInfo();
      renderCalendar();
      renderTimes();
    };
  bookingInfo();
  $('back-landing').onclick = () => {
    location.hash = 'inicio';
    route();
  };
  function route() {
    const booking =
      location.hash === '#agendamento' &&
      (runtime.mode !== 'live' || !!lead.leadId);
    $('landing').hidden = booking;
    $('booking').hidden = !booking;
    document.body.classList.toggle('booking-mode', booking);
    document.title = booking
      ? 'Agendamento | ' + runtime.company
      : runtime.company + ' | Energia solar';
    if (booking) {
      $('lead-summary').textContent = lead.name
        ? `Obrigado, ${lead.name.split(' ')[0]}! ${lead.type} · ${lead.billRange || billText(lead.bill)}${lead.roof ? ` · ${lead.roof}` : ''}`
        : 'Escolha um horário para sua consulta.';
      if (!runtime.booking.enabled?.length)
        $('booking-status').textContent =
          'O agendamento online está indisponível. A equipe recebeu sua solicitação.';
      renderCalendar();
      renderTimes();
      window.scrollTo(0, 0);
    } else if (location.hash === '#inicio') {
      window.scrollTo(0, 0);
    }
  }
  window.addEventListener('hashchange', route);
  render();
  route();
  $('privacy').onclick = () => $('privacy-dialog').showModal();
  $('close-privacy').onclick = () => $('privacy-dialog').close();
  const io =
    'IntersectionObserver' in window
      ? new IntersectionObserver(
          (entries) =>
            entries.forEach((e) => {
              if (e.isIntersecting) {
                e.target.classList.add('visible');
                io.unobserve(e.target);
              }
            }),
          { threshold: 0.08 },
        )
      : null;
  if (io) {
    document.documentElement.classList.add('js');
    document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
  }

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(
      ([e]) => document.body.classList.toggle('form-in-view', e.isIntersecting),
      { threshold: 0, rootMargin: '0px 0px -60px 0px' },
    ).observe($('orcamento'));
  }
}
