function normalize(text: string) {
    return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim();
}

export function usableLeadName(value: unknown) {
    const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
    return /^[\p{L}][\p{L}\p{M}'’ -]{1,59}$/u.test(name) && (name.match(/\p{L}/gu)?.length ?? 0) >= 2 ? name : null;
}

export function nameFromLeadReply(text: string, previous: string) {
    const explicit = text.match(/\b(?:meu nome [ée]|me chamo|pode me chamar de)\s+([^\r\n,.!?]+)/iu)?.[1];
    const askedName = /(?:como voce se chama|qual e o seu nome)\s*\?/.test(normalize(previous));
    if (!explicit && !askedName) return null;
    const candidate = explicit ?? text.trim().split(/\r?\n/)[0].replace(/^(?:sou [oa]|aqui [ée])\s+/iu, '');
    const name = usableLeadName(candidate);
    if (!name || name.split(' ').length > 5 || /^(?:oi|ola|bom dia|boa tarde|boa noite|sim|nao|ok|quero|pago|sou de|moro em|prefiro|obrigad[oa]|tudo bem|pode|beleza|blz|don[oa]|proprietari[oa]|morador[ae]?|responsavel)\b/.test(normalize(name))) return null;
    return name;
}

export function solarConversationNextTurn(input: {
    text: string;
    previous: string;
    assistantName: string;
    companyName: string;
    leaoSolar?: boolean;
    canHandoff?: boolean;
    freeVisit?: boolean;
    nameJustProvided: boolean;
    city: string;
    headquarters: string;
    monthlyBill: number | null;
    consumption: number | null;
    mentionedCity: boolean;
    billJustProvided: boolean;
    firstTurn: boolean;
}) {
    const text = normalize(input.text);
    const previous = normalize(input.previous);
    if (/\b(?:nao|dispenso)\b[^.!?]{0,30}\b(?:me lig|ligacao|contato|retorno|quer|prefir)/.test(text)) return null;
    if (input.firstTurn) {
        const intro = solarIntroduction(input.assistantName, input.companyName);
        const needsBill = !input.monthlyBill && !input.consumption;
        const question = needsBill && !input.city ? 'quanto você paga hoje por mês e de onde você fala?'
            : needsBill ? 'quanto você paga hoje por mês?'
            : !input.city ? 'de onde você fala?' : '';
        return { reply: question ? `${intro} || Vamos ver como dá pra chegar perto de zerar sua conta de luz! Aproveitando, ${question}` : intro };
    }
    const accepted = /^(?:sim|quero|pode|pode ser|claro|com certeza|beleza|blz|ok)(?:\b|$)/.test(text);
    const offeredContact = input.canHandoff && /quer que eu peca pro leonardo[^?]*\?|visita sem custo[^?]*orcamento[^?]*\bok\?|quer que eu encaminhe seu contato para o tecnico[^?]*\?/.test(previous);
    const askedAvailability = input.canHandoff && /qual horario costuma ser melhor[^?]*\?/.test(previous);
    if ((offeredContact || askedAvailability) && /^(?:nao posso|agora nao|prefiro nao)\b/.test(text)) return null;
    const availability = /\b(?:almoco|meio[ -]?dia|de manha|de tarde|a tarde|a noite|\d{1,2}\s*(?:h(?:rs?|oras?)?(?:\d{2})?|:\d{2}))\b/.test(text);
    const whatsapp = /\b(?:por|pelo|via|prefiro|no)\s+(?:o\s+)?whats(?:app)?\b/.test(text);
    if ((offeredContact || askedAvailability) && (availability || whatsapp)) {
        return { handoff: { whatsapp, availability: input.text.trim() } };
    }
    if (offeredContact && accepted) {
        return { reply: 'Qual horário costuma ser melhor pra você receber uma ligação?' };
    }
    if ((offeredContact || askedAvailability) && /\b(?:viajando|trabalho com carreta|na estrada)\b/.test(text)) {
        return { reply: 'Entendi. Qual horário costuma ser melhor pra você receber uma ligação?' };
    }
    const offerContact = input.leaoSolar ? 'Quer que eu peça pro Leonardo te explicar como ficaria no seu caso?'
        : 'Quer que eu encaminhe seu contato para o técnico te explicar como ficaria no seu caso?';
    if (input.canHandoff && accepted && /faz sentido[^?]*\?/.test(previous)) {
        if (input.leaoSolar) return { reply: 'Vou passar seu contato pro Leonardo, nosso técnico. Daí ele te explica certinho como funciona. || Se fizer sentido, ele pode agendar uma visita sem custo pra avaliar a estrutura da sua casa e montar o melhor orçamento pro seu caso, ok?' };
        return { reply: input.freeVisit
            ? `Se fizer sentido, a equipe pode combinar uma visita sem custo pra avaliar a estrutura da sua casa. || ${offerContact}`
            : offerContact };
    }
    if (/\b(?:quanto (?:fica|custa)|qual (?:e )?o (?:custo|valor|preco))\b[^?]*\b(?:instalad[oa]|instalacao|projeto|sistema)\b/.test(text)) {
        return { reply: `O custo com instalação depende do tamanho do sistema e do imóvel.${input.canHandoff ? ` || ${offerContact}` : ' Posso te orientar com base no consumo que você tem hoje.'}` };
    }
    if (/\b(?:casa|imovel)\b[^.!?]{0,35}\bnov[oa]\b/.test(text)
        && /\b(?:nunca|nuca|ainda nao)\b[^.!?]{0,30}\b(?:teve|tem|ter|recebeu)\b/.test(text)) {
        return { reply: `Entendi, a casa é nova. Dá pra estimar pelo uso que vocês esperam ter no imóvel.${input.canHandoff ? ` || ${offerContact}` : ' Que aparelhos vocês pretendem usar no dia a dia?'}` };
    }
    if (input.nameJustProvided && !input.monthlyBill && !input.consumption) {
        if (/quanto voce paga hoje por mes/.test(previous)) return { reply: 'Prazer! Se preferir, pode me mandar uma foto da conta.' };
        return { reply: 'Prazer! Me manda uma foto da conta ou me diz quanto paga por mês? Com isso já consigo te orientar sobre o projeto.' };
    }
    if ((input.monthlyBill || input.consumption) && !input.city
        && (input.billJustProvided || !/\bcidade\b|de onde/.test(previous))) {
        const amount = input.monthlyBill ? `R$ ${input.monthlyBill.toLocaleString('pt-BR')}` : `${input.consumption} kWh`;
        return { reply: `Beleza, já tenho os ${amount} como referência. De qual cidade você fala?` };
    }
    if (input.monthlyBill && input.city && (input.mentionedCity || input.billJustProvided)) {
        const localGreeting = !!input.headquarters && normalize(input.city) === normalize(input.headquarters)
            ? `Ah, ${input.headquarters}! A gente também é daqui. || `
            : '';
        const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 2 });
        const cents = Math.round(input.monthlyBill * 100);
        return { reply: `${localGreeting}Com sua conta de ${currency.format(input.monthlyBill)} por mês, dá ${currency.format(cents * 12 / 100)} em um ano e ${currency.format(cents * 120 / 100)} em dez anos, se continuar igual. || Com o projeto certo, dá pra praticamente zerar a cobrança de consumo. Ficam a taxa mínima da concessionária e eventuais encargos. Faz sentido pra você?` };
    }
    return null;
}

export function solarIntroduction(assistantName: string, companyName: string) {
    return `Oi! Sou ${assistantName === 'Rodrigo' ? 'o ' : ''}${assistantName}${companyName ? `, da ${companyName}` : ''}. Como você se chama?`;
}
