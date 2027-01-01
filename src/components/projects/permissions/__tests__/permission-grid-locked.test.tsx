/**
 * The permission grid offers only what the user may grant: a permission they
 * do not hold cannot be switched on (the server refuses it), but one that a
 * role already has can be switched off.
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PERMISSIONS, type Permission } from '@/lib/permissions'
import { PermissionGrid } from '../permission-grid'
import { RoleEditorPanel } from '../role-editor-panel'

const LOCKED: Permission[] = [PERMISSIONS.PROJECT_DELETE, PERMISSIONS.PROJECT_SETTINGS]

function grid(selected: Permission[], onChange = vi.fn()) {
  render(
    <PermissionGrid
      selectedPermissions={selected}
      onChange={onChange}
      lockedPermissions={LOCKED}
    />,
  )
  return onChange
}

describe('PermissionGrid with permissions the user cannot grant', () => {
  it('does not switch a locked permission on', () => {
    const onChange = grid([])

    const checkbox = screen.getByRole('checkbox', { name: 'Delete project' })
    expect(checkbox).toBeDisabled()
    fireEvent.click(checkbox)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('switches a locked permission off when the role has it', () => {
    const onChange = grid([PERMISSIONS.PROJECT_DELETE])

    const checkbox = screen.getByRole('checkbox', { name: 'Delete project' })
    expect(checkbox).not.toBeDisabled()
    fireEvent.click(checkbox)
    expect(onChange).toHaveBeenCalledWith([])
  })

  it('leaves locked permissions out of "Select All"', () => {
    const onChange = grid([])

    // The first category is Project, whose two permissions are both locked;
    // the second is Members
    const selectAll = screen
      .getAllByRole('checkbox')
      .filter((box) => !box.getAttribute('aria-label'))
    fireEvent.click(selectAll[0])
    expect(onChange).toHaveBeenLastCalledWith([])
    fireEvent.click(selectAll[1])
    expect(onChange).toHaveBeenLastCalledWith([
      PERMISSIONS.MEMBERS_INVITE,
      PERMISSIONS.MEMBERS_MANAGE,
      PERMISSIONS.MEMBERS_ADMIN,
    ])
  })
})

describe('RoleEditorPanel', () => {
  const panel = (props: Partial<Parameters<typeof RoleEditorPanel>[0]>) => {
    const onPermissionsChange = vi.fn()
    render(
      <RoleEditorPanel
        name="Owner"
        color="#123456"
        description=""
        permissions={[]}
        onNameChange={vi.fn()}
        onColorChange={vi.fn()}
        onDescriptionChange={vi.fn()}
        onPermissionsChange={onPermissionsChange}
        {...props}
      />,
    )
    return onPermissionsChange
  }

  it('"Enable All" enables what the user may grant', () => {
    const onPermissionsChange = panel({ lockedPermissions: LOCKED })

    fireEvent.mouseDown(screen.getByRole('tab', { name: /Permissions/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable All' }))

    const enabled = onPermissionsChange.mock.calls[0][0] as Permission[]
    expect(enabled).not.toContain(PERMISSIONS.PROJECT_DELETE)
    expect(enabled).not.toContain(PERMISSIONS.PROJECT_SETTINGS)
    expect(enabled).toContain(PERMISSIONS.MEMBERS_ADMIN)
  })

  it('shows a locked name as text, not as a field', () => {
    panel({ nameLocked: true })

    expect(screen.queryByPlaceholderText('Role name...')).toBeNull()
    expect(screen.getByText('Owner')).toBeInTheDocument()
  })
})
