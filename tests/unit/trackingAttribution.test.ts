import { describe, expect, it } from 'vitest';
import {
  applyLeadAttribution,
  buildTouchpointFingerprint,
  extractCtwaFromWhatsAppMessage,
  inferChannel,
  matchTriggerRule,
  shouldKeepAttribution,
  shouldOverwriteChannel,
  type TriggerRule,
} from '../../supabase/functions/_shared/trackingAttribution.ts';

describe('tracking attribution helpers', () => {
  it('keeps manual channel when guard is active', () => {
    expect(shouldOverwriteChannel('indication', false, false)).toBe(false);
    expect(shouldOverwriteChannel('', false, false)).toBe(true);
    expect(shouldOverwriteChannel('google_ads', true, false)).toBe(true);
    expect(shouldOverwriteChannel('google_ads', false, true)).toBe(true);
  });

  it('matches trigger rules respecting type and order', () => {
    const rules: TriggerRule[] = [
      { id: '1', trigger_text: 'quero proposta', match_type: 'exact', inferred_channel: 'facebook_ads' },
      { id: '2', trigger_text: 'simulacao', match_type: 'contains', inferred_channel: 'google_ads' },
      { id: '3', trigger_text: '^promo', match_type: 'regex', inferred_channel: 'instagram' },
    ];

    expect(matchTriggerRule('quero proposta', rules)?.id).toBe('1');
    expect(matchTriggerRule('quero simulacao agora', rules)?.id).toBe('2');
    expect(matchTriggerRule('promoção ativa', rules)?.id).toBe('3');
  });

  it('infers channel with ctwa priority', () => {
    const matchedRule: TriggerRule = {
      id: 'rule-1',
      trigger_text: 'simulacao',
      match_type: 'contains',
      inferred_channel: 'google_ads',
    };

    const result = inferChannel(
      {
        orgId: 'org',
        leadId: 1,
        messageText: 'quero simulação',
        gclid: 'gclid_123',
        ctwa: {
          ctwa_source_url: 'https://instagram.com/ads',
          ctwa_source_type: 'instagram',
          ctwa_source_id: '123',
          ctwa_headline: null,
          ctwa_body: null,
          ctwa_clid: null,
        },
      },
      matchedRule,
    );

    expect(result.inferred_channel).toBe('instagram');
    expect(result.attribution_method).toBe('ctwa');
  });

  it('extracts CTWA fields from WhatsApp payload', () => {
    const ctwa = extractCtwaFromWhatsAppMessage(
      {
        message: {
          extendedTextMessage: {
            contextInfo: {
              externalAdReply: {
                sourceUrl: 'https://facebook.com/ad',
                sourceType: 'facebook',
                sourceId: 'abc123',
                title: 'Ad headline',
                body: 'Ad body',
                ctwaClid: 'clid123',
              },
            },
          },
        },
      },
      'extendedTextMessage',
    );

    expect(ctwa?.ctwa_source_url).toBe('https://facebook.com/ad');
    expect(ctwa?.ctwa_source_type).toBe('facebook');
    expect(ctwa?.ctwa_clid).toBe('clid123');
  });

  it('builds deterministic touchpoint fingerprints', async () => {
    const a = await buildTouchpointFingerprint({
      orgId: 'org',
      leadId: 1,
      utm_source: 'google',
      utm_campaign: 'campanha-a',
      gclid: 'gclid_1',
      landing_page_url: 'https://lp.example.com',
      referrer_url: 'https://google.com',
      session_id: 'sess-1',
    });

    const b = await buildTouchpointFingerprint({
      orgId: 'org',
      leadId: 1,
      utm_source: 'google',
      utm_campaign: 'campanha-a',
      gclid: 'gclid_1',
      landing_page_url: 'https://lp.example.com',
      referrer_url: 'https://google.com',
      session_id: 'sess-1',
    });

    const c = await buildTouchpointFingerprint({
      orgId: 'org',
      leadId: 1,
      utm_source: 'google',
      utm_campaign: 'campanha-b',
      gclid: 'gclid_1',
      landing_page_url: 'https://lp.example.com',
      referrer_url: 'https://google.com',
      session_id: 'sess-1',
    });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('registra o anúncio do WhatsApp mesmo quando só vem o id', async () => {
    const base = { orgId: 'org', leadId: 1 };
    const ctwa = { ctwa_source_url: null, ctwa_source_type: 'ad', ctwa_source_id: '120211', ctwa_headline: null, ctwa_body: null, ctwa_clid: null };
    expect(inferChannel({ ...base, ctwa }, null)).toEqual({ inferred_channel: 'facebook_ads', attribution_method: 'ctwa' });
    const empty = await buildTouchpointFingerprint(base);
    expect(await buildTouchpointFingerprint({ ...base, ctwa })).not.toBe(empty);
    expect(await buildTouchpointFingerprint({ ...base, ctwa: { ...ctwa, ctwa_source_id: null, ctwa_headline: 'x' } })).toBe(empty);
  });

  it('mensagem comum não apaga a origem provada; prova nova substitui', async () => {
    const base = { orgId: 'org', leadId: 1, messageText: 'oi', user_agent: 'webhook' };
    const rule: TriggerRule = { id: 'r', trigger_text: 'oi', match_type: 'exact', inferred_channel: 'google_ads' };
    const ad = { attribution_method: 'ctwa', ctwa_source_id: '120211' };
    expect(shouldKeepAttribution(base, null, null)).toBe(false);
    expect(shouldKeepAttribution(base, null, ad)).toBe(true);
    expect(shouldKeepAttribution(base, rule, ad)).toBe(true);
    expect(shouldKeepAttribution(base, rule, { attribution_method: 'trigger_message' })).toBe(false);
    expect(shouldKeepAttribution({ ...base, utm_content: '120999' }, null, ad)).toBe(false);

    const writes: Record<string, any[]> = {};
    const row = { id: 'a1', channel_is_inferred: true, ...ad };
    const db = { from: (table: string) => {
      const q: any = { data: table === 'leads' ? { id: 1, canal: 'facebook_ads' } : table === 'lead_attribution' ? row : table === 'ad_trigger_messages' ? [] : null, error: null };
      for (const m of ['select', 'eq', 'order']) q[m] = () => q;
      for (const m of ['maybeSingle', 'single']) q[m] = async () => q;
      for (const m of ['upsert', 'insert', 'update']) q[m] = (v: any) => { (writes[table] ??= []).push(v); return q; };
      return q;
    } };
    expect((await applyLeadAttribution(db, base)).attribution_id).toBe('a1');
    expect(Object.keys(writes.lead_attribution[0]).sort()).toEqual(['last_touch_at', 'lead_id', 'org_id']);
    expect(writes.leads).toBeUndefined();
  });
});

