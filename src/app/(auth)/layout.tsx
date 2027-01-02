import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'
import { isDemoMode } from '@/lib/demo/demo-config'

export default function AuthLayout({ children }: { children: ReactNode }) {
  // Demo mode has no accounts to sign in to, register or recover
  if (isDemoMode()) redirect('/')

  return (
    <div className="h-full flex items-center justify-center overflow-auto bg-zinc-950 p-4">
      <div className="w-full max-w-md">{children}</div>
    </div>
  )
}
