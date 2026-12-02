import { getZonedDateParts, zonedDateTimeToUtc } from '../_shared/appointmentScheduling.ts';
import { usableLeadName } from './leaoSolarConversation.ts';

export type CommercialFacts = { name: string | null; bill: number | null; address: string | null; city: string | null; uf: string | null };
export type CommercialInterpretation = {
  intent: string; name?: unknown; bill?: unknown; billEvidence?: unknown;
  address?: unknown; city?: unknown; uf?: unknown; slot?: unknown; slotEvidence?: unknown;
};

const normalize = (value: string) => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const witnessed = (value: unknown, message: string, maxLength: number) => {
  const raw = text(value);
  const candidate = normalize(raw);
  return candidate && raw.length <= maxLength && ` ${normalize(message)} `.includes(` ${candidate} `) ? raw : null;
};
const fullAddress = (value: string | null) => !!value && /[\p{L}]{3}/u.test(value)
  && !/^cep\s*[:\s]*\d{5}[-\s]?\d{3}$/i.test(value)
  && (/(?:^|\D)\d{1,6}(?:\D|$)/.test(value) || /\bs\s*\/\s*n\b|sem número/i.test(value));

function explicitStreetAddress(message: string): string | null {
  if (/\b(?:nao (?:e|fica|moro)|endereco errado)\b/.test(normalize(message))) return null;
  const matches = [...message.matchAll(/\b(?:rua|avenida|av\.|travessa|alameda|estrada|rodovia|praça)\s+[\p{L}][\p{L}\p{M} .'-]{1,100}?\s*,?\s*(?:(?:n[º°o]\.?|número)\s*)?(?:\d{1,6}|s\s*\/\s*n|sem número)(?=[\s,.!?;]|$)/giu)];
  return matches.length === 1 ? matches[0][0] : null;
}

export function explicitlyAcceptedEducation(message: string): boolean {
  const words = normalize(message);
  return /^(?:sim(?: faz sentido)?|faz sentido|pode prosseguir|quero prosseguir)(?:$| (?:quero|vamos|pode|gostaria) )/.test(words)
    && !/\b(?:nao|mas|porem|talvez|se)\b/.test(words);
}

const stateNames: Record<string, string> = {
  AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
  ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul',
  MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí',
  RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima',
  SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
};

export function missingFields(facts: CommercialFacts): Array<'missingName' | 'missingBill' | 'missingAddress' | 'missingCity' | 'missingState'> {
  return [
    ...(!facts.name ? ['missingName' as const] : []),
    ...(!facts.bill ? ['missingBill' as const] : []),
    ...(!fullAddress(facts.address) ? ['missingAddress' as const] : []),
    ...(!facts.city ? ['missingCity' as const] : []),
    ...(!facts.uf ? ['missingState' as const] : []),
  ];
}

export function mergeFacts(previous: CommercialFacts, result: CommercialInterpretation, message: string, image: boolean): CommercialFacts {
  const evidence = text(result.billEvidence);
  const parsed = typeof result.bill === 'number' ? result.bill : 0;
  const values = [...evidence.matchAll(/\d+(?:[.,]\d+)*/g)].map(match => {
    const token = match[0];
    return Number(token.includes(',') ? token.replaceAll('.', '').replace(',', '.') : /^\d{1,3}(\.\d{3})+$/.test(token) ? token.replaceAll('.', '') : token);
  });
  const supportedBill = (image && normalize(evidence) === 'fatura')
    || (!!witnessed(evidence, message, 180) && !/\bkwh\b/i.test(evidence) && values.includes(parsed));
  const declaredAddress = witnessed(result.address, message, 300);
  const address = fullAddress(declaredAddress) ? declaredAddress : !previous.address ? explicitStreetAddress(message) : null;
  const distinctAddress = address && fullAddress(address);
  const city = witnessed(result.city, message, 100);
  const uf = text(result.uf).toUpperCase();
  const confirmedUf = stateNames[uf] && (witnessed(uf, message, 2) || witnessed(stateNames[uf], message, 40));
  return {
    name: usableLeadName(witnessed(result.name, message, 100)) || previous.name,
    bill: parsed > 0 && parsed <= 100_000_000 && supportedBill ? Math.round(parsed * 100) / 100 : previous.bill,
    address: distinctAddress ? address : previous.address,
    city: city ?? previous.city,
    uf: confirmedUf ? uf : previous.uf,
  };
}

export function appointmentOptions(slots: string[], timeZone: string): string[] {
  if (!slots[0]) return [];
  const first = slots[0];
  const part = (time: string) => getZonedDateParts(new Date(time), timeZone);
  const firstPart = part(first);
  const sameDay = (time: string) => {
    const slot = part(time);
    return slot.year === firstPart.year && slot.month === firstPart.month && slot.day === firstPart.day;
  };
  const separated = (time: string) => Date.parse(time) - Date.parse(first) >= 120 * 60_000;
  const second = slots.find(time => sameDay(time) && separated(time) && (part(time).hour < 12) !== (firstPart.hour < 12))
    ?? slots.find(time => sameDay(time) && separated(time))
    ?? slots.find(separated);
  return second ? [first, second] : [first];
}

export function confirmedSlot<T extends { time: string; label: string }>(
  slots: T[], answer: CommercialInterpretation, message: string, timeZone: string,
): T | undefined {
  if (answer.intent === 'yes' && slots.length === 1) return slots[0];
  if (answer.intent !== 'slot' || !Number.isInteger(answer.slot)) return;
  const evidence = witnessed(answer.slotEvidence, message, 120);
  const proposed = slots[Number(answer.slot) - 1];
  if (!evidence || !proposed) return;
  const words = normalize(evidence);
  if (/\bprimeir[oa]\b/.test(words)) return proposed === slots[0] ? proposed : undefined;
  if (/\bsegund[oa]\b/.test(words) && !words.includes('feira') && !/\d/.test(words)) return proposed === slots[1] ? proposed : undefined;
  const time = evidence.match(/\b([01]?\d|2[0-3])\s*(?:h(?:oras?)?\s*([0-5]\d)?|:\s*([0-5]\d))\b/i);
  const matches = slots.filter(slot => {
    const parts = getZonedDateParts(new Date(slot.time), timeZone);
    if (time) return parts.hour === Number(time[1]) && parts.minute === Number(time[2] ?? time[3] ?? 0);
    if (/\bmanha\b/.test(words)) return parts.hour < 12;
    if (/\btarde\b/.test(words)) return parts.hour >= 12;
    return false;
  });
  return matches.length === 1 && matches[0] === proposed ? proposed : undefined;
}

export function localDay(date: Date, timeZone: string) {
  const parts = getZonedDateParts(date, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day) / 86400000;
}

export function confirmationDueAt(start: string, clock: string, timeZone: string, now: Date): string {
  const appointment = new Date(start);
  const { year, month, day } = getZonedDateParts(appointment, timeZone);
  const [hour, minute] = clock.split(':').map(Number);
  const preferred = zonedDateTimeToUtc(year, month, day, hour, minute, 0, timeZone).getTime();
  const latest = appointment.getTime() - 30 * 60_000;
  return new Date(Math.min(appointment.getTime() - 1, Math.max(now.getTime(), Math.min(preferred, latest)))).toISOString();
}

type Point = { lat: number; lon: number };
export function distanceBetween(a: Point, b: Point) {
  const radians = Math.PI / 180;
  const haversine = Math.sin((b.lat - a.lat) * radians / 2) ** 2
    + Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin((b.lon - a.lon) * radians / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export async function classifyDistance(facts: CommercialFacts, company: any, maximum: number | null): Promise<'inside' | 'outside' | 'unknown'> {
  const key = Deno.env.get('GOOGLE_GEOCODING_API_KEY') || Deno.env.get('GOOGLE_MAPS_API_KEY');
  if (!maximum || !key || !facts.city || !facts.uf || !facts.address || !company?.headquarters_address
    || !company.headquarters_city || !company.headquarters_state) return 'unknown';
  const [home, site] = await Promise.all([
    geocodeCommercialAddress(company.headquarters_address, company.headquarters_city, company.headquarters_state, key),
    geocodeCommercialAddress(facts.address, facts.city, facts.uf, key),
  ]);
  return !home || !site ? 'unknown' : distanceBetween(home, site) <= maximum ? 'inside' : 'outside';
}

async function geocodeCommercialAddress(address: string, city: string, uf: string, key: string): Promise<Point | null> {
  const query = new URL('https://maps.googleapis.com/maps/api/geocode/json');
  query.search = new URLSearchParams({ address: `${address}, ${city}, ${uf}, Brasil`, language: 'pt-BR', region: 'br', key }).toString();
  try {
    const response = await fetch(query, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const { status, results } = await response.json();
    const selected = results?.[0];
    if (status !== 'OK' || selected?.partial_match || !['ROOFTOP', 'RANGE_INTERPOLATED'].includes(selected?.geometry?.location_type)) return null;
    const parts: Array<{ types: string[]; long_name: string; short_name: string }> = selected.address_components ?? [];
    const locality = parts.filter(part => part.types.some(type => ['locality', 'administrative_area_level_2'].includes(type)));
    const state = parts.find(part => part.types.includes('administrative_area_level_1'));
    if (!locality.some(part => normalize(part.long_name) === normalize(city)) || normalize(state?.short_name || '') !== normalize(uf)) return null;
    const { lat, lng: lon } = selected.geometry.location ?? {};
    return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  } catch {
    return null;
  }
}
