import Link from 'next/link'
import { Suspense } from 'react'
import { AuthBranding } from '@/components/auth/auth-branding'
import { RegisterForm } from '@/components/auth/register-form'

export default function RegisterPage() {
  return (
    <div className="space-y-6">
      <AuthBranding subtitle="Create a new account" />
      <Suspense fallback={<div className="h-96 animate-pulse bg-zinc-800/50 rounded-lg" />}>
        <RegisterForm />
      </Suspense>
      {/* prefetch is off on purpose: after sign-in the proxy redirects these auth
          routes to "/", so a re-issued segment prefetch 404s there (PUNT-428). */}
      <p className="text-center text-sm text-zinc-500">
        Already have an account?{' '}
        <Link
          href="/login"
          prefetch={false}
          className="text-amber-500 hover:text-amber-400 font-medium"
        >
          Sign in
        </Link>
      </p>
    </div>
  )
}
