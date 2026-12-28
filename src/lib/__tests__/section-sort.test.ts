import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { useBacklogStore } from '@/stores/backlog-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useSprintStore } from '@/stores/sprint-store'
import { effectiveSectionSort, showManualOrder } from '../section-sort'

const byKey = { column: 'key', direction: 'desc' } as const
const byPriority = { column: 'priority', direction: 'asc' } as const

describe('the sort a section of the table shows', () => {
  beforeEach(() => {
    useSettingsStore.setState({ unifiedSort: false })
    useBacklogStore.setState({ sort: null })
    useSprintStore.setState({ sprintSorts: {} })
  })

  describe('each section with its own sort', () => {
    it('is the sort of that section', () => {
      useSprintStore.getState().setSprintSort('sprint-1', byPriority)
      useBacklogStore.setState({ sort: byKey })

      expect(effectiveSectionSort('sprint-1')).toEqual(byPriority)
      expect(effectiveSectionSort('sprint-2')).toBeNull()
    })

    it('showManualOrder clears that section only', () => {
      useSprintStore.getState().setSprintSort('sprint-1', byPriority)
      useSprintStore.getState().setSprintSort('sprint-2', byKey)

      expect(showManualOrder('sprint-1')).toBe(true)

      expect(effectiveSectionSort('sprint-1')).toBeNull()
      expect(effectiveSectionSort('sprint-2')).toEqual(byKey)
    })

    it('showManualOrder says when there was nothing to clear', () => {
      expect(showManualOrder('backlog')).toBe(false)
    })
  })

  describe('one sort for every section (the "unified sort" setting)', () => {
    beforeEach(() => {
      useSettingsStore.setState({ unifiedSort: true })
      useBacklogStore.setState({ sort: byKey })
    })

    it('is the shared sort, whatever the section kept for itself', () => {
      useSprintStore.getState().setSprintSort('sprint-1', byPriority)

      expect(effectiveSectionSort('sprint-1')).toEqual(byKey)
      expect(effectiveSectionSort('backlog')).toEqual(byKey)
    })

    it('showManualOrder for a sprint clears the shared sort: the one that hides the order', () => {
      // Clearing the sprint's own sort would change nothing on screen (PUNT-466 #6)
      expect(showManualOrder('sprint-1')).toBe(true)

      expect(useBacklogStore.getState().sort).toBeNull()
      expect(effectiveSectionSort('sprint-1')).toBeNull()
      expect(effectiveSectionSort('backlog')).toBeNull()
    })

    it('leaves the sort a section kept for itself alone', () => {
      useSprintStore.getState().setSprintSort('sprint-1', byPriority)

      showManualOrder('sprint-1')

      expect(useSprintStore.getState().getSprintSort('sprint-1')).toEqual(byPriority)
    })
  })
})

describe('ticket-context-menu.tsx', () => {
  const menu = readFileSync('src/components/board/ticket-context-menu.tsx', 'utf8')

  it('Move > Top / Bottom of a section shows the manual order through showManualOrder', () => {
    expect(menu).toMatch(/showManualOrder\(sectionKey\(section\.sprintId\)\)/)
    // Not a sort store of its own choosing
    expect(menu).not.toMatch(/setSprintSort\(|useBacklogStore/)
  })

  it('says so when it cleared a sort', () => {
    expect(menu).toMatch(/sortCleared \? 'Sort cleared to show it' : null/)
  })
})
