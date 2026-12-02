import municipalityCoordinates from '../solar-resource/municipality-coordinates.json' with { type: 'json' };

type Coordinates = [number, number];
const municipalities = municipalityCoordinates as Record<string, Record<string, Coordinates>>;
const stateNames: Record<string, string> = {
    AC: 'acre', AL: 'alagoas', AP: 'amapa', AM: 'amazonas', BA: 'bahia', CE: 'ceara', DF: 'distrito federal',
    ES: 'espirito santo', GO: 'goias', MA: 'maranhao', MT: 'mato grosso', MS: 'mato grosso do sul',
    MG: 'minas gerais', PA: 'para', PB: 'paraiba', PR: 'parana', PE: 'pernambuco', PI: 'piaui',
    RJ: 'rio de janeiro', RN: 'rio grande do norte', RS: 'rio grande do sul', RO: 'rondonia', RR: 'roraima',
    SC: 'santa catarina', SP: 'sao paulo', SE: 'sergipe', TO: 'tocantins',
};
const statePrefixes = Object.entries(stateNames).sort(([, a], [, b]) => b.length - a.length);

const normalize = (value: string) => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

const displayName = (name: string) => name.split(/\s+/).map((word, index) =>
    index > 0 && /^(?:de|da|do|das|dos|e)$/i.test(word) ? word.toLowerCase()
        : word[0].toUpperCase() + word.slice(1),
).join(' ');

function distanceKm([lat1, lon1]: Coordinates, [lat2, lon2]: Coordinates) {
    const toRad = (degrees: number) => degrees * Math.PI / 180;
    const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function resolveGeocodedServiceArea(
    text: string,
    company: { headquarters_city?: string | null; headquarters_state?: string | null; service_radius_km?: number | null } | null,
    answeringCity = false,
) {
    const headquarters = String(company?.headquarters_city || '').trim();
    const homeUf = String(company?.headquarters_state || '').trim().toUpperCase();
    const home = municipalities[homeUf]?.[normalize(headquarters)];
    if (!home) return null;

    const explicit = text.match(/\b(?:sou de|falo de|moro em|estou em|estamos em|(?:a instalação|o imóvel|minha casa) fica em|atendem? em|atende (?:no|na))\s+([^.!?\r\n]+)/iu)?.[1];
    const place = String(explicit || (answeringCity ? text : '')).trim();
    if (!place) return null;
    const originalWords = place.split(/[\s,/()]+/).filter(word => normalize(word));
    const words = normalize(place).split(' ');
    const radius = typeof company?.service_radius_km === 'number' && company.service_radius_km > 0
        ? company.service_radius_km : null;

    for (let length = Math.min(words.length, 7); length > 0; length--) {
        const cityKey = words.slice(0, length).join(' ');
        const candidates = Object.keys(municipalities).filter(uf => municipalities[uf][cityKey]);
        if (!candidates.length) continue;
        const suffix = words.slice(length).join(' ').replace(/^(?:no|na|estado de)\s+/, '');
        const firstSuffixWord = suffix.split(' ')[0].toUpperCase();
        const statedUf = Object.hasOwn(municipalities, firstSuffixWord) ? firstSuffixWord
            : statePrefixes.find(([, name]) => suffix === name || suffix.startsWith(name + ' '))?.[0] ?? null;
        if (statedUf && !candidates.includes(statedUf)) {
            return { kind: 'unresolved' as const, city: null, uf: null, distance: null, assumedUf: false, headquarters };
        }
        const closeCandidates = radius === null ? [] : candidates.filter(uf =>
            distanceKm(home, municipalities[uf][cityKey]) <= radius);
        const uf = statedUf || (candidates.length === 1 ? candidates[0]
            : closeCandidates.length === 1 ? closeCandidates[0] : null);
        if (!uf) return { kind: 'unresolved' as const, city: null, uf: null, distance: null, assumedUf: false, headquarters };

        const distance = distanceKm(home, municipalities[uf][cityKey]);
        const sameCity = uf === homeUf && cityKey === normalize(headquarters);
        const city = sameCity ? headquarters : displayName(originalWords.slice(0, length).join(' '));
        return {
            kind: sameCity ? 'headquarters' as const
                : radius !== null ? (distance <= radius ? 'confirmed' as const : 'outside_radius' as const)
                : 'unconfirmed' as const,
            city, uf, distance: Math.round(distance), assumedUf: !statedUf && candidates.length > 1, headquarters, radius,
        };
    }
    return explicit ? { kind: 'unresolved' as const, city: null, uf: null, distance: null, assumedUf: false, headquarters } : null;
}
