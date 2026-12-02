import { describe, expect, it } from 'vitest';
import { resolveGeocodedServiceArea } from '../../supabase/functions/ai-pipeline-agent/serviceAreaGeocode';

const company = {
  headquarters_city: 'Astorga',
  headquarters_state: 'PR',
  service_radius_km: 100,
};

describe('agent service area municipal geocoding', () => {
  it('uses PR as the local candidate for the exact Maria Lúcia message and measures proximity', () => {
    expect(resolveGeocodedServiceArea('Bom dia sou de Sarandi', company)).toMatchObject({
      kind: 'confirmed', city: 'Sarandi', uf: 'PR', distance: 32, assumedUf: true,
    });
  });

  it('uses an explicit state for homonyms and leaves distant coverage open', () => {
    for (const message of ['Sou de Sarandi, RS', 'Sou de Sarandi, no Rio Grande do Sul']) {
      expect(resolveGeocodedServiceArea(message, company)).toMatchObject({
        kind: 'outside_radius', city: 'Sarandi', uf: 'RS', assumedUf: false,
      });
    }
  });

  it('looks up city-only replies, preserves compound names and leaves unknown locations unresolved', () => {
    expect(resolveGeocodedServiceArea('Maringá', company, true)).toMatchObject({ kind: 'confirmed', uf: 'PR' });
    expect(resolveGeocodedServiceArea('Moro em São José dos Pinhais, PR', company)).toMatchObject({
      kind: 'outside_radius', city: 'São José dos Pinhais', uf: 'PR',
    });
    expect(resolveGeocodedServiceArea('Sou de Cidade Inventada', company)?.kind).toBe('unresolved');
    expect(resolveGeocodedServiceArea('Sou de Sarandi, SP', company)?.kind).toBe('unresolved');
  });

  it('leaves coverage unconfirmed without a radius, even with a legacy summary', () => {
    const legacyCompany = { ...company, service_radius_km: null, service_area_summary: 'Sarandi/PR' };
    expect(resolveGeocodedServiceArea('Sou de Sarandi, PR', legacyCompany))
      .toMatchObject({ kind: 'unconfirmed', distance: 32, assumedUf: false });
    expect(resolveGeocodedServiceArea('Onde fica a empresa?', company)).toBeNull();
  });

  it('uses the saved radius across state borders and checks distance instead of the state', () => {
    const configured = { ...company, service_radius_km: 100 };
    expect(resolveGeocodedServiceArea('Moro em Sandovalina, SP', configured)).toMatchObject({
      kind: 'confirmed', uf: 'SP', radius: 100,
    });
    expect(resolveGeocodedServiceArea('Moro em São José dos Pinhais, PR', configured)).toMatchObject({
      kind: 'outside_radius', uf: 'PR', radius: 100,
    });
    expect(resolveGeocodedServiceArea('Moro em Sarandi, PR', { ...configured, service_radius_km: 20 }))
      .toMatchObject({ kind: 'outside_radius', radius: 20 });
  });
});
