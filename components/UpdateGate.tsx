'use client'

import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { getApi } from '@/lib/api/instance'
import { fetchAppConfig, needsUpdate, type AppConfig } from '@/lib/api/app-config'

type Blocked = { url: string }

// 앱에서만, 한 번 확인한다. 확인 중이거나 실패하면 자식을 그대로 보여 준다(fail-open). 웹은 아무것도 하지 않는다.
export default function UpdateGate({ children }: { children: React.ReactNode }) {
  const [blocked, setBlocked] = useState<Blocked | null>(null)

  useEffect(() => {
    let cancelled = false
    async function check() {
      try {
        if (!Capacitor.isNativePlatform()) return
        const platform = Capacitor.getPlatform()
        if (platform !== 'ios' && platform !== 'android') return
        const info = await App.getInfo()
        const config: AppConfig | null = await fetchAppConfig(getApi())
        if (cancelled || !config) return
        if (needsUpdate(config, platform, info.version)) {
          setBlocked({ url: config.storeUrls[platform] })
        }
      } catch {
        // 확인 실패는 앱을 막지 않는다.
      }
    }
    void check()
    return () => {
      cancelled = true
    }
  }, [])

  if (!blocked) return <>{children}</>

  return (
    <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      <h1 className="text-xl font-semibold text-foreground">업데이트가 필요합니다</h1>
      <p className="text-sm text-muted-foreground">새 버전에서 계속 이용할 수 있습니다. 스토어에서 업데이트해 주세요.</p>
      <button
        type="button"
        className="inline-flex h-11 items-center justify-center rounded-md bg-primary px-6 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        onClick={() => {
          void Browser.open({ url: blocked.url }).catch(() => undefined)
        }}
      >
        업데이트하기
      </button>
    </div>
  )
}
