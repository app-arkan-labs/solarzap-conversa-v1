export function detectQuoteHandoffIntent(text: string) {
  const normalized = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  if (/\b(?:nao|dispenso)\b[^.!?\n]{0,25}\b(?:orcamento|retorno)\b/.test(normalized)) {
    return null;
  }

  const requestsQuote = /\b(?:quero|queria|gostaria|preciso|posso|pode|podem|mande|envie|solicito|solicitar|faca|fazer)\b[^.!?\n]{0,55}\b(?:orcamento|cotacao)\b/.test(normalized)
    || /\b(?:um|uma)\s+(?:orcamento|cotacao)\s*,?\s*por favor\b/.test(normalized);
  const requestsReturn = /\b(?:quero|queria|gostaria|preciso|pode|podem|solicito)\b[^.!?\n]{0,45}\b(?:retorno|me retornar|me chamar|me ligar|me contactar|me contatar|entrar em contato)\b/.test(normalized);
  if (!requestsQuote && !requestsReturn) return null;

  return {
    whatsapp: /\b(?:(?:pelo|por|via|no)\s+(?:o\s+)?whats(?:app)?|prefiro\s+(?:o\s+)?whats(?:app)?)\b/.test(normalized),
  };
}
