// service-dedupe.util.ts (or at top-level of your existing service/flow file)
export const dedupeServices = <
  T extends { id?: string; name?: string | null; basePrice?: number | string | null },
>(
  services: T[],
): T[] => {
  const seen = new Map<string, T>();

  for (const svc of services ?? []) {
    const normalizedName = (svc.name ?? '').trim().toLowerCase();

    let normalizedPrice = '';
    if (svc.basePrice !== null && svc.basePrice !== undefined && svc.basePrice !== '') {
      const cleanedPrice =
        typeof svc.basePrice === 'string'
          ? svc.basePrice.replace(/,/g, '').trim()
          : svc.basePrice;

      if (cleanedPrice !== '') {
        const numericPrice = Number(cleanedPrice);
        normalizedPrice = Number.isNaN(numericPrice)
          ? String(cleanedPrice)
          : numericPrice.toFixed(2);
      }
    }

    const key = `${normalizedName}::${normalizedPrice}`;
    if (!seen.has(key)) {
      seen.set(key, svc);
    }
  }
  return Array.from(seen.values());
};