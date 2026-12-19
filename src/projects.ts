// Projects and their layouts. In production the host projects API owns these,
// and this store is replaced by an adapter that reads and writes through it
// (with the host's version check in place of `rev`). Here a store stands in for
// it: in memory, or in Redis so that every replica sees the same layout.
import { readFileSync } from 'node:fs';
import type { ItemType } from './adapters/catalogue.ts';
import type { SizingInput } from './adapters/sizing.ts';

export interface Item {
  id: string;   // stable across re-sizes: the key that links scene, sizing, BOM and price
  type: ItemType;
  variantCode: string;
  modelId: string; // the 3D model reference; its files and levels of detail come from the catalogue
  position: { x: number; z: number };
  rotation: number;
  sizingInput?: SizingInput; // drives only
  rev: number;  // goes up on every change to this item
}

export interface Project {
  id: string;
  name: string;
  country: string;       // where the plant is
  customerGroup: string; // picks the price list with the user's country
  version: number;       // goes up on every change to the project
  items: Item[];
}

export type ItemChanges = Partial<Pick<Item, 'variantCode' | 'modelId' | 'sizingInput'>>;
// 'unavailable': the store can't be written now (Redis is down); nothing changed.
export type UpdateResult = { project: Project; item: Item } | 'not_found' | 'conflict' | 'unavailable';

export interface ProjectStore {
  get(id: string): Promise<Project | undefined>;
  // Change one item, but only if nobody changed it since `expectedRev`.
  updateItem(projectId: string, itemId: string, expectedRev: number, changes: ItemChanges): Promise<UpdateResult>;
}

// Applies a change to a copy of the project: the logic both stores share.
export function applyChange(project: Project, itemId: string, expectedRev: number, changes: ItemChanges): UpdateResult {
  const next = structuredClone(project);
  const item = next.items.find((i) => i.id === itemId);
  if (!item) return 'not_found';
  if (item.rev !== expectedRev) return 'conflict';
  Object.assign(item, structuredClone(changes));
  item.rev++;
  next.version++;
  return { project: next, item: structuredClone(item) };
}

export class MemoryProjectStore implements ProjectStore {
  readonly #projects = new Map<string, Project>();

  constructor(projects: Project[]) {
    for (const project of projects) this.#projects.set(project.id, structuredClone(project));
  }

  async get(id: string): Promise<Project | undefined> {
    const project = this.#projects.get(id);
    return project && structuredClone(project);
  }

  async updateItem(projectId: string, itemId: string, expectedRev: number, changes: ItemChanges): Promise<UpdateResult> {
    const project = this.#projects.get(projectId);
    if (!project) return 'not_found';
    const result = applyChange(project, itemId, expectedRev, changes);
    if (typeof result !== 'string') this.#projects.set(projectId, structuredClone(result.project));
    return result;
  }
}

export function loadProjects(file = new URL('../data/projects.json', import.meta.url)): Project[] {
  return (JSON.parse(readFileSync(file, 'utf8')) as { projects: Project[] }).projects;
}

export async function findItem(store: ProjectStore, projectId: string, itemId: string): Promise<{ project: Project; item: Item } | string> {
  const project = await store.get(projectId);
  if (!project) return `No project ${projectId}.`;
  const item = project.items.find((i) => i.id === itemId);
  if (!item) return `No item ${itemId} in project ${projectId}.`;
  return { project, item };
}

// How an item is named in responses.
export function itemSummary(item: Item) {
  return { id: item.id, type: item.type, variantCode: item.variantCode, modelId: item.modelId, rev: item.rev };
}
