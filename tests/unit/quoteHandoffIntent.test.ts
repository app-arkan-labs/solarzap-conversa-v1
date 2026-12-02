import { describe, expect, it } from 'vitest';
import { detectQuoteHandoffIntent } from '../../supabase/functions/_shared/quoteHandoffIntent';

describe('quote handoff intent', () => {
  it('captures an explicit quote request before generic WhatsApp intent', () => {
    expect(detectQuoteHandoffIntent('Quero um orçamento. Prefiro que o retorno seja pelo WhatsApp.'))
      .toEqual({ whatsapp: true });
    expect(detectQuoteHandoffIntent('Podem me retornar para conversar?'))
      .toEqual({ whatsapp: false });
  });

  it('leaves information requests and declined quotes to the conversation', () => {
    expect(detectQuoteHandoffIntent('Olá! Posso ter mais informações sobre isso?')).toBeNull();
    expect(detectQuoteHandoffIntent('Qual é o WhatsApp de vocês?')).toBeNull();
    expect(detectQuoteHandoffIntent('Já tenho um orçamento')).toBeNull();
    expect(detectQuoteHandoffIntent('Não quero orçamento, obrigado.')).toBeNull();
  });
});
