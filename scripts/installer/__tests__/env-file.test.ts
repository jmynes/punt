import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'dotenv'
import { describe, expect, it } from 'vitest'
import {
  describeEnvChanges,
  hostTrust,
  isUsableSecret,
  planEnvFile,
  planTestEnvFile,
} from '../env-file'

const example = readFileSync(join(__dirname, '..', '..', '..', '.env.example'), 'utf-8')
const URL_A = 'postgresql://punt:p%40ss%2Fw%23rd%25%20x@localhost:5432/punt'
const newSecret = () => 'NEW-SECRET'

describe('planEnvFile without an existing .env', () => {
  it('fills DATABASE_URL and AUTH_SECRET into the example file', () => {
    const plan = planEnvFile({
      mode: 'full',
      existing: null,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    const values = parse(plan.content)
    expect(values.DATABASE_URL).toBe(URL_A)
    expect(values.AUTH_SECRET).toBe('NEW-SECRET')
    expect(plan.authSecret).toBe('generated')
    // The rest of the example is still there
    expect(plan.content.split('\n').length).toBe(example.split('\n').length)
  })

  it('works without the example file', () => {
    const plan = planEnvFile({
      mode: 'full',
      existing: null,
      template: null,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    expect(parse(plan.content)).toMatchObject({ DATABASE_URL: URL_A, AUTH_SECRET: 'NEW-SECRET' })
  })

  it('writes a demo configuration', () => {
    const plan = planEnvFile({
      mode: 'demo',
      existing: null,
      template: example,
      generateSecret: newSecret,
    })
    expect(parse(plan.content)).toMatchObject({
      NEXT_PUBLIC_DEMO_MODE: 'true',
      AUTH_SECRET: 'NEW-SECRET',
      AUTH_TRUST_HOST: 'true',
    })
  })

  it('does not treat "$" in a value as a replacement pattern', () => {
    const plan = planEnvFile({
      mode: 'full',
      existing: null,
      template: example,
      databaseUrl: URL_A,
      generateSecret: () => "a$&b$1c$'d",
    })
    expect(parse(plan.content).AUTH_SECRET).toBe("a$&b$1c$'d")
  })
})

describe('planEnvFile with an existing .env', () => {
  const existing = [
    '# my notes',
    'DATABASE_URL="postgresql://old:old@localhost:5432/old"',
    "AUTH_SECRET='kept/secret+with=signs'",
    'MY_CUSTOM_SETTING=hello world',
    'EMAIL_PROVIDER=smtp',
    'AUTH_URL="https://punt.example.com"',
    '',
  ].join('\n')

  it('changes DATABASE_URL only and keeps AUTH_SECRET and every other line', () => {
    const plan = planEnvFile({
      mode: 'full',
      existing,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    expect(plan.authSecret).toBe('kept')
    expect(plan.content).toBe(
      existing.replace(
        'DATABASE_URL="postgresql://old:old@localhost:5432/old"',
        `DATABASE_URL="${URL_A}"`,
      ),
    )
  })

  it('returns the file unchanged when it already has the wanted values', () => {
    const current = existing.replace('postgresql://old:old@localhost:5432/old', URL_A)
    const plan = planEnvFile({
      mode: 'full',
      existing: current,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    expect(plan.content).toBe(current)
    expect(plan.changes).toEqual([])
  })

  it.each([
    ['missing', 'DATABASE_URL="x"\n'],
    ['empty', 'DATABASE_URL="x"\nAUTH_SECRET=\n'],
    ['the placeholder of .env.example', 'DATABASE_URL="x"\nAUTH_SECRET="your-secret-key-here"\n'],
  ])('generates AUTH_SECRET only when it is %s', (_label, content) => {
    const plan = planEnvFile({
      mode: 'full',
      existing: content,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    expect(plan.authSecret).toBe('generated')
    expect(parse(plan.content).AUTH_SECRET).toBe('NEW-SECRET')
  })

  it('turns demo mode off for a full install and keeps the secret', () => {
    const demo = planEnvFile({
      mode: 'demo',
      existing: null,
      template: example,
      generateSecret: () => 'DEMO-SECRET',
    }).content
    const plan = planEnvFile({
      mode: 'full',
      existing: `${demo}CUSTOM=1\n`,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    const values = parse(plan.content)
    expect(values.NEXT_PUBLIC_DEMO_MODE).toBe('false')
    expect(values.DATABASE_URL).toBe(URL_A)
    expect(values.AUTH_SECRET).toBe('DEMO-SECRET')
    expect(values.CUSTOM).toBe('1')
    expect(plan.changes.map((change) => change.key).sort()).toEqual([
      'DATABASE_URL',
      'NEXT_PUBLIC_DEMO_MODE',
    ])
  })

  it('turns demo mode on and keeps DATABASE_URL, AUTH_SECRET and custom lines', () => {
    const plan = planEnvFile({
      mode: 'demo',
      existing,
      template: example,
      generateSecret: newSecret,
    })
    const values = parse(plan.content)
    expect(values).toMatchObject({
      NEXT_PUBLIC_DEMO_MODE: 'true',
      DATABASE_URL: 'postgresql://old:old@localhost:5432/old',
      AUTH_SECRET: 'kept/secret+with=signs',
      MY_CUSTOM_SETTING: 'hello world',
    })
    expect(plan.authSecret).toBe('kept')
  })

  it('updates every active assignment of a key and no commented one', () => {
    const content =
      '# DATABASE_URL="comment"\nDATABASE_URL=one\nAUTH_SECRET=s3cret-value\nAUTH_TRUST_HOST=false\nDATABASE_URL=two\n'
    const plan = planEnvFile({
      mode: 'full',
      existing: content,
      template: null,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    expect(plan.content).toBe(
      `# DATABASE_URL="comment"\nDATABASE_URL="${URL_A}"\nAUTH_SECRET=s3cret-value\nAUTH_TRUST_HOST=false\nDATABASE_URL="${URL_A}"\n`,
    )
  })

  it('never shows a secret or a password in the description of its changes', () => {
    const plan = planEnvFile({
      mode: 'full',
      existing: 'DATABASE_URL="postgresql://old:hunter2@localhost:5432/old"\n',
      template: null,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
    const text = describeEnvChanges(plan.changes).join('\n')
    expect(text).toContain('DATABASE_URL')
    expect(text).toContain('AUTH_SECRET')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('p%40ss')
    expect(text).not.toContain('NEW-SECRET')
  })
})

describe('AUTH_TRUST_HOST in a full install', () => {
  const plan = (existing: string | null) =>
    planEnvFile({
      mode: 'full',
      existing,
      template: example,
      databaseUrl: URL_A,
      generateSecret: newSecret,
    })
  const base = `DATABASE_URL="${URL_A}"\nAUTH_SECRET=s3cret\n`

  it('is set to true in a new file, on the line the example keeps for it', () => {
    const result = plan(null)
    expect(parse(result.content).AUTH_TRUST_HOST).toBe('true')
    expect(result.content).toMatch(/^AUTH_TRUST_HOST=true$/m)
    expect(result.content).not.toMatch(/^# AUTH_TRUST_HOST=true$/m)
    expect(result.content.split('\n').length).toBe(example.split('\n').length)
    expect(result.changes.map((change) => change.key)).toContain('AUTH_TRUST_HOST')
    expect(result.trustHost).toBe('set')
  })

  it('is added to an existing file that says nothing about the host', () => {
    const result = plan(base)
    expect(result.content).toBe(`${base}AUTH_TRUST_HOST=true\n`)
    expect(result.changes.map((change) => change.key)).toEqual(['AUTH_TRUST_HOST'])
  })

  it.each([
    ['AUTH_TRUST_HOST=false', 'AUTH_TRUST_HOST=false\n'],
    ['AUTH_TRUST_HOST=true', 'AUTH_TRUST_HOST=true\n'],
    ['an empty AUTH_TRUST_HOST', 'AUTH_TRUST_HOST=\n'],
    ['AUTH_URL', 'AUTH_URL="https://punt.example.com"\n'],
    ['NEXTAUTH_URL', 'NEXTAUTH_URL="https://punt.example.com"\n'],
    ['an empty AUTH_URL', 'AUTH_URL=\n'],
    ['an empty NEXTAUTH_URL', 'NEXTAUTH_URL=\n'],
  ])('leaves a file with %s exactly as it is', (_label, line) => {
    const result = plan(`${base}${line}`)
    expect(result.content).toBe(`${base}${line}`)
    expect(result.changes).toEqual([])
    expect(result.trustHost).toBe('kept')
  })

  it('takes no notice of a commented-out line', () => {
    const result = plan(`${base}# AUTH_URL="https://punt.example.com"\n# AUTH_TRUST_HOST=false\n`)
    expect(parse(result.content).AUTH_TRUST_HOST).toBe('true')
  })
})

describe('isUsableSecret', () => {
  it('refuses nothing, blanks and the placeholder', () => {
    expect(isUsableSecret(undefined)).toBe(false)
    expect(isUsableSecret('  ')).toBe(false)
    expect(isUsableSecret('your-secret-key-here')).toBe(false)
    expect(isUsableSecret('abc')).toBe(true)
  })
})

describe('hostTrust', () => {
  it('reads how Auth.js will treat the host outside pnpm dev', () => {
    expect(hostTrust('AUTH_SECRET=x\n')).toBe('untrusted')
    expect(hostTrust('AUTH_TRUST_HOST=true\n')).toBe('trusted')
    expect(hostTrust('AUTH_URL="https://punt.example.com"\n')).toBe('trusted')
    expect(hostTrust('AUTH_TRUST_HOST=\n')).toBe('untrusted')
    // Auth.js does not read the value
    expect(hostTrust('AUTH_TRUST_HOST=false\n')).toBe('trusted')
  })

  it('knows that an empty AUTH_URL hides AUTH_TRUST_HOST', () => {
    expect(hostTrust('AUTH_URL=\nAUTH_TRUST_HOST=true\n')).toBe('untrusted')
  })

  it('knows that NEXTAUTH_URL alone does not make the host trusted', () => {
    expect(hostTrust('NEXTAUTH_URL="https://punt.example.com"\n')).toBe('untrusted')
  })
})

describe('planTestEnvFile', () => {
  const tracked = [
    '# Test environment configuration',
    'DATABASE_URL="postgresql://punt:punt@localhost:5432/punt_test"',
    'AUTH_SECRET="test-secret-do-not-use-in-production"',
    '',
  ].join('\n')

  it('writes nothing when .env.test already points at the test database', () => {
    expect(
      planTestEnvFile({
        envTest: tracked,
        envTestLocal: null,
        testDatabaseUrl: 'postgresql://punt:punt@localhost:5432/punt_test',
      }),
    ).toBeNull()
  })

  it('puts a different URL in .env.test.local and leaves .env.test alone', () => {
    const plan = planTestEnvFile({
      envTest: tracked,
      envTestLocal: null,
      testDatabaseUrl: 'postgresql://me:pw@localhost:5433/punt_test',
    })
    expect(plan?.file).toBe('.env.test.local')
    expect(parse(plan?.content ?? '')).toEqual({
      DATABASE_URL: 'postgresql://me:pw@localhost:5433/punt_test',
    })
  })

  it('updates an existing .env.test.local in place', () => {
    const plan = planTestEnvFile({
      envTest: tracked,
      envTestLocal: 'DATABASE_URL="postgresql://x:y@localhost:5432/punt_test"\nEXTRA=1\n',
      testDatabaseUrl: 'postgresql://me:pw@localhost:5433/punt_test',
    })
    expect(plan?.content).toBe(
      'DATABASE_URL="postgresql://me:pw@localhost:5433/punt_test"\nEXTRA=1\n',
    )
  })

  it('removes an override that is no longer needed', () => {
    const plan = planTestEnvFile({
      envTest: tracked,
      envTestLocal: 'DATABASE_URL="postgresql://x:y@localhost:5432/punt_test"\n',
      testDatabaseUrl: 'postgresql://punt:punt@localhost:5432/punt_test',
    })
    expect(plan?.file).toBe('.env.test.local')
    expect(parse(plan?.content ?? '').DATABASE_URL).toBe(
      'postgresql://punt:punt@localhost:5432/punt_test',
    )
  })

  it('writes a complete file when .env.test is missing', () => {
    const plan = planTestEnvFile({
      envTest: null,
      envTestLocal: null,
      testDatabaseUrl: 'postgresql://me:pw@localhost:5433/punt_test',
    })
    expect(parse(plan?.content ?? '')).toMatchObject({
      DATABASE_URL: 'postgresql://me:pw@localhost:5433/punt_test',
      AUTH_SECRET: expect.any(String),
    })
  })
})
