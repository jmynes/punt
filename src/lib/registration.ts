/**
 * Whether anyone can create an account on this installation.
 *
 * PUNT has no switch for this yet: POST /api/auth/register always accepts a
 * new account, so the answer is always yes. Code that depends on the answer
 * asks here, so that a registration setting, once there is one, has a single
 * place to be read from (and tests can stand in for it).
 *
 * It matters for who may see other accounts (`src/lib/user-directory.ts`):
 * where strangers can register, a project owner is not shown a list of them.
 */
export async function isRegistrationOpen(): Promise<boolean> {
  return true
}
