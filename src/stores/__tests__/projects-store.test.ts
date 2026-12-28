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

describe('projects store: setProjects', () => {
  const second = { id: 'p2', name: 'Other', key: 'OTH', color: '#22c55e', description: null }

  beforeEach(() => {
    useProjectsStore.setState({ projects: [project, second], isLoading: false, error: null })
  })

  it('applies a rename made elsewhere (same set of project ids)', () => {
    useProjectsStore.getState().setProjects([{ ...project, name: 'Renamed elsewhere' }, second])

    expect(useProjectsStore.getState().getProject('p1')?.name).toBe('Renamed elsewhere')
  })

  it.each([
    ['key', { key: 'NEW' }],
    ['color', { color: '#ef4444' }],
    ['description', { description: 'Changed' }],
    ['role', { role: 'admin' }],
    ['ticket count', { _count: { tickets: 7, members: 2 } }],
  ])('applies a changed %s', (_label, change) => {
    useProjectsStore.getState().setProjects([{ ...project, ...change }, second])

    expect(useProjectsStore.getState().getProject('p1')).toMatchObject(change)
  })

  it('skips the update when the server list says what the store already holds', () => {
    // Every component that calls useProjects() syncs the same data on mount;
    // an equal list must not produce a new state (PUNT-249).
    const before = useProjectsStore.getState().projects

    useProjectsStore.getState().setProjects([{ ...project }, { ...second }])

    expect(useProjectsStore.getState().projects).toBe(before)
  })

  it('treats equal counts as unchanged', () => {
    const counted = { ...project, _count: { tickets: 3, members: 2 } }
    useProjectsStore.setState({ projects: [counted] })
    const before = useProjectsStore.getState().projects

    useProjectsStore.getState().setProjects([{ ...project, _count: { tickets: 3, members: 2 } }])

    expect(useProjectsStore.getState().projects).toBe(before)
  })

  it('keeps an optimistic rename when the server already agrees with it', () => {
    useProjectsStore.getState().updateProject('p1', { name: 'Optimistic' })
    const before = useProjectsStore.getState().projects

    useProjectsStore.getState().setProjects([{ ...project, name: 'Optimistic' }, second])

    expect(useProjectsStore.getState().projects).toBe(before)
    expect(useProjectsStore.getState().getProject('p1')?.name).toBe('Optimistic')
  })

  it('still replaces the list when projects are added, removed or reordered', () => {
    useProjectsStore.getState().setProjects([second])
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p2'])

    useProjectsStore.getState().setProjects([second, project])
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p2', 'p1'])

    useProjectsStore.getState().setProjects([project, second])
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p1', 'p2'])
  })

  it('clears the loading and error flags even when the data is unchanged', () => {
    useProjectsStore.setState({ isLoading: true, error: 'boom' })

    useProjectsStore.getState().setProjects([project, second])

    expect(useProjectsStore.getState()).toMatchObject({ isLoading: false, error: null })
  })
})
