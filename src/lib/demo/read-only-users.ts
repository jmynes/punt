import { showToast } from '@/lib/toast'
import { isDemoMode } from './demo-config'

/**
 * For actions on user accounts (admin rights, enable/disable, password, rate
 * limits, delete): the demo's people are fixed, so in demo mode this tells the
 * user so and returns true, and the caller stops before it opens a dialog or
 * sends anything. Returns false otherwise.
 */
export function refuseUserManagementInDemo(): boolean {
  if (!isDemoMode()) return false
  showToast.info('User management is read-only in demo mode')
  return true
}
