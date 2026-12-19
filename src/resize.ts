// Re-size one drive: run sizing with the new motor data and, if the
// recommended variant changes, switch the item to it (variant and 3D model in
// one write) and report what that does to the BOM and, if allowed, the price.
//
// Nothing is written unless sizing and the catalogue both answered: the layout
// must never hold a variant without its model.
//
// It's split in two so the assistant can propose a re-size without making it:
// planResize asks the systems, applyResize writes. resizeItem does both.
import { catalogueSystem, type Variant } from './adapters/catalogue.ts';
import { pricingSystem } from './adapters/pricing.ts';
import { type SizingInput, type SizingResult, sizingSystem } from './adapters/sizing.ts';
import { canSeePrices, priceCountry } from './auth/entitlements.ts';
import type { TokenSource } from './auth/token-exchange.ts';
import type { User } from './auth/user.ts';
import { bomLines, money } from './bom.ts';
import type { Item, Project, ProjectStore } from './projects.ts';
import type { Systems } from './registry.ts';

export interface ResizeRequest {
  motorPowerKw?: number;
  voltage?: number;
  loadPercent?: number;
  itemRev?: number; // the item's rev the client last saw; a change since then is a conflict
}

export interface ResizeContext {
  project: Project;
  item: Item;
  user: User;
  tokens: TokenSource;
  systems: Systems;
  store: ProjectStore;
  deadline: number;
}

export interface ResizePlan {
  input: SizingInput;
  sizing: SizingResult;
  variant?: Variant; // the new variant; absent when sizing keeps the current one
  expectedRev: number;
}

export type ResizeFailure = { ok: false; status: number; error: string; message: string; retryAfterMs?: number };
export type ResizeResult = { ok: true; body: Record<string, unknown> } | ResizeFailure;

export async function resizeItem(ctx: ResizeContext, request: ResizeRequest): Promise<ResizeResult> {
  const planned = await planResize(ctx, request);
  return planned.ok ? applyResize(ctx, planned.plan) : planned;
}

// Steps 1 to 3: ask sizing and the catalogue. Writes nothing.
export async function planResize(
  ctx: ResizeContext,
  request: ResizeRequest,
): Promise<{ ok: true; plan: ResizePlan } | ResizeFailure> {
  const { item, tokens, systems, deadline } = ctx;
  if (item.type !== 'drive') {
    return { ok: false, status: 422, error: 'not_a_drive', message: `${item.id} is a ${item.type}; only drives are sized.` };
  }
  const expectedRev = request.itemRev ?? item.rev;
  if (expectedRev !== item.rev) return conflict(item);

  const input = { ...item.sizingInput, ...pick(request) };
  if (input.motorPowerKw === undefined || input.voltage === undefined || input.loadPercent === undefined) {
    return { ok: false, status: 422, error: 'incomplete_input', message: 'motorPowerKw, voltage and loadPercent are all needed.' };
  }
  const sizingInput: SizingInput = { motorPowerKw: input.motorPowerKw, voltage: input.voltage, loadPercent: input.loadPercent };

  // 1. Sizing. Only a current answer will do for a write, not a stale one.
  const sizing = await systems.get(sizingSystem).size(sizingInput, tokens, deadline, 'interactive');
  if (sizing.status !== 'ok') {
    if (sizing.status === 'unavailable' && sizing.reason === 'rejected') {
      const detail = sizing.detail as { message?: string } | undefined;
      return { ok: false, status: 422, error: 'no_variant', message: detail?.message ?? 'The sizing tool found no drive for this load.' };
    }
    if (sizing.status === 'unavailable' && sizing.reason === 'unauthorized') {
      return { ok: false, status: 403, error: 'not_permitted', message: `The sizing tool refused this user (${sizing.message}); nothing was changed.` };
    }
    const timedOut = sizing.status === 'unavailable' && sizing.reason === 'timeout';
    return {
      ok: false,
      status: timedOut ? 504 : 503,
      error: 'sizing_unavailable',
      message: `The sizing tool didn't answer (${sizing.reason}); nothing was changed.`,
      retryAfterMs: sizing.status === 'unavailable' ? sizing.retryAfterMs : undefined,
    };
  }
  const result = sizing.value;

  // 2. Same variant: the item stays; only the new motor data will be stored.
  if (result.variantCode === item.variantCode) return { ok: true, plan: { input: sizingInput, sizing: result, expectedRev } };

  // 3. New variant: its 3D model comes from the catalogue.
  const found = await systems.get(catalogueSystem).variant(result.variantCode, deadline);
  if (found.status === 'unavailable') {
    return {
      ok: false,
      status: 503,
      error: 'catalogue_unavailable',
      message: `The catalogue didn't answer for ${result.variantCode} (${found.reason}); nothing was changed.`,
    };
  }
  return { ok: true, plan: { input: sizingInput, sizing: result, variant: found.value, expectedRev } };
}

