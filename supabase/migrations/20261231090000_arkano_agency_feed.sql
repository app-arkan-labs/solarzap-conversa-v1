-- Leitura comercial para a agência no ARKANO: uma linha por lead, sem nome, telefone, e-mail nem mensagem.
-- Só leitura, só service_role (a borda tenant-landing/bridge confere a chave compartilhada).
-- As definições de venda, perda e qualificação são as do próprio painel do SolarZap.
-- ponytail: a janela olha criação e mudança de etapa; lead antigo que só voltou a conversar fica de fora
-- até mudar de etapa. Se fizer falta, incluir a última interação no filtro.
create or replace function public.arkano_agency_feed(
  p_org uuid, p_since timestamptz, p_after bigint default 0, p_limit int default 500
) returns jsonb language sql stable set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(to_jsonb(d)) order by d.id), '[]'::jsonb) from (
    select l.id,
      l.created_at,
      l.status_pipeline as stage,
      l.stage_changed_at,
      nullif(l.canal, '') as channel,
      origin.data as origin,
      msg.first_inbound_at,
      msg.first_response_at,
      msg.waiting_since,
      stages.qualified_at,
      visit.meeting_at, visit.visit_at, visit.visit_done_at,
      coalesce(proposal.first_at, stages.proposal_at) as proposal_at,
      proposal.cents as proposal_cents,
      case when sale.won then coalesce(stages.won_at, sale.closed_at, l.stage_changed_at) end as won_at,
      case when sale.won then sale.cents end as won_cents,
      case when l.status_pipeline = 'perdido' then coalesce(stages.lost_at, loss.created_at, l.stage_changed_at) end as lost_at,
      case when l.status_pipeline = 'perdido' then left(coalesce(loss.label, nullif(l.lost_reason, '')), 120) end as loss_reason,
      follow.next_at as followup_at
    from (
      select * from public.leads x
      where x.org_id = p_org and x.id > coalesce(p_after, 0)
        and (x.created_at >= p_since or x.stage_changed_at >= p_since)
      order by x.id limit least(greatest(coalesce(p_limit, 500), 1), 1000)
    ) l
    -- "Qualificado" = chegou ao meio ou ao fundo do funil (STAGE_GROUPS do painel).
    left join lateral (
      select min(h.changed_at) filter (where h.to_stage = any (array['chamada_agendada','chamada_realizada','nao_compareceu',
          'aguardando_proposta','proposta_pronta','visita_agendada','visita_realizada','proposta_negociacao','financiamento',
          'aprovou_projeto','contrato_assinado','projeto_pago','aguardando_instalacao','projeto_instalado','coletar_avaliacao'])) as qualified_at,
        min(h.changed_at) filter (where h.to_stage in ('proposta_negociacao','financiamento')) as proposal_at,
        min(h.changed_at) filter (where h.to_stage = any (array['contrato_assinado','projeto_pago','aguardando_instalacao','projeto_instalado','coletar_avaliacao'])) as won_at,
        max(h.changed_at) filter (where h.to_stage = 'perdido') as lost_at
      from (
        select to_stage, changed_at from public.lead_stage_history where org_id = p_org and lead_id = l.id
        union all select l.status_pipeline, coalesce(l.stage_changed_at, l.created_at)
      ) h
    ) stages on true
    left join lateral (
      with m as (
        select created_at, coalesce(wa_from_me, tipo <> 'mensagem_cliente') as ours
        from public.interacoes i where i.org_id = p_org and i.lead_id = l.id
          and (i.wa_from_me is not null or i.tipo in ('mensagem_cliente','mensagem_vendedor','audio_vendedor'))
      ), edge as (
        select min(created_at) filter (where not ours) as first_in, max(created_at) filter (where ours) as last_out from m
      )
      select edge.first_in as first_inbound_at,
        (select min(m.created_at) from m where m.ours and (edge.first_in is null or m.created_at >= edge.first_in)) as first_response_at,
        (select min(m.created_at) from m where not m.ours and (edge.last_out is null or m.created_at > edge.last_out)) as waiting_since
      from edge
    ) msg on true
    left join lateral (
      select min(a.created_at) filter (where a.type in ('meeting','reuniao','call','chamada')) as meeting_at,
        min(a.created_at) filter (where a.type in ('visit','visita')) as visit_at,
        min(a.start_at) filter (where a.type in ('visit','visita') and a.status in ('done','completed')) as visit_done_at
      from public.appointments a where a.org_id = p_org and a.lead_id = l.id and a.status <> 'canceled'
    ) visit on true
    left join lateral (
      select min(p.created_at) as first_at,
        (array_agg(round(p.valor_projeto * 100)::bigint order by p.created_at desc) filter (where p.valor_projeto > 0))[1] as cents
      from public.propostas p where p.org_id = p_org and p.lead_id = l.id
        and lower(p.status) not in ('rascunho', 'draft')
    ) proposal on true
    left join lateral (
      select l.status_pipeline = any (array['contrato_assinado','projeto_pago','aguardando_instalacao','projeto_instalado','coletar_avaliacao'])
          or (d.id is not null and l.status_pipeline not in ('perdido', 'contato_futuro')) as won,
        d.closed_at,
        round(coalesce(nullif(f.sale_value, 0), nullif(d.amount, 0)) * 100)::bigint as cents
      from (select 1) one
      left join lateral (select id, closed_at, amount from public.deals
        where org_id = p_org and lead_id = l.id and status = 'won' order by closed_at desc nulls last limit 1) d on true
      left join lateral (select sale_value from public.lead_sale_finance_plans where org_id = p_org and lead_id = l.id limit 1) f on true
    ) sale on true
    left join lateral (
      select pl.created_at, m.label from public.perdas_leads pl left join public.motivos_perda m on m.id = pl.motivo_id
      where pl.org_id = p_org and pl.lead_id = l.id order by pl.created_at desc limit 1
    ) loss on true
    left join lateral (
      select min(x.at) as next_at from (
        select due_at as at from public.lead_tasks where org_id = p_org and lead_id = l.id and status = 'open' and due_at is not null
        union all select scheduled_at from public.scheduled_agent_jobs
          where org_id = p_org and lead_id = l.id and status = 'pending' and agent_type in ('follow_up','post_call')
      ) x
    ) follow on true
    -- Último toque com prova de origem até a venda; o histórico recupera o que o registro do lead perdeu.
    left join lateral (
      select jsonb_strip_nulls(jsonb_build_object('at', t.at, 'ctwa_source_id', left(t.ctwa_source_id, 64),
        'utm_source', left(t.utm_source, 100), 'utm_medium', left(t.utm_medium, 100),
        'utm_campaign', left(t.utm_campaign, 200), 'utm_content', left(t.utm_content, 200),
        'click', case when t.fbclid is not null then 'meta' when t.gclid is not null then 'google' end)) as data
      from (
        select touched_at as at, ctwa_source_id, utm_source, utm_medium, utm_campaign, utm_content, fbclid, gclid
          from public.attribution_touchpoints where org_id = p_org and lead_id = l.id
        union all
        select first_touch_at, ctwa_source_id, utm_source, utm_medium, utm_campaign, utm_content, fbclid, gclid
          from public.lead_attribution where org_id = p_org and lead_id = l.id
      ) t
      where coalesce(t.ctwa_source_id, t.utm_source, t.utm_campaign, t.utm_content, t.fbclid, t.gclid) is not null
        and (not coalesce(sale.won, false) or t.at <= coalesce(stages.won_at, sale.closed_at, 'infinity'))
      order by t.at desc limit 1
    ) origin on true
  ) d;
$$;
revoke all on function public.arkano_agency_feed(uuid, timestamptz, bigint, int) from public, anon, authenticated;
grant execute on function public.arkano_agency_feed(uuid, timestamptz, bigint, int) to service_role;
