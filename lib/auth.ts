import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import { logUserActivity, ACTIVITY_ACTIONS, ACTIVITY_CATEGORIES } from './analytics'
import { getApi, API_BASE_URL } from './api/instance'
import { ApiError, INTERNAL_MESSAGE } from './api/errors'
import { challengeS256, createVerifier } from './api/pkce'
import type { MeUser } from './api/session'
import {
  changePassword,
  confirmPasswordReset as confirmPasswordResetApi,
  deleteAccountApi,
  exchangeCode,
  loginWithPassword,
  logout,
  oauthErrorMessage,
  oauthStartUrl,
  requestPasswordReset,
  updateDisplayName,
} from './api/auth-api'

// 네이티브 앱(Capacitor) 소셜 로그인 완료 후 시스템 브라우저가 돌아오는 커스텀 URL 스킴.
const NATIVE_AUTH_REDIRECT_URL = 'io.ylia.mindsnap://auth-callback'
const PKCE_KEY = 'mindsnap.pkce'
const PKCE_MAX_AGE_MS = 30 * 60 * 1000

export type SocialProvider = 'google' | 'apple'

// 화면에는 서버의 한국어 message(ApiError)를 그대로 보여 주고, 그 밖의 오류는 일반 문구로 바꾼다.
const errorMessage = (error: unknown): string => (error instanceof ApiError ? error.message : INTERNAL_MESSAGE)

// 인증 상태 구독. 구독 즉시 현재 값을 1회 알려 준다.
export const subscribeToAuthChanges = (callback: (user: MeUser | null) => void) => {
  const store = getApi().store
  callback(store.get()?.user ?? null)
  return store.subscribe((session) => callback(session?.user ?? null))
}

// 이메일/비밀번호로 로그인
export const signInWithEmail = async (email: string, password: string): Promise<{ user: MeUser | null; error: string | null }> => {
  try {
    const session = await loginWithPassword(getApi(), email, password)
    await logUserActivity(session.user.id, ACTIVITY_ACTIONS.LOGIN, ACTIVITY_CATEGORIES.AUTH, {
      email,
      loginMethod: 'email_password',
    })
    return { user: session.user, error: null }
  } catch (error) {
    return { user: null, error: errorMessage(error) }
  }
}

// 소셜 로그인 오류를 로그인 화면에 알리는 구독(앱 딥링크 경로는 화면이 직접 받지 못한다).
const authErrorListeners = new Set<(message: string) => void>()
export const subscribeToAuthErrors = (callback: (message: string) => void) => {
  authErrorListeners.add(callback)
  return () => {
    authErrorListeners.delete(callback)
  }
}
const emitAuthError = (message: string) => {
  Array.from(authErrorListeners).forEach((l) => l(message))
}

const readPkce = (): { verifier: string; provider: SocialProvider } | null => {
  try {
    const raw = window.localStorage.getItem(PKCE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw)
    if (!v || typeof v.verifier !== 'string' || (v.provider !== 'google' && v.provider !== 'apple')) return null
    if (typeof v.createdAt !== 'number' || Date.now() - v.createdAt > PKCE_MAX_AGE_MS) return null
    return { verifier: v.verifier, provider: v.provider }
  } catch {
    return null
  }
}
const clearPkce = () => {
  try {
    window.localStorage.removeItem(PKCE_KEY)
  } catch {
    // ignore
  }
}

// 소셜 로그인 시작. PKCE verifier를 임시 저장하고 웹은 이 창을, 앱은 시스템 브라우저를 API 시작 주소로 보낸다.
// 돌아오는 곳(웹 /auth/callback, 앱 딥링크)에서 completeWebOAuth·handleNativeAuthDeepLink가 코드를 교환한다.
export const signInWithProvider = async (provider: SocialProvider): Promise<{ error: string | null }> => {
  try {
    const verifier = createVerifier()
    const challenge = await challengeS256(verifier)
    window.localStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, provider, createdAt: Date.now() }))

    if (Capacitor.isNativePlatform()) {
      await Browser.open({ url: oauthStartUrl(API_BASE_URL, provider, 'native', challenge), presentationStyle: 'popover' })
      return { error: null }
    }

    window.location.href = oauthStartUrl(API_BASE_URL, provider, 'web', challenge)
    return { error: null }
  } catch {
    clearPkce()
    return { error: oauthErrorMessage(null) }
  }
}

