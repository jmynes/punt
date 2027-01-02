import { describe, expect, it } from 'vitest'
import { validateEmail, validatePasswordStrength, validateUsername } from '../account'
import type { EnvChange } from '../env-file'
import { decideDatabaseStep, decideEnvUpdate, reusableDatabaseSettings } from '../plan'

const settings = { user: 'punt', password: 'pw', host: 'localhost', port: '5432', database: 'punt' }

describe('reusableDatabaseSettings', () => {
  it('reads the settings of an existing full-mode .env, password decoded', () => {
    expect(
      reusableDatabaseSettings(
        'DATABASE_URL="postgresql://punt:p%40ss%20w@localhost:5433/punt_db"\nAUTH_SECRET=abc\n',
      ),
    ).toEqual({
      user: 'punt',
      password: 'p@ss w',
      host: 'localhost',
      port: '5433',
      database: 'punt_db',
    })
  })

  it.each([
    ['no file', null],
    ['no DATABASE_URL', 'AUTH_SECRET=abc\n'],
    [
      'a demo configuration',
      'NEXT_PUBLIC_DEMO_MODE=true\nDATABASE_URL="postgresql://punt:punt@localhost:5432/punt"\n',
    ],
    ['the demo placeholder', 'DATABASE_URL="postgresql://unused:unused@localhost:5432/unused"\n'],
    ['a URL it cannot take apart', 'DATABASE_URL="postgresql:///punt?host=/var/run/postgresql"\n'],
  ])('has nothing to reuse for %s', (_label, content) => {
    expect(reusableDatabaseSettings(content)).toBeNull()
  })
})

describe('decideDatabaseStep', () => {
  const linux = { settings, platform: 'linux' }

  it('uses the role itself when it can sign in: no sudo', () => {
    expect(decideDatabaseStep('ok', linux)).toBe('connection')
  })

  it.each(['ident', 'rejected', 'no-hba-entry'] as const)(
    'needs the superuser on this machine for %s',
    (failure) => {
      expect(decideDatabaseStep(failure, linux)).toBe('superuser')
    },
  )

  it('cannot do anything about a server that does not answer', () => {
    expect(decideDatabaseStep('unreachable', linux)).toBe('unreachable')
  })

  it('never offers sudo for a server on another machine', () => {
    expect(
      decideDatabaseStep('rejected', {
        settings: { ...settings, host: 'db.example.com' },
        platform: 'linux',
      }),
    ).toBe('manual')
  })

  it('never offers sudo on Windows, for names it cannot put into SQL, or for an unknown error', () => {
    expect(decideDatabaseStep('rejected', { settings, platform: 'win32' })).toBe('manual')
    expect(
      decideDatabaseStep('rejected', {
        settings: { ...settings, user: 'odd"name' },
        platform: 'linux',
      }),
    ).toBe('manual')
    expect(decideDatabaseStep('unknown', linux)).toBe('manual')
  })
})

describe('decideEnvUpdate', () => {
  const urlChange: EnvChange = { key: 'DATABASE_URL', kind: 'set', note: '' }
  const demoOff: EnvChange = { key: 'NEXT_PUBLIC_DEMO_MODE', kind: 'set', note: '' }
  const secret: EnvChange = { key: 'AUTH_SECRET', kind: 'generated', note: '' }
  const full = 'DATABASE_URL="postgresql://a:b@localhost:5432/c"\nAUTH_SECRET=s\nCUSTOM=1\n'
  const demo =
    'NEXT_PUBLIC_DEMO_MODE=true\nDATABASE_URL="postgresql://unused:unused@localhost:5432/unused"\nAUTH_SECRET=s\n'

  it('writes a new file when there is none', () => {
    expect(decideEnvUpdate({ express: true, existing: null, changes: [urlChange, secret] })).toBe(
      'write',
    )
  })

  it('leaves a file alone that already says what is wanted', () => {
    expect(decideEnvUpdate({ express: true, existing: full, changes: [] })).toBe('unchanged')
    expect(decideEnvUpdate({ express: false, existing: full, changes: [] })).toBe('unchanged')
  })

  it('asks in a custom setup before it changes a line', () => {
    expect(decideEnvUpdate({ express: false, existing: full, changes: [urlChange] })).toBe('ask')
    expect(decideEnvUpdate({ express: false, existing: full, changes: [secret] })).toBe('ask')
  })

  it('express setup never replaces a database URL that was in use', () => {
    expect(decideEnvUpdate({ express: true, existing: full, changes: [urlChange] })).toBe('keep')
    expect(decideEnvUpdate({ express: true, existing: full, changes: [urlChange, secret] })).toBe(
      'keep',
    )
  })

  it('express setup does not touch an existing file just to add AUTH_TRUST_HOST', () => {
    const trust: EnvChange = { key: 'AUTH_TRUST_HOST', kind: 'set', note: '' }
    expect(decideEnvUpdate({ express: true, existing: full, changes: [trust] })).toBe('unchanged')
    // With a custom setup it is a question like any other line
    expect(decideEnvUpdate({ express: false, existing: full, changes: [trust] })).toBe('ask')
    // and it goes along when express setup updates the file anyway
    expect(
      decideEnvUpdate({ express: true, existing: demo, changes: [urlChange, demoOff, trust] }),
    ).toBe('update')
  })

  it('express setup fills in a missing secret and turns a demo file into a full one', () => {
    expect(
      decideEnvUpdate({ express: true, existing: 'CUSTOM=1\n', changes: [urlChange, secret] }),
    ).toBe('update')
    expect(decideEnvUpdate({ express: true, existing: full, changes: [secret] })).toBe('update')
    expect(decideEnvUpdate({ express: true, existing: demo, changes: [urlChange, demoOff] })).toBe(
      'update',
    )
  })
})

describe('administrator input', () => {
  it('checks the username', () => {
    expect(validateUsername('ab').valid).toBe(false)
    expect(validateUsername('a b c').valid).toBe(false)
    expect(validateUsername('admin_1-x').valid).toBe(true)
  })

  it('checks the password', () => {
    expect(validatePasswordStrength('short').errors).toHaveLength(3)
    expect(validatePasswordStrength('LongEnough123').valid).toBe(true)
  })

  it('checks the email address', () => {
    expect(validateEmail('a@b.co')).toBe(true)
    expect(validateEmail('a@b')).toBe(false)
  })
})
