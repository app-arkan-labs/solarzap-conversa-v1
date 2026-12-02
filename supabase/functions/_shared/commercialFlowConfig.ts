export const commercialModes = ['attendant', 'presales'] as const;
export type CommercialMode = typeof commercialModes[number];
export type CommercialMessage = { text: string; minutes: number };

export const commercialTexts = {
  introduction: 'Oi! Sou {{assistente}}, da {{empresa}}.',
  missingName: 'Qual é o seu nome?',
  missingBill: 'Quanto você paga por mês na conta de energia?',
  missingAddress: 'Qual é a rua e o número do imóvel onde você quer instalar energia solar?',
  missingCity: 'Em qual cidade fica o imóvel?',
  missingState: 'Qual é o estado do imóvel?',
  educationQuestion: 'Faz sentido para você?',
  educationClarification: 'Entendi. O que eu posso esclarecer para você sobre o projeto?',
  distanceClarification: 'Você pode confirmar a rua, o número, a cidade e o estado do imóvel?',
  timing: 'Você está pensando em instalar energia solar em breve ou está pesquisando para mais adiante?',
  visitOffer: 'Posso organizar uma visita {{horarios}}. Qual horário fica melhor para você?',
  visitInterest: 'Você tem interesse em receber uma visita técnica?',
  authority: 'Você decide sobre o projeto ou tem mais alguém que precisa participar? Todos conseguem estar presentes {{horario}}?',
  alternative: 'Vamos procurar outro horário. {{oferta}}',
  callOffer: 'Posso organizar uma ligação {{horarios}}. Qual horário fica melhor para você?',
  transfer: 'Vou passar o que conversamos ao nosso comercial para que a equipe possa falar com você.',
  visitTransfer: 'Vou encaminhar suas informações para um vendedor combinar a visita com você.',
  callConfirmation: 'Sua ligação ficou marcada {{horario}}.',
  visitConfirmation: 'Sua visita ficou marcada {{horario}}.',
} as const;

export type CommercialTextKey = keyof typeof commercialTexts;
export type CommercialConfig = {
  texts: Record<CommercialTextKey, string>;
  education: CommercialMessage[];
  qualification: CommercialMessage[];
  educationWaitMinutes: number;
  projectionMonths: number;
  visitRadiusKm: number | null;
  confirmationTime: string;
};
export const commercialVariables = ['assistente', 'empresa', 'nome', 'conta', 'gasto_anual', 'gasto_periodo', 'meses', 'endereco', 'horario', 'horarios', 'oferta'] as const;

const defaults: CommercialConfig = {
  texts: commercialTexts,
  education: [
    { text: '{{nome}}, se sua conta continuar em {{conta}}, sem reajustes, isso representa {{gasto_anual}} em um ano e {{gasto_periodo}} em {{meses}} meses.', minutes: 0 },
    { text: 'A energia solar pode reduzir a energia que você compra da distribuidora. O projeto precisa considerar seu consumo e as condições do imóvel.', minutes: 0 },
  ],
  qualification: [
    { text: 'Oi! Se ainda quiser conversar sobre energia solar, posso continuar de onde paramos.', minutes: 180 },
    { text: 'Quando puder, me mande os dados que faltam para eu continuar seu atendimento.', minutes: 1440 },
  ],
  educationWaitMinutes: 30,
  projectionMonths: 120,
  visitRadiusKm: null,
  confirmationTime: '08:00',
};

export const isCommercialMode = (value: unknown): value is CommercialMode =>
  commercialModes.some(mode => mode === value);

export function commercialConfig(value?: Partial<CommercialConfig> | null): CommercialConfig {
  return {
    ...defaults,
    ...value,
    texts: { ...commercialTexts, ...value?.texts },
    education: (value?.education ?? defaults.education).map(row => ({ ...row })),
    qualification: (value?.qualification ?? defaults.qualification).map(row => ({ ...row })),
  };
}

export function validateCommercialConfig(config: CommercialConfig): string | null {
  const validInt = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  if (!validInt(config.educationWaitMinutes, 1, 10080) || !validInt(config.projectionMonths, 1, 600)) {
    return 'Informe um prazo de espera e um período de projeção válidos.';
  }
  if (config.visitRadiusKm !== null && !validInt(config.visitRadiusKm, 1, 5000)) return 'Informe um limite de visita entre 1 e 5.000 km.';
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(config.confirmationTime)) return 'Informe o horário da tarefa no formato HH:mm.';
  if (config.education.length < 1 || config.education.length > 20 || config.qualification.length > 20) {
    return 'A educação precisa de pelo menos uma mensagem. Cada sequência aceita até 20 mensagens.';
  }
  for (const sequence of [config.education, config.qualification]) {
    for (const row of sequence) {
      if (!validInt(row.minutes, sequence === config.qualification ? 1 : 0, 10080)) return 'Informe intervalos válidos em minutos.';
    }
  }
  for (const text of [...Object.values(config.texts), ...config.education.map(row => row.text), ...config.qualification.map(row => row.text)]) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) return 'Cada mensagem precisa ter entre 1 e 2.000 caracteres.';
    for (const match of text.matchAll(/{{\s*([^{}]+?)\s*}}/g)) {
      if (!commercialVariables.some(variable => variable === match[1])) return `Variável desconhecida: ${match[1]}.`;
    }
  }
  for (const key of ['visitOffer', 'callOffer'] as const) {
    if (!/{{\s*horarios\s*}}/.test(config.texts[key])) return 'As ofertas de agenda precisam incluir {{horarios}}.';
  }
  for (const key of ['authority', 'visitConfirmation', 'callConfirmation'] as const) {
    if (!/{{\s*horario\s*}}/.test(config.texts[key])) return 'As mensagens de validação e confirmação precisam incluir {{horario}}.';
  }
  if (!/{{\s*oferta\s*}}/.test(config.texts.alternative)) return 'A mensagem de horário alternativo precisa incluir {{oferta}}.';
  return null;
}
