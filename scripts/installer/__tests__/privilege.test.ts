import { describe, expect, it, vi } from 'vitest'
import { createPrivilegeGate, formatCommand, type PrivilegedCommand } from '../privilege'

const readHba: PrivilegedCommand = {
  argv: ['sudo', '-u', 'postgres', 'psql', '-tAc', 'SHOW hba_file'],
}
const createRole: PrivilegedCommand = {
  argv: ['sudo', '-u', 'postgres', 'psql'],
  input: `CREATE USER "punt" WITH PASSWORD E'secret' CREATEDB;`,
  inputDescription: `CREATE USER "punt" WITH PASSWORD '<the password you entered>' CREATEDB;`,
}

function setup(options: { express: boolean; answer?: boolean }) {
  const lines: string[] = []
  const exec = vi.fn(() => ({ ok: true, stdout: 'out', stderr: '' }))
  const confirm = vi.fn(async () => options.answer ?? false)
  const gate = createPrivilegeGate({
    express: options.express,
    confirm,
    exec,
    print: (line) => lines.push(line),
  })
  return { gate, exec, confirm, lines }
}

describe('formatCommand', () => {
  it('quotes arguments the way a shell needs them', () => {
    expect(formatCommand(readHba)).toBe("sudo -u postgres psql -tAc 'SHOW hba_file'")
    expect(formatCommand({ argv: ['sudo', 'tee', '/etc/pg hba.conf'] })).toBe(
      "sudo tee '/etc/pg hba.conf'",
    )
    expect(
      formatCommand({ argv: ['psql', '-tAc', "SELECT 1 FROM pg_roles WHERE rolname='punt'"] }),
    ).toBe(`psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='punt'"`)
    expect(formatCommand({ argv: ['echo', `it's "$HOME"`] })).toBe(`echo 'it'\\''s "$HOME"'`)
  })

  it('says what is sent on standard input, never the input itself', () => {
    const text = formatCommand(createRole)
    expect(text).toContain('sudo -u postgres psql')
    expect(text).toContain('<the password you entered>')
    expect(text).not.toContain('secret')
  })
})

describe('createPrivilegeGate', () => {
  it('express mode asks nothing, runs nothing and prints the commands to run by hand', async () => {
    const { gate, exec, confirm, lines } = setup({ express: true, answer: true })

    const approval = await gate.request('Create the role', [readHba, createRole])

    expect(approval).toBeNull()
    expect(confirm).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
    const text = lines.join('\n')
    expect(text).toContain("sudo -u postgres psql -tAc 'SHOW hba_file'")
    expect(text).toContain('<the password you entered>')
    expect(text).toMatch(/express/i)
  })

  it('shows every command before it asks', async () => {
    const { gate, confirm, lines } = setup({ express: false, answer: false })
    confirm.mockImplementation(async () => {
      // Everything has been printed by the time the question is put
      expect(lines.join('\n')).toContain("sudo -u postgres psql -tAc 'SHOW hba_file'")
      expect(lines.join('\n')).toContain('Create the role')
      return false
    })

    await gate.request('Create the role', [readHba])

    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('runs nothing when the answer is no', async () => {
    const { gate, exec } = setup({ express: false, answer: false })

    expect(await gate.request('Create the role', [readHba])).toBeNull()
    expect(exec).not.toHaveBeenCalled()
  })

  it('runs an approved command, with its input', async () => {
    const { gate, exec } = setup({ express: false, answer: true })

    const approval = await gate.request('Create the role', [readHba, createRole])
    expect(exec).not.toHaveBeenCalled()

    expect(approval?.run(createRole)).toEqual({ ok: true, stdout: 'out', stderr: '' })
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec).toHaveBeenCalledWith(createRole)
  })

  it('refuses a command that was not shown, even one that differs only in its input', async () => {
    const { gate, exec } = setup({ express: false, answer: true })
    const approval = await gate.request('Create the role', [createRole])

    expect(() => approval?.run(readHba)).toThrow(/not approved/i)
    expect(() => approval?.run({ ...createRole, input: 'DROP DATABASE punt;' })).toThrow(
      /not approved/i,
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('an approval covers one request only', async () => {
    const { gate, exec, confirm } = setup({ express: false, answer: true })
    await gate.request('First', [readHba])
    confirm.mockResolvedValueOnce(false)

    expect(await gate.request('Second', [createRole])).toBeNull()
    expect(exec).not.toHaveBeenCalled()
  })
})
