/**
 * `toCreateTicketInput` builds the request that creates a ticket (the create
 * dialog and paste both go through it). Whatever the server's create schema
 * accepts must be carried, or the field is silently lost on the way.
 */

import { describe, expect, it } from 'vitest'
import { createTicketSchema } from '@/lib/ticket-create'
import { toCreateTicketInput } from '@/lib/ticket-mutations'

/** One value for every field the create schema accepts. */
const FORM_DATA = {
  title: 'A ticket',
  description: 'Body',
  type: 'bug',
  priority: 'high',
  assigneeId: 'user-1',
  reporterId: 'user-2',
  sprintId: 'sprint-1',
  parentId: 'ticket-9',
  storyPoints: 5,
  estimate: '2d',
  resolution: 'Done',
  startDate: new Date('2026-01-02T00:00:00.000Z'),
  dueDate: new Date('2026-01-09T00:00:00.000Z'),
  environment: 'Production',
  affectedVersion: '1.0.0',
  fixVersion: '1.0.1',
  labelIds: ['label-1', 'label-2'],
  watcherIds: ['user-3'],
} as const

describe('toCreateTicketInput', () => {
  it('has a test value for every field of the create schema', () => {
    // A field added to the schema must be added to FORM_DATA (and carried)
    const schemaFields = Object.keys(createTicketSchema.shape).sort()
    expect([...Object.keys(FORM_DATA), 'columnId'].sort()).toEqual(schemaFields)
  })

  it('carries every field the create schema accepts', () => {
    const input = toCreateTicketInput('column-1', FORM_DATA)

    for (const field of Object.keys(createTicketSchema.shape)) {
      const expected =
        field === 'columnId' ? 'column-1' : FORM_DATA[field as keyof typeof FORM_DATA]
      expect(input, `field "${field}"`).toHaveProperty(field, expected)
    }
  })

  it('sends nothing the create schema does not accept', () => {
    const input = toCreateTicketInput('column-1', FORM_DATA)
    const accepted = new Set(Object.keys(createTicketSchema.shape))
    expect(Object.keys(input).filter((field) => !accepted.has(field))).toEqual([])
  })

  it('carries environment, versions and watchers of a pasted ticket', () => {
    // Paste passes a ticket: relations instead of id lists
    const input = toCreateTicketInput('column-1', {
      title: 'Copy',
      environment: 'Staging',
      affectedVersion: '2.0',
      fixVersion: '2.1',
      labels: [{ id: 'label-1' }],
      watchers: [{ id: 'user-3' }, { id: 'user-4' }],
    })

    expect(input).toMatchObject({
      environment: 'Staging',
      affectedVersion: '2.0',
      fixVersion: '2.1',
      labelIds: ['label-1'],
      watcherIds: ['user-3', 'user-4'],
    })
  })

  it('defaults what was left out', () => {
    expect(toCreateTicketInput('column-1', { title: 'Bare' })).toMatchObject({
      title: 'Bare',
      type: 'task',
      priority: 'medium',
      columnId: 'column-1',
      environment: null,
      affectedVersion: null,
      fixVersion: null,
      labelIds: [],
      watcherIds: [],
    })
  })

  it('is accepted by the create schema', () => {
    const input = JSON.parse(JSON.stringify(toCreateTicketInput('column-1', FORM_DATA)))
    expect(createTicketSchema.safeParse(input).success).toBe(true)
  })
})
