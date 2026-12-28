/**
 * The sort of a section of the sprint/backlog table.
 *
 * A section lists its tickets by rank unless a column header is sorted. That
 * sort is the section's own, or, with the "unified sort" setting, one sort
 * for every section (kept in the backlog store). Code that needs to know what
 * a section shows, or to show its manual order, asks here, so that nobody
 * clears the one sort while the other is the one in effect.
 */

import { type SortConfig, useBacklogStore } from '@/stores/backlog-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useSprintStore } from '@/stores/sprint-store'

/** The sort the section shows now; null: the manual order (by rank). */
export function effectiveSectionSort(sectionId: string): SortConfig | null {
  return useSettingsStore.getState().unifiedSort
    ? useBacklogStore.getState().sort
    : useSprintStore.getState().getSprintSort(sectionId)
}

/**
 * Show the section in its manual order: clear the sort that is in effect for
 * it. With the unified sort that is the sort of every section, because there
 * is only the one.
 *
 * @returns whether a sort was cleared
 */
export function showManualOrder(sectionId: string): boolean {
  if (effectiveSectionSort(sectionId) === null) return false
  if (useSettingsStore.getState().unifiedSort) {
    useBacklogStore.getState().setSort(null)
  } else {
    useSprintStore.getState().setSprintSort(sectionId, null)
  }
  return true
}
