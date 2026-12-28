import { beforeEach, describe, expect, it } from 'vitest'
import { useProjectsStore } from '../projects-store'

const project = { id: 'p1', name: 'Punt', key: 'PUNT', color: '#f59e0b', description: 'Tracker' }

describe('projects store: updateProject', () => {
  beforeEach(() => {
    useProjectsStore.setState({ projects: [project], isLoading: false, error: null })
  })

  it('applies the fields that are provided', () => {
    useProjectsStore.getState().updateProject('p1', { name: 'Renamed', description: null })

    expect(useProjectsStore.getState().getProject('p1')).toMatchObject({
      name: 'Renamed',
      description: null,
      key: 'PUNT',
    })
  })

  it('keeps the current value of a field passed as undefined', () => {
    // Saving Project Details without changing the key sends `key: undefined`.
    useProjectsStore.getState().updateProject('p1', { name: 'Renamed', key: undefined })

    const updated = useProjectsStore.getState().getProject('p1')
    expect(updated?.key).toBe('PUNT')
    expect(updated?.name).toBe('Renamed')
    // The settings shell looks the project up by key and redirects home when it is gone.
    expect(useProjectsStore.getState().getProjectByKey('PUNT')?.id).toBe('p1')
  })
})
