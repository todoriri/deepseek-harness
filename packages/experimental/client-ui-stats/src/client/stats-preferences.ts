/** Browser-wide Statistics table preferences, shared by every Session and View instance. */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ContextMode } from './stats-aggregate.ts'
import type { StatsPreferences, ViewMode } from './stats-preferences-contract.ts'

export type { StatsPreferences, ViewMode } from './stats-preferences-contract.ts'

const INITIAL_PREFERENCES: StatsPreferences = {
  mode: 'newest',
  showTotals: false,
  showEvents: false,
  showContextDelta: false,
  contextMode: 'latest',
}

const VIEW_MODES: readonly ViewMode[] = ['newest', 'all', 'none']
const CONTEXT_MODES: readonly ContextMode[] = ['latest', 'cumulative']

/** The stored choice when it is one of `choices`, otherwise `fallback`. */
function storedChoice<T extends string>(choices: readonly T[], stored: unknown, fallback: T): T {
  return choices.find(choice => choice === stored) ?? fallback
}

/** The stored flag when it is a boolean, otherwise `fallback`. */
function storedFlag(stored: unknown, fallback: boolean): boolean {
  return typeof stored === 'boolean' ? stored : fallback
}

/**
 * Decode stored preferences field by field, so one malformed or missing choice
 * keeps its initial value without discarding the others.
 * @param value - the `JSON.parse` result of the stored text.
 * @returns the preferences, or undefined when the stored value is not a record.
 */
export function parseStatsPreferences(value: unknown): StatsPreferences | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const stored = new Map<string, unknown>(Object.entries(value))
  return {
    mode: storedChoice(VIEW_MODES, stored.get('mode'), INITIAL_PREFERENCES.mode),
    showTotals: storedFlag(stored.get('showTotals'), INITIAL_PREFERENCES.showTotals),
    showEvents: storedFlag(stored.get('showEvents'), INITIAL_PREFERENCES.showEvents),
    showContextDelta: storedFlag(stored.get('showContextDelta'), INITIAL_PREFERENCES.showContextDelta),
    contextMode: storedChoice(CONTEXT_MODES, stored.get('contextMode'), INITIAL_PREFERENCES.contextMode),
  }
}

/**
 * Create the persisted preferences of the Statistics table.
 * @returns A store that rehydrates the stored choices while it is constructed.
 */
export function createStatsPreferences(): SnapshotStore<StatsPreferences> {
  return createSnapshotStore<StatsPreferences>(INITIAL_PREFERENCES, {
    persist: { name: 'dsh.stats.preferences', parse: parseStatsPreferences },
  })
}