// Step 4: one write (variant, model and motor data together), then what it did
// to the BOM and, if the user may see prices, to the price.
export async function applyResize(ctx: ResizeContext, plan: ResizePlan): Promise<ResizeResult> {
  const { project, item, store } = ctx;
  const { variant } = plan;
  const changes = variant ? { variantCode: variant.code, modelId: variant.model.id, sizingInput: plan.input } : { sizingInput: plan.input };
  const saved = await store.updateItem(project.id, item.id, plan.expectedRev, changes);
  if (saved === 'conflict') return conflict(item);
  if (saved === 'not_found') return { ok: false, status: 404, error: 'not_found', message: `${item.id} no longer exists.` };
  if (saved === 'unavailable') {
    return {
      ok: false,
      status: 503,
      error: 'store_unavailable',
      message: "The layout can't be saved right now; nothing was changed. Try again shortly.",
      retryAfterMs: 2000,
    };
  }

  if (!variant) {
    return {
      ok: true,
      body: {
        changed: false,
        item: saved.item,
        sizing: describeSizing(plan.sizing),
        bomChange: { lines: [] },
        projectVersion: saved.project.version,
      },
    };
  }
  return {
    ok: true,
    body: {
      changed: true,
      item: saved.item,
      previous: { variantCode: item.variantCode, modelId: item.modelId },
      model: variant.model, // so the frontend can swap the 3D model straight away
      sizing: describeSizing(plan.sizing),
      bomChange: await bomChange(ctx, project.items, saved.project.items, variant.code),
      projectVersion: saved.project.version,
    },
  };
}

// What applyResize would do, without doing it: the assistant's proposal.
export async function previewResize(ctx: ResizeContext, plan: ResizePlan): Promise<Record<string, unknown>> {
  const { project, item } = ctx;
  const { variant } = plan;
  if (!variant) return { changed: false, itemId: item.id, sizing: describeSizing(plan.sizing), bomChange: { lines: [] } };
  const after = project.items.map((i) => (i.id === item.id ? { ...i, variantCode: variant.code } : i));
  return {
    changed: true,
    itemId: item.id,
    from: { variantCode: item.variantCode, modelId: item.modelId },
    to: { variantCode: variant.code, modelId: variant.model.id },
    sizing: describeSizing(plan.sizing),
    bomChange: await bomChange(ctx, project.items, after, variant.code),
  };
}

async function bomChange(ctx: ResizeContext, before: Item[], after: Item[], toCode: string) {
  const change: Record<string, unknown> = { lines: bomDiff(before, after) };
  if (canSeePrices(ctx.user)) change.price = await priceChange(ctx, ctx.item.variantCode, toCode);
  return change;
}

// Lines whose quantity changed.
export function bomDiff(before: Item[], after: Item[]) {
  const count = (items: Item[]) => new Map(bomLines(items).map((line) => [line.variantCode, line.quantity]));
  const was = count(before);
  const now = count(after);
  return [...new Set([...was.keys(), ...now.keys()])]
    .map((variantCode) => ({ variantCode, quantityBefore: was.get(variantCode) ?? 0, quantityAfter: now.get(variantCode) ?? 0 }))
    .filter((line) => line.quantityBefore !== line.quantityAfter);
}

async function priceChange(ctx: ResizeContext, fromCode: string, toCode: string) {
  const priceList = { country: priceCountry(ctx.user), customerGroup: ctx.project.customerGroup };
  const pricing = ctx.systems.get(pricingSystem);
  const [from, to] = await Promise.all([fromCode, toCode].map((code) => pricing.quote(code, priceList, ctx.deadline, 'interactive')));
  if (from!.status === 'unavailable' || to!.status === 'unavailable') {
    return { status: 'unavailable', message: 'The price change will show once the ERP answers.' };
  }
  return {
    status: from!.status === 'stale' || to!.status === 'stale' ? 'stale' : 'ok',
    currency: to!.value.currency,
    unitPriceBefore: from!.value.unitPrice,
    unitPriceAfter: to!.value.unitPrice,
    difference: money(to!.value.unitPrice - from!.value.unitPrice, to!.value.currency),
    leadTimeDaysBefore: from!.value.leadTimeDays,
    leadTimeDaysAfter: to!.value.leadTimeDays,
  };
}

function describeSizing(result: SizingResult) {
  const { runId, variantCode, frame, ratedPowerKw, utilisationPercent, input } = result;
  return { runId, variantCode, frame, ratedPowerKw, utilisationPercent, input };
}

function pick(request: ResizeRequest): Partial<SizingInput> {
  const out: Partial<SizingInput> = {};
  if (request.motorPowerKw !== undefined) out.motorPowerKw = request.motorPowerKw;
  if (request.voltage !== undefined) out.voltage = request.voltage;
  if (request.loadPercent !== undefined) out.loadPercent = request.loadPercent;
  return out;
}

function conflict(item: Item): ResizeFailure {
  return { ok: false, status: 409, error: 'conflict', message: `${item.id} was changed by someone else; reload it and try again.` };
}
