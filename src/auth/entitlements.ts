// What a user may see, decided here on the server. Every response that could
// carry prices goes through these checks before any cache or system is asked.
import type { User } from './user.ts';

// Channel partners must never see prices. The whole ERP panel (price and lead
// time) is restricted, as in the workspace mock-up.
export function canSeePrices(user: User): boolean {
  return user.role === 'sales_engineer' || user.role === 'administrator';
}

// Which price list a user sees: their own country's.
export function priceCountry(user: User): string {
  return user.country;
}
