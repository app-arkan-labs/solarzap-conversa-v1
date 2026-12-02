import { describe, expect, it } from 'vitest';
import { solarConversationNextTurn, nameFromLeadReply } from '../../supabase/functions/ai-pipeline-agent/leaoSolarConversation';

const leaoSolarNextTurn = solarConversationNextTurn;

const context = {
  previous: '',
  assistantName: 'Rodrigo',
  companyName: 'Leão Solar',
  leaoSolar: true,
  canHandoff: true,
  nameJustProvided: false,
  city: '',
  headquarters: 'Astorga',
  monthlyBill: null,
  consumption: null,
  mentionedCity: false,
  billJustProvided: false,
  firstTurn: false,
};

describe('Rodrigo consultative flow', () => {
  it('asks for a bill, then city, then explains with the actual monthly amount', () => {
    const opening = leaoSolarNextTurn({
      ...context, firstTurn: true, text: 'Olá! Posso ter mais informações sobre isso?',
    })?.reply;
    expect(opening).toContain('Rodrigo');
    expect(opening?.split('||')).toHaveLength(2);
    expect(opening?.split('||')[0].trim()).toContain('Como você se chama?');
    expect(opening?.split('||')[1]).toContain('quanto você paga hoje por mês e de onde você fala?');
    expect(nameFromLeadReply('Meu nome é Jefferson', opening!)).toBe('Jefferson');
    const billQuestion = leaoSolarNextTurn({
      ...context, previous: opening!, text: 'Meu nome é Jefferson', nameJustProvided: true,
    })?.reply;
    expect(billQuestion).toContain('uma foto da conta');
    expect(billQuestion).not.toContain('quanto paga');
    const cityQuestion = leaoSolarNextTurn({
      ...context, previous: billQuestion!, text: 'Então tou pagando na faixa de 350', monthlyBill: 350, billJustProvided: true,
    })?.reply;
    expect(cityQuestion).toContain('De qual cidade');
    const explanation = leaoSolarNextTurn({
      ...context, previous: cityQuestion!, text: 'Sou de astorga\nNao', city: 'astorga', monthlyBill: 350, mentionedCity: true,
    })?.reply;
    expect(explanation).toContain('A gente também é daqui');
    expect(explanation).toContain('4.200,00');
    expect(explanation).toContain('42.000,00');
    expect(explanation).toContain('praticamente zerar a cobrança de consumo');
    expect(explanation).toContain('taxa mínima da concessionária');
    expect(explanation).toContain('Faz sentido');
    const offer = leaoSolarNextTurn({ ...context, previous: explanation!, text: 'Sim bastante' });
    expect(offer?.reply).toContain('Leonardo');
    expect(offer?.reply).toContain('nosso técnico');
    expect(offer?.reply).toContain('visita sem custo');
    expect(offer?.reply).toContain('avaliar a estrutura da sua casa');
    expect(offer?.handoff).toBeUndefined();
    const lastBubble = offer!.reply!.split('||').at(-1)!.trim();
    expect(leaoSolarNextTurn({ ...context, previous: lastBubble, text: 'Ok' })?.reply)
      .toContain('Qual horário');
    const availability = leaoSolarNextTurn({ ...context, previous: lastBubble, text: 'Eu estou viajando\nTrabalho com carreta' });
    expect(availability?.reply).toContain('Qual horário');
    expect(availability?.handoff).toBeUndefined();
    expect(leaoSolarNextTurn({
      ...context, previous: availability!.reply!, text: 'Na hora do almoço\nAs 12 hrs',
    })?.handoff).toEqual({ whatsapp: false, availability: 'Na hora do almoço\nAs 12 hrs' });
    expect(leaoSolarNextTurn({
      ...context, previous: availability!.reply!, text: 'Não quero ligação às 12h',
    })).toBeNull();
    expect(leaoSolarNextTurn({ ...context, previous: lastBubble, text: 'Não posso às 12h' })).toBeNull();
  });

  it('answers installed cost and a new house without repeating the bill question', () => {
    expect(leaoSolarNextTurn({ ...context, text: 'Qual é o custo com tudo instalado' })?.reply)
      .toContain('depende do tamanho');
    expect(leaoSolarNextTurn({ ...context, text: '00 nuca teve ,a casa e nova' })?.reply)
      .toContain('estimar pelo uso');
  });

  it('asks the name on ordinary first greetings and uses only a valid reply', () => {
    const opening = leaoSolarNextTurn({ ...context, firstTurn: true, text: 'Bom dia' })!.reply!;
    expect(opening.split('||')[0].trim()).toBe('Oi! Sou o Rodrigo, da Leão Solar. Como você se chama?');
    expect(nameFromLeadReply('...', opening)).toBeNull();
    expect(nameFromLeadReply('L', opening)).toBeNull();
    expect(nameFromLeadReply('Bom dia', opening)).toBeNull();
    expect(nameFromLeadReply('Sou a Maria Lúcia', opening)).toBe('Maria Lúcia');
    expect(nameFromLeadReply('Sou o dono da casa', opening)).toBeNull();
    expect(nameFromLeadReply('maria lúcia', opening)).toBe('maria lúcia');
    expect(nameFromLeadReply('Maria Lúcia', 'Em qual cidade você mora?')).toBeNull();
  });

  it('uses each standard agent identity and avoids leaking the Leão Solar technician and free visit', () => {
    const standard = { ...context, assistantName: 'Ana', companyName: 'Solar Exemplo', leaoSolar: false, canHandoff: true };
    const opening = solarConversationNextTurn({ ...standard, firstTurn: true, text: 'Bom dia' })!.reply!;
    expect(opening.split('||')[0].trim()).toBe('Oi! Sou Ana, da Solar Exemplo. Como você se chama?');
    expect(opening.split('||')[1]).toContain('quanto você paga hoje por mês e de onde você fala?');
    expect(opening).not.toContain('Rodrigo');
    const offer = solarConversationNextTurn({ ...standard, previous: 'Faz sentido?', text: 'Sim' })!.reply;
    expect(offer).toContain('para o técnico');
    expect(offer).not.toContain('Leonardo');
    expect(offer).not.toContain('sem custo');
  });
});
