// The bill of materials, derived from the layout every time (never stored, so
// it can't drift from the scene), with prices only for users entitled to them.
import { canSeePrices, priceCountry } from './auth/entitlements.ts';
import type { User } from './auth/user.ts';
import { catalogueSystem, type ItemType, type Variant } from './adapters/catalogue.ts';
import { pricingSystem } from './adapters/pricing.ts';
import type { Item, Project } from './projects.ts';
import type { Systems } from './registry.ts';

export interface BomLine {
  variantCode: string;
  type: ItemType;
  description?: string; // from the catalogue, when it answers
  quantity: number;
  itemIds: string[];
  price?: LinePrice;    // only for users who may see prices
}

export interface LinePrice {
  status: 'ok' | 'stale' | 'unavailable';
  currency?: string;
  unitPrice?: number;
  lineTotal?: number;
  leadTimeDays?: number;
  validUntil?: string;
  reason?: string;
}

export interface BomPricing {
  status: 'ok' | 'partial' | 'unavailable' | 'not_permitted';
  currency?: string;
  total?: number;
  complete?: boolean; // false when some lines have no price
  longestLeadTime?: { days: number; variantCode: string; itemIds: string[] };
}

export interface Bom {
  projectId: string;
  version: number;
  lines: BomLine[];
  pricing: BomPricing;
}

const TYPE_ORDER: Record<ItemType, number> = { cabinet: 0, drive: 1, panel: 2 };

// Items grouped by variant: one line per variant.
export function bomLines(items: Item[]): BomLine[] {
  const lines = new Map<string, BomLine>();
  for (const item of items) {
    const line = lines.get(item.variantCode);
    if (line) {
      line.quantity++;
      line.itemIds.push(item.id);
    } else {
      lines.set(item.variantCode, { variantCode: item.variantCode, type: item.type, quantity: 1, itemIds: [item.id] });
    }
  }
  return [...lines.values()].sort(
    (a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.variantCode.localeCompare(b.variantCode),
  );
}

export async function buildBom(project: Project, user: User, systems: Systems, deadline: number): Promise<Bom> {
  const lines = bomLines(project.items);
  const entitled = canSeePrices(user);
  const priceList = { country: priceCountry(user), customerGroup: project.customerGroup };
  const catalogue = systems.get(catalogueSystem);
  const pricing = systems.get(pricingSystem);

  await Promise.all(
    lines.map(async (line) => {
      const variant = await catalogue.variant(line.variantCode, deadline);
      if (variant.status !== 'unavailable') line.description = describe(variant.value);
      if (!entitled) return;
      // Background priority: a sidebar selection goes before a BOM in the ERP queue.
      const quote = await pricing.quote(line.variantCode, priceList, deadline, 'background');
      line.price =
        quote.status === 'unavailable'
          ? { status: 'unavailable', reason: quote.reason }
          : {
              status: quote.status,
              currency: quote.value.currency,
              unitPrice: quote.value.unitPrice,
              lineTotal: money(quote.value.unitPrice * line.quantity, quote.value.currency),
              leadTimeDays: quote.value.leadTimeDays,
              validUntil: quote.value.validUntil,
              ...(quote.status === 'stale' ? { reason: quote.reason } : {}),
            };
    }),
  );

  return { projectId: project.id, version: project.version, lines, pricing: entitled ? summarise(lines) : { status: 'not_permitted' } };
}

function summarise(lines: BomLine[]): BomPricing {
  const priced = lines.filter((line) => line.price?.lineTotal !== undefined);
  if (priced.length === 0) return { status: 'unavailable', complete: false };
  const currency = priced[0]!.price!.currency!;
  const longest = priced.reduce((a, b) => (b.price!.leadTimeDays! > a.price!.leadTimeDays! ? b : a));
  return {
    status: priced.length === lines.length ? 'ok' : 'partial',
    currency,
    total: money(priced.reduce((sum, line) => sum + line.price!.lineTotal!, 0), currency),
    complete: priced.length === lines.length,
    longestLeadTime: { days: longest.price!.leadTimeDays!, variantCode: longest.variantCode, itemIds: longest.itemIds },
  };
}

function describe(variant: Variant): string {
  const details = variant.ratedPowerKw
    ? [`frame ${variant.frame}`, `${variant.ratedPowerKw} kW`]
    : [`${variant.dimensionsMm.w} mm wide`];
  return [variant.productName, ...details].join(', ');
}

// Rounded to the currency's usual decimals (2 for EUR, 0 for VND).
export function money(amount: number, currency: string): number {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const factor = 10 ** digits;
  return Math.round(amount * factor) / factor;
}
