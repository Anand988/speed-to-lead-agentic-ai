import { dedupeServices } from '../src/common/utils/dedupe-services.utils.js';

describe('dedupeServices', () => {
  it('collapses duplicates across casing, whitespace, and numeric vs string prices', () => {
    const input = [
      { id: '1', name: 'Emergency Inverter Repair & Servicing', basePrice: 1500 },
      { id: '2', name: '  emergency inverter repair & servicing ', basePrice: '1500.00' },
      { id: '3', name: 'Emergency Inverter Repair & Servicing', basePrice: '1,500' },
      { id: '4', name: 'Emergency Inverter Repair & Servicing', basePrice: 2000 },
    ];

    const result = dedupeServices(input);


    expect(result).toHaveLength(2);
    expect(result.map((s) => s.id)).toEqual(['1', '4']);
  });

  it('handles null, undefined, and empty string names and prices without throwing', () => {
    const input = [
      { id: '1', name: null, basePrice: null },
      { id: '2', name: undefined, basePrice: undefined },
      { id: '3', name: '   ', basePrice: '' },
      { id: '4', name: 'Site Inspection', basePrice: 'Free' },
      { id: '5', name: ' site inspection ', basePrice: 'Free' },
    ];

    const result = dedupeServices(input);

    expect(result).toHaveLength(2);
    expect(result.map((s) => s.id)).toEqual(['1', '4']);
  });
});