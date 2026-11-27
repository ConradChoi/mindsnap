'use client'

import { Suspense, useEffect, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { completeWebOAuth } from '@/lib/auth'

function CallbackContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  // PKCE 임시값은 첫 호출에서 지워지므로 StrictMode 이중 실행에도 교환은 한 번만 한다.
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(searchParams.toString())
    const errorCode = params.get('error')
    completeWebOAuth(params)
      .then((result) => (result.error ? errorCode || 'provider_error' : null))
      .catch(() => 'provider_error')
      .then((failure) => {
        router.replace(failure ? '/login?error=' + encodeURIComponent(failure) : '/')
      })
  }, [router, searchParams])

  return (
    <div className="min-h-dvh bg-background flex items-center justify-center px-4">
      <p className="text-muted-foreground">로그인 중입니다…</p>
    </div>
  )
}

export default function AuthCallbackPage() {
  return (
    <Suspense fallback={null}>
      <CallbackContent />
    </Suspense>
  )
}
