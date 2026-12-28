import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { invalidateQueriesShowingUser, mentionsUser } from '../user-references'

const USER = 'user-1'
const user = (id: string) => ({ id, name: id, avatar: null })

describe('mentionsUser', () => {
  it('finds the user in a list of user summaries', () => {
    expect(mentionsUser([user('user-2'), user(USER)], USER)).toBe(true)
    expect(mentionsUser([user('user-2')], USER)).toBe(false)
  })

  it('finds the user nested in members, tickets and pages of an infinite query', () => {
    const member = { id: 'member-1', userId: 'user-2', user: user(USER), role: { id: 'role-1' } }
    const ticket = {
      id: 'ticket-1',
      assignee: null,
      creator: user('user-2'),
      watchers: [user(USER)],
    }
    const pages = { pages: [{ entries: [{ id: 'a1', user: user(USER) }] }], pageParams: [null] }

    expect(mentionsUser([member], USER)).toBe(true)
    expect(mentionsUser([ticket], USER)).toBe(true)
    expect(mentionsUser(pages, USER)).toBe(true)
  })

  it('does not take a foreign key or a text that contains the id for the user', () => {
    // `assigneeId` without the embedded user shows nothing of them
    expect(mentionsUser([{ id: 'ticket-1', assigneeId: USER, title: USER }], USER)).toBe(false)
  })

  it('copes with data that is not a tree of objects', () => {
    expect(mentionsUser(undefined, USER)).toBe(false)
    expect(mentionsUser(null, USER)).toBe(false)
    expect(mentionsUser('user-1', USER)).toBe(false)
    expect(mentionsUser([null, 1, 'x', new Date(0)], USER)).toBe(false)
  })

  it('stops on data that contains itself', () => {
    const loop: Record<string, unknown> = { id: 'x' }
    loop.self = loop
    expect(mentionsUser(loop, USER)).toBe(false)
  })
})

describe('invalidateQueriesShowingUser', () => {
  it('marks the queries that show the user as stale and leaves the others', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(['members', 'project', 'p1'], [{ id: 'm1', user: user(USER) }])
    queryClient.setQueryData(['members', 'project', 'p2'], [{ id: 'm2', user: user('user-2') }])
    queryClient.setQueryData(['labels', 'project', 'p1'], [{ id: 'label-1', name: 'bug' }])

    await invalidateQueriesShowingUser(queryClient, USER)

    const stale = (key: string[]) => queryClient.getQueryState(key)?.isInvalidated
    expect(stale(['members', 'project', 'p1'])).toBe(true)
    expect(stale(['members', 'project', 'p2'])).toBe(false)
    expect(stale(['labels', 'project', 'p1'])).toBe(false)
  })

  it('leaves the admin user list alone: useRealtimeUsers patches it in place', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(['admin', 'users', 'search'], [user(USER)])
    queryClient.setQueryData(['admin', 'users', USER], user(USER))
    queryClient.setQueryData(['user', 'someone'], user(USER))

    await invalidateQueriesShowingUser(queryClient, USER)

    expect(queryClient.getQueryState(['admin', 'users', 'search'])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(['admin', 'users', USER])?.isInvalidated).toBe(false)
    // The profile page of that user is not patched, so it is refetched
    expect(queryClient.getQueryState(['user', 'someone'])?.isInvalidated).toBe(true)
  })
})