// 돌아온 코드를 세션으로 교환한다(웹·앱 공통). 성공·실패와 상관없이 임시 PKCE 값은 지운다.
const finishOAuth = async (params: URLSearchParams): Promise<{ error: string | null }> => {
  const errorCode = params.get('error')
  const code = params.get('code')
  const pkce = readPkce()
  clearPkce()
  if (errorCode) return { error: oauthErrorMessage(errorCode) }
  if (!code || !pkce) return { error: oauthErrorMessage(null) }
  try {
    const session = await exchangeCode(getApi(), code, pkce.verifier)
    await logUserActivity(session.user.id, ACTIVITY_ACTIONS.LOGIN, ACTIVITY_CATEGORIES.AUTH, { loginMethod: pkce.provider })
    return { error: null }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

// 웹: /auth/callback?code=…|error=… 로 돌아왔을 때 호출한다.
export const completeWebOAuth = (params: URLSearchParams) => finishOAuth(params)

// 네이티브 앱에서 소셜 로그인 완료 후 돌아온 딥링크(io.ylia.mindsnap://auth-callback?code=...)를 처리한다.
// 반환값은 "이 URL이 우리 딥링크였는지" 여부. URL·코드는 로그에 남기지 않는다.
export const handleNativeAuthDeepLink = async (url: string): Promise<boolean> => {
  if (!url.startsWith(NATIVE_AUTH_REDIRECT_URL)) {
    return false
  }

  try {
    let params: URLSearchParams
    try {
      params = new URL(url).searchParams
    } catch {
      params = new URLSearchParams()
    }
    const result = await finishOAuth(params)
    if (result.error) emitAuthError(result.error)
  } finally {
    // 시스템 브라우저(SFSafariViewController/Custom Tabs)가 열려 있었다면 닫는다.
    await Browser.close().catch(() => undefined)
  }

  return true
}

// 비밀번호 재설정 메일 요청(계정 존재 여부와 무관하게 항상 성공 응답).
export const sendPasswordReset = async (email: string): Promise<{ error: string | null }> => {
  try {
    await requestPasswordReset(getApi(), email)
    return { error: null }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

// 메일 링크의 token으로 새 비밀번호 설정
export const confirmPasswordReset = async (token: string, newPassword: string): Promise<{ error: string | null }> => {
  try {
    await confirmPasswordResetApi(getApi(), token, newPassword)
    return { error: null }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

// 로그아웃. 활동 기록은 세션이 있을 때(로그아웃 전에) 남긴다.
export const signOutUser = async (): Promise<{ error: string | null }> => {
  try {
    const user = getApi().store.get()?.user
    if (user) {
      await logUserActivity(user.id, ACTIVITY_ACTIONS.LOGOUT, ACTIVITY_CATEGORIES.AUTH, { email: user.email })
    }
    await logout(getApi())
    return { error: null }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

// 이메일 찾기 기능은 계정 존재 여부 노출(enumeration) 위험이 있어 비활성화한다.
// 대안: "비밀번호 찾기"만 지원한다(sendPasswordReset은 계정 존재 여부를 노출하지 않는다).
export const sendVerificationEmail = async (_email: string) => {
  return {
    success: false,
    error: '이메일 찾기 기능은 보안상 지원되지 않습니다. 비밀번호 찾기를 이용해주세요.',
    verificationCode: null as string | null,
  }
}

export const verifyCode = (inputCode: string, storedCode: string) => inputCode === storedCode

// 비밀번호 변경(현재 비밀번호는 서버가 확인한다)
export const updatePassword = async (currentPassword: string, newPassword: string): Promise<{ error: string | null }> => {
  const user = getApi().store.get()?.user
  try {
    await changePassword(getApi(), currentPassword, newPassword)
    if (user) {
      await logUserActivity(user.id, ACTIVITY_ACTIONS.CHANGE_PASSWORD, ACTIVITY_CATEGORIES.SETTINGS, { email: user.email, success: true })
    }
    return { error: null }
  } catch (error) {
    const message = errorMessage(error)
    if (user && !(error instanceof ApiError && error.code === 'invalid_credentials')) {
      await logUserActivity(user.id, ACTIVITY_ACTIONS.CHANGE_PASSWORD, ACTIVITY_CATEGORIES.SETTINGS, { email: user.email, success: false, error: message })
    }
    return { error: message }
  }
}

// 회원탈퇴(계정 및 모든 기록 영구 삭제). 성공하면 로컬 세션도 비워진다.
export const deleteAccount = async (): Promise<{ error: string | null }> => {
  try {
    await deleteAccountApi(getApi())
    return { error: null }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

// 프로필(닉네임) 업데이트. 실패하면 서버의 한국어 문구로 throw한다(예: 30일 제한).
export const updateProfile = async (profileData: { displayName?: string }) => {
  const user = getApi().store.get()?.user
  if (!user) {
    throw new Error('사용자 정보를 찾을 수 없습니다.')
  }

  if (profileData.displayName) {
    await updateDisplayName(getApi(), profileData.displayName)
    await logUserActivity(user.id, ACTIVITY_ACTIONS.CHANGE_NICKNAME, ACTIVITY_CATEGORIES.SETTINGS, {
      email: user.email,
      newNickname: profileData.displayName,
      success: true,
    })
  }

  await logUserActivity(user.id, ACTIVITY_ACTIONS.EDIT_PROFILE, ACTIVITY_CATEGORIES.SETTINGS, {
    email: user.email,
    updatedFields: Object.keys(profileData),
    success: true,
  })

  return { error: null }
}
