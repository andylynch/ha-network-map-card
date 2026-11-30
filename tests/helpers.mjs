import { readFileSync, existsSync } from 'node:fs';
import { fromHass, buildGraph } from '../src/model.js';

export function loadHass(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url)));
}
export function graphOf(h, overrides = {}) {
  return buildGraph(fromHass(h, { ...h.extras, ...overrides }));
}
export const localFixture = new URL('../fixtures-local/hass.json', import.meta.url);
export const hasLocal = existsSync(localFixture);
