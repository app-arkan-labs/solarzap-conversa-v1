-- psql -v ON_ERROR_STOP=1 -f tests/sql/arkano_agency_feed.sql  (só banco local; desfaz tudo no final)
begin;
set local session_replication_role = replica; -- datas controladas e nenhum gatilho de aviso
do $$
declare a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); u uuid := gen_random_uuid(); m uuid := gen_random_uuid();
  t timestamptz := now() - interval '10 days'; r jsonb; x jsonb;
begin
  insert into organizations(id,name) values (a,'Feed A'),(b,'Feed B');
  insert into leads(id,org_id,nome,telefone,phone_e164,email,canal,status_pipeline,created_at,stage_changed_at) values
    (990001,a,'Nome Secreto','11999990001','+5511999990001','x@x.invalid','facebook_ads','projeto_pago',t,t+interval '5 days'),
    (990002,a,'Nome Secreto','11999990002','+5511999990002',null,'whatsapp','perdido',t,t+interval '2 days'),
    (990003,a,'Nome Secreto','11999990003','+5511999990003',null,'whatsapp','novo_lead',t,t),
    (990004,a,'Nome Secreto','11999990004','+5511999990004',null,'whatsapp','contato_futuro',t,t),
    (990005,a,'Antigo','11999990005','+5511999990005',null,'whatsapp','novo_lead',t-interval '300 days',t-interval '300 days'),
    (990006,b,'De outra empresa','11999990006','+5511999990006',null,'whatsapp','novo_lead',t,t);
  insert into lead_stage_history(org_id,user_id,lead_id,to_stage,changed_at) values
    (a,u,990001,'chamada_agendada',t+interval '1 day'),(a,u,990001,'contrato_assinado',t+interval '4 days'),(a,u,990001,'projeto_pago',t+interval '5 days'),
    (a,u,990002,'perdido',t+interval '2 days');
  insert into interacoes(lead_id,org_id,tipo,mensagem,wa_from_me,created_at) values
    (990001,a,'mensagem_cliente','conversa privada',false,t),(990001,a,'mensagem_vendedor','resposta',true,t+interval '7 minutes'),
    (990001,a,'mensagem_cliente','conversa privada',false,t+interval '1 hour'),
    (990003,a,'mensagem_cliente','conversa privada',false,t);
  insert into propostas(id,org_id,lead_id,user_id,valor_projeto,status,created_at) values
    (990001,a,990001,u,20000,'Enviada',t+interval '2 days'),(990002,a,990001,u,18500.50,'Enviada',t+interval '3 days'),
    (990003,a,990003,u,9999,'Rascunho',t+interval '1 day');
  insert into deals(org_id,user_id,lead_id,amount,status,closed_at) values (a,u,990001,17000,'won',t+interval '4 days'),(a,u,990004,5000,'won',t);
  insert into lead_sale_finance_plans(id,org_id,lead_id,sale_value,project_cost) values (gen_random_uuid(),a,990001,18000,10000);
  insert into appointments(org_id,user_id,lead_id,title,type,status,start_at,end_at,created_at) values
    (a,u,990001,'v','visita','done',t+interval '2 days',t+interval '2 days 1 hour',t+interval '1 day'),
    (a,u,990003,'c','call','canceled',t,t,t);
  insert into lead_tasks(org_id,user_id,lead_id,title,due_at) values (a,u,990003,'retornar',t+interval '1 day');
  insert into motivos_perda(id,org_id,key,label,position) values (m,a,'preco','Achou caro',1);
  insert into perdas_leads(org_id,lead_id,motivo_id,motivo_detalhe) values (a,990002,m,'detalhe privado');
  -- O registro do lead perdeu o anúncio, o histórico guardou; toque depois da venda não leva o crédito.
  insert into lead_attribution(id,org_id,lead_id,channel_is_inferred,first_touch_at,last_touch_at) values (m,a,990001,false,t,t);
  insert into attribution_touchpoints(org_id,lead_id,attribution_id,touch_type,ctwa_source_id,touchpoint_fingerprint,touched_at) values
    (a,990001,m,'first','120211000','f1',t),(a,990001,m,'last','120299999','f2',t+interval '9 days');

  r := arkano_agency_feed(a, now() - interval '120 days');
  assert jsonb_array_length(r) = 4, 'só a empresa e a janela pedidas';
  x := r->0;
  assert (x->>'won_at')::timestamptz = t + interval '4 days' and (x->>'won_cents')::bigint = 1800000, 'venda pelo plano financeiro: ' || x;
  assert (x->>'proposal_cents')::bigint = 1850050 and (x->>'proposal_at')::timestamptz = t + interval '2 days', 'valor da última proposta enviada';
  assert (x->>'first_response_at')::timestamptz = t + interval '7 minutes' and (x->>'waiting_since')::timestamptz = t + interval '1 hour', 'tempos de resposta';
  assert (x->>'qualified_at')::timestamptz = t + interval '1 day' and x ? 'visit_done_at', 'qualificação e visita';
  assert x#>>'{origin,ctwa_source_id}' = '120211000', 'origem da venda é a anterior a ela';
  assert r#>>'{1,loss_reason}' = 'Achou caro' and r->1 ? 'lost_at' and not r->1 ? 'qualified_at', 'perda com motivo';
  assert not r->2 ? 'proposal_at' and not r->2 ? 'meeting_at' and not r->2 ? 'first_response_at' and r->2 ? 'followup_at', 'rascunho e cancelado não contam';
  assert not r->3 ? 'won_at', 'contato futuro não é venda';
  assert r::text not like '%Secreto%' and r::text not like '%privad%' and r::text not like '%99999000%' and r::text not like '%invalid%', 'sem dado pessoal';
  assert jsonb_array_length(arkano_agency_feed(a, now() - interval '120 days', 990001, 2)) = 2, 'paginação';
  assert not has_function_privilege('authenticated','arkano_agency_feed(uuid,timestamptz,bigint,int)','execute')
     and not has_function_privilege('anon','arkano_agency_feed(uuid,timestamptz,bigint,int)','execute'), 'só a borda lê';
  raise notice 'arkano_agency_feed ok';
end $$;
rollback;
