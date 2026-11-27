'use client'

import React, { createContext, useContext, useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { App as CapacitorApp } from '@capacitor/app'
import { subscribeToAuthChanges, handleNativeAuthDeepLink } from '@/lib/auth'
import { getApi } from '@/lib/api/instance'
import { fetchMe } from '@/lib/api/auth-api'
import type { MeUser } from '@/lib/api/session'

// 화면 코드가 `user.uid` 형태에 의존하고 있어, API의 MeUser(`id`)를 그대로 노출하지 않고
// 얇은 shim으로 감싼다.
export interface AppUser {
  uid: string
  email: string | null
  displayName: string | null
}

const toAppUser = (me: MeUser | null): AppUser | null => {
  if (!me) return null
  return { uid: me.id, email: me.email, displayName: me.displayName }
}

interface AuthContextType {
  user: AppUser | null
  loading: boolean
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
})

export const useAuth = () => {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AppUser | null>(null)
  const [loading, setLoading] = useState(true)

  // 처음 열 때 저장된 세션이 있으면 서버에 한 번 확인한다(401·갱신 실패 → 로그아웃 상태,
  // 네트워크 실패 → 저장된 user 유지). 확인이 끝날 때까지 loading을 유지한다.
  useEffect(() => {
    let cancelled = false
    const api = getApi()
    const unsubscribe = subscribeToAuthChanges((me) => {
      if (cancelled) return
      const next = toAppUser(me)
      // 토큰 갱신만으로 새 객체가 만들어져 화면이 다시 불러오지 않도록, 내용이 바뀐 때만 갱신한다.
      setUser((prev) =>
        prev && next && prev.uid === next.uid && prev.email === next.email && prev.displayName === next.displayName
          ? prev
          : next
      )
    })

    const finish = () => {
      if (!cancelled) setLoading(false)
    }
    if (api.store.get()) {
      fetchMe(api).then(finish, finish)
    } else {
      finish()
    }

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  // 네이티브 앱(iOS/Android)에서 소셜 로그인 완료 후 시스템 브라우저가 커스텀 URL 스킴으로
  // 앱에 돌아올 때 발생하는 이벤트를 수신한다. 세션이 저장되면 위 구독이 user를 갱신한다.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return

    const listenerHandle = CapacitorApp.addListener('appUrlOpen', ({ url }) => {
      handleNativeAuthDeepLink(url)
    })

    return () => {
      listenerHandle.then((handle) => handle.remove())
    }
  }, [])

  return <AuthContext.Provider value={{ user, loading }}>{children}</AuthContext.Provider>
}
