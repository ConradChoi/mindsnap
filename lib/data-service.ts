// 새 API(/v1/*)를 호출하는 데이터 서비스 레이어.
// 화면 코드의 변경을 최소화하기 위해 기존 함수 이름/시그니처를 최대한 유지한다.
//
// 실시간 구독(subscribeToSnaps 등)은 이식하지 않는다: 기존 코드에서도 어디서도 호출되지
// 않는 죽은 코드였고(1인 사용자 앱 특성상 필요성도 낮음), 오히려 반복적인 날짜 변환 버그의
// 진원지였다. 화면은 일반 조회(fetch)로 데이터를 가져온다.

import { getApi } from './api/instance'
import { ApiError } from './api/errors'
import { getSignedUrlMap, getSignedUrls, uploadSnapMedia } from './storage'
import {
  mapMoodRecordRow,
  mapPersonalityTestResultRow,
  mapRememberTodayRow,
  mapSentimentAnalysisRow,
  mapSnapRow,
  MoodRecordRow,
  PersonalityTestResultRow,
  RememberTodayRow,
  SentimentAnalysisRow,
  SnapRow,
  toDateRequired,
} from './mappers'
import {
  MoodLevel,
  MoodRecord,
  PersonalityTestResult,
  PersonalityTestType,
  RememberToday,
  SentimentAnalysis,
  Snap,
  TrashItem,
} from './types'
import { ACTIVITY_ACTIONS, ACTIVITY_CATEGORIES, logUserActivity } from './analytics'

const api = () => getApi()

// API는 DB 모양(snake_case) 행을 그대로 돌려주고, 변환은 mappers가 한다.
// userId 인자는 화면 호환을 위해 남기지만 서버로 보내지 않는다(서버가 토큰으로 판단한다).
const isNotFound = (e: unknown) => e instanceof ApiError && e.status === 404

// 목록의 모든 사진·음성 경로를 모아 한 번에(50개씩) 서명 URL을 받아 붙인다.
const mapSnapRows = async (rows: SnapRow[]): Promise<Snap[]> => {
  const urls = await getSignedUrlMap(rows.flatMap((r) => [r.image_path, r.audio_path]))
  return rows.map((row) =>
    mapSnapRow(row, {
      imageUrl: row.image_path ? urls[row.image_path] : undefined,
      audioUrl: row.audio_path ? urls[row.audio_path] : undefined,
    })
  )
}

// =========================================================
// Profile (User) services
// =========================================================

export const updateUserNickname = async (_userId: string, nickname: string) => {
  try {
    await api().request('PATCH', '/v1/profile', { body: { displayName: nickname } })
    return { success: true, error: null }
  } catch (error: any) {
    console.error('Error updating user nickname:', error)
    return { success: false, error: error.message }
  }
}

export const canChangeNickname = async (_userId: string) => {
  try {
    const data = await api().request<{ last_nickname_change: string | null }>('GET', '/v1/profile')

    if (!data?.last_nickname_change) {
      return { canChange: true, lastChangeDate: null, daysRemaining: 0, error: null }
    }

    const lastChangeDate = toDateRequired(data.last_nickname_change)
    const now = new Date()
    const daysSinceLastChange = Math.floor((now.getTime() - lastChangeDate.getTime()) / (1000 * 60 * 60 * 24))

    return {
      canChange: daysSinceLastChange >= 30,
      lastChangeDate,
      daysRemaining: Math.max(0, 30 - daysSinceLastChange),
      error: null,
    }
  } catch (error: any) {
    console.error('Error checking nickname change eligibility:', error)
    return { canChange: false, lastChangeDate: null, daysRemaining: 0, error: error.message }
  }
}

// =========================================================
// Snap services
// =========================================================

interface CreateSnapInput {
  userId: string
  title: string
  note?: string
  tags?: string[]
  capturedAt?: Date
  imageFile?: File | Blob | null
  audioFile?: File | Blob | null
}

export const createSnap = async (snapData: CreateSnapInput): Promise<Snap> => {
  const id = crypto.randomUUID()

  const [imagePath, audioPath] = await Promise.all([
    snapData.imageFile ? uploadSnapMedia(snapData.userId, id, 'image', snapData.imageFile) : Promise.resolve(undefined),
    snapData.audioFile ? uploadSnapMedia(snapData.userId, id, 'audio', snapData.audioFile) : Promise.resolve(undefined),
  ])

  const data = await api().request<SnapRow>('POST', '/v1/snaps', {
    body: {
      id,
      title: snapData.title,
      note: snapData.note ?? null,
      tags: snapData.tags ?? [],
      captured_at: (snapData.capturedAt ?? new Date()).toISOString(),
      image_path: imagePath ?? null,
      audio_path: audioPath ?? null,
    },
  })

  await logUserActivity(snapData.userId, ACTIVITY_ACTIONS.CREATE_SNAP, ACTIVITY_CATEGORIES.CAPTURE, {
    snapId: data.id,
    title: snapData.title,
    hasImage: !!imagePath,
    hasAudio: !!audioPath,
    hasNote: !!snapData.note,
    noteLength: snapData.note?.length || 0,
  })

  const urls = await getSignedUrls({ imagePath, audioPath })
  return mapSnapRow(data, urls)
}

export const getSnaps = async (_userId: string, limitCount = 30): Promise<Snap[]> => {
  try {
    const rows = await api().request<SnapRow[]>('GET', '/v1/snaps', { query: { limit: limitCount } })
    return await mapSnapRows(rows)
  } catch (error) {
    console.error('Error fetching snaps:', error)
    return []
  }
}

export const getSnap = async (snapId: string): Promise<Snap | null> => {
  try {
    const row = await api().request<SnapRow>('GET', `/v1/snaps/${encodeURIComponent(snapId)}`)
    const urls = await getSignedUrls({ imagePath: row.image_path, audioPath: row.audio_path })
    return mapSnapRow(row, urls)
  } catch (error) {
    if (!isNotFound(error)) console.error('Error fetching snap:', error)
    return null
  }
}

export const getMoodRecord = async (recordId: string): Promise<MoodRecord | null> => {
  try {
    const row = await api().request<MoodRecordRow>('GET', `/v1/mood-records/${encodeURIComponent(recordId)}`)
    return mapMoodRecordRow(row)
  } catch (error) {
    if (!isNotFound(error)) console.error('Error fetching mood record:', error)
    return null
  }
}

export const updateSnap = async (snapId: string, snapData: Partial<Pick<Snap, 'title' | 'note' | 'tags'>>) => {
  await api().request('PATCH', `/v1/snaps/${encodeURIComponent(snapId)}`, {
    body: {
      ...(snapData.title !== undefined ? { title: snapData.title } : {}),
      ...(snapData.note !== undefined ? { note: snapData.note } : {}),
      ...(snapData.tags !== undefined ? { tags: snapData.tags } : {}),
    },
  })
}

// 소프트 삭제 (T5: 휴지통). 원본 레코드는 유지하고 deleted_at만 채운다.
export const deleteSnap = async (snapId: string, userId?: string) => {
  await api().request('DELETE', `/v1/snaps/${encodeURIComponent(snapId)}`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.DELETE_SNAP, ACTIVITY_CATEGORIES.JOURNAL, { snapId })
  }
}

export const restoreSnap = async (snapId: string, userId?: string) => {
  await api().request('POST', `/v1/snaps/${encodeURIComponent(snapId)}/restore`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.RESTORE_ITEM, ACTIVITY_CATEGORIES.JOURNAL, {
      itemType: 'snap',
      snapId,
    })
  }
}

// =========================================================
// Mood Record services
// =========================================================

interface CreateMoodRecordInput {
  userId: string
  mood: MoodLevel
  note?: string
  activities?: string[]
}

export const createMoodRecord = async (moodData: CreateMoodRecordInput): Promise<MoodRecord> => {
  const data = await api().request<MoodRecordRow>('POST', '/v1/mood-records', {
    body: { mood_level: moodData.mood, note: moodData.note ?? null, activities: moodData.activities ?? [] },
  })

  await logUserActivity(moodData.userId, ACTIVITY_ACTIONS.CREATE_MOOD, ACTIVITY_CATEGORIES.JOURNAL, {
    moodRecordId: data.id,
    mood: moodData.mood,
    noteLength: moodData.note?.length || 0,
  })

  return mapMoodRecordRow(data)
}

export const getMoodRecords = async (_userId: string, limitCount = 30): Promise<MoodRecord[]> => {
  try {
    const rows = await api().request<MoodRecordRow[]>('GET', '/v1/mood-records', { query: { limit: limitCount } })
    return rows.map(mapMoodRecordRow)
  } catch (error) {
    console.error('Error fetching mood records:', error)
    return []
  }
}

export const deleteMoodRecord = async (moodRecordId: string, userId?: string) => {
  await api().request('DELETE', `/v1/mood-records/${encodeURIComponent(moodRecordId)}`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.DELETE_MOOD, ACTIVITY_CATEGORIES.JOURNAL, { moodRecordId })
  }
}

export const restoreMoodRecord = async (moodRecordId: string, userId?: string) => {
  await api().request('POST', `/v1/mood-records/${encodeURIComponent(moodRecordId)}/restore`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.RESTORE_ITEM, ACTIVITY_CATEGORIES.JOURNAL, {
      itemType: 'mood',
      moodRecordId,
    })
  }
}

// =========================================================
// Remember Today services
// =========================================================

interface CreateRememberTodayInput {
  userId: string
  mood: MoodLevel
  memorableEvent: string
  reason: string
  cause: string
  improvement: string
  action: string
  summary: string
  selectedDate?: string | Date
  withNotification: boolean
}

export const createRememberToday = async (rememberData: CreateRememberTodayInput): Promise<RememberToday> => {
  const data = await api().request<RememberTodayRow>('POST', '/v1/remember-today', {
    body: {
      mood_level: rememberData.mood,
      memorable_event: rememberData.memorableEvent,
      reason: rememberData.reason,
      cause: rememberData.cause,
      improvement: rememberData.improvement,
      action: rememberData.action,
      summary: rememberData.summary,
      selected_date: rememberData.selectedDate ? new Date(rememberData.selectedDate).toISOString() : null,
      with_notification: rememberData.withNotification,
    },
  })

  await logUserActivity(rememberData.userId, ACTIVITY_ACTIONS.CREATE_REMEMBER, ACTIVITY_CATEGORIES.JOURNAL, {
    rememberId: data.id,
    mood: rememberData.mood,
    summaryLength: rememberData.summary?.length || 0,
    hasSelectedDate: !!rememberData.selectedDate,
    withNotification: rememberData.withNotification,
  })

  return mapRememberTodayRow(data)
}

export const getRememberToday = async (_userId: string, limitCount = 30): Promise<RememberToday[]> => {
  try {
    const rows = await api().request<RememberTodayRow[]>('GET', '/v1/remember-today', { query: { limit: limitCount } })
    return rows.map(mapRememberTodayRow)
  } catch (error) {
    console.error('Error fetching remember today records:', error)
    return []
  }
}

export const getRememberTodayItem = async (id: string): Promise<RememberToday | null> => {
  try {
    const row = await api().request<RememberTodayRow>('GET', `/v1/remember-today/${encodeURIComponent(id)}`)
    return mapRememberTodayRow(row)
  } catch (error) {
    if (!isNotFound(error)) console.error('Error fetching remember today item:', error)
    return null
  }
}

export const updateRememberToday = async (rememberTodayId: string, rememberData: Partial<RememberToday>) => {
  await api().request('PATCH', `/v1/remember-today/${encodeURIComponent(rememberTodayId)}`, {
    body: {
      ...(rememberData.summary !== undefined ? { summary: rememberData.summary } : {}),
      ...(rememberData.withNotification !== undefined ? { with_notification: rememberData.withNotification } : {}),
    },
  })
}

export const deleteRememberToday = async (rememberTodayId: string, userId?: string) => {
  await api().request('DELETE', `/v1/remember-today/${encodeURIComponent(rememberTodayId)}`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.DELETE_REMEMBER, ACTIVITY_CATEGORIES.JOURNAL, {
      rememberTodayId,
    })
  }
}

export const restoreRememberToday = async (rememberTodayId: string, userId?: string) => {
  await api().request('POST', `/v1/remember-today/${encodeURIComponent(rememberTodayId)}/restore`)
  if (userId) {
    await logUserActivity(userId, ACTIVITY_ACTIONS.RESTORE_ITEM, ACTIVITY_CATEGORIES.JOURNAL, {
      itemType: 'remember',
      rememberTodayId,
    })
  }
}

// =========================================================
// 성격 검사 콘텐츠(설명 문구) — personality_test_content 테이블에서 조회
// =========================================================
// content_key -> content(jsonb) 형태의 flat map으로 반환한다.
// - 도형심리: circle/triangle/square/s
// - 에니어그램: gridMap(조합->유형 매핑 1건) + type1~type9(유형별 설명)
// - 생일인생주기: 0~22(카드 번호)
// 화면 코드가 원래 정적 JSON을 import해서 쓰던 형태와 동일하게 쓸 수 있도록
// key로 바로 인덱싱 가능한 객체로 변환해서 돌려준다.
export const getPersonalityTestContent = async (
  testType: PersonalityTestType
): Promise<Record<string, any>> => {
  return api().request<Record<string, any>>('GET', `/v1/personality-content/${encodeURIComponent(testType)}`)
}

interface CreatePersonalityTestResultInput {
  userId: string
  testType: PersonalityTestType
  input: Record<string, unknown>
  resultKey: string
}

export const createPersonalityTestResult = async (
  data: CreatePersonalityTestResultInput
): Promise<PersonalityTestResult> => {
  const row = await api().request<PersonalityTestResultRow>('POST', '/v1/personality-results', {
    body: { test_type: data.testType, input: data.input, result_key: data.resultKey },
  })

  await logUserActivity(data.userId, ACTIVITY_ACTIONS.CREATE_PERSONALITY_TEST, ACTIVITY_CATEGORIES.JOURNAL, {
    personalityTestResultId: row.id,
    testType: data.testType,
    resultKey: data.resultKey,
  })

  return mapPersonalityTestResultRow(row)
}

export const getPersonalityTestResults = async (
  _userId: string,
  testType?: PersonalityTestType
): Promise<PersonalityTestResult[]> => {
  try {
    const rows = await api().request<PersonalityTestResultRow[]>('GET', '/v1/personality-results', {
      query: { testType },
    })
    return rows.map(mapPersonalityTestResultRow)
  } catch (error) {
    console.error('Error fetching personality test results:', error)
    return []
  }
}

export const getPersonalityTestResultById = async (id: string): Promise<PersonalityTestResult | null> => {
  try {
    const row = await api().request<PersonalityTestResultRow>('GET', `/v1/personality-results/${encodeURIComponent(id)}`)
    return mapPersonalityTestResultRow(row)
  } catch (error) {
    if (!isNotFound(error)) console.error('Error fetching personality test result:', error)
    return null
  }
}

// =========================================================
// 휴지통 (T5): deleted_at 기반 소프트 삭제 조회/복원 - 별도 테이블 없음
// =========================================================

export const getTrashItems = async (_userId: string): Promise<TrashItem[]> => {
  // 14일 보관 기준은 서버가 적용한다.
  const res = await api().request<{ snaps: SnapRow[]; moodRecords: MoodRecordRow[]; rememberToday: RememberTodayRow[] }>(
    'GET',
    '/v1/trash'
  )

  const items: TrashItem[] = []

  for (const row of res.snaps ?? []) {
    const snap = mapSnapRow(row)
    items.push({ id: snap.id, type: 'snap', deletedAt: snap.deletedAt as Date, title: snap.title, data: snap })
  }
  for (const row of res.moodRecords ?? []) {
    const record = mapMoodRecordRow(row)
    items.push({
      id: record.id,
      type: 'mood',
      deletedAt: record.deletedAt as Date,
      title: record.note || '마음 기록',
      data: record,
    })
  }
  for (const row of res.rememberToday ?? []) {
    const record = mapRememberTodayRow(row)
    items.push({
      id: record.id,
      type: 'remember',
      deletedAt: record.deletedAt as Date,
      title: record.summary || '오늘 기록',
      data: record,
    })
  }

  items.sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime())
  return items
}

export const restoreTrashItem = async (type: TrashItem['type'], id: string, userId?: string) => {
  if (type === 'snap') return restoreSnap(id, userId)
  if (type === 'mood') return restoreMoodRecord(id, userId)
  return restoreRememberToday(id, userId)
}

// =========================================================
// Sentiment analysis services
// =========================================================

export const getSentimentAnalysisForUser = async (
  _userId: string,
  _limitCount = 200
): Promise<SentimentAnalysis[]> => {
  // 서버가 최신 200건을 돌려준다.
  const rows = await api().request<SentimentAnalysisRow[]>('GET', '/v1/sentiment')
  return rows.map(mapSentimentAnalysisRow)
}

export const getSentimentAnalysisPreference = async (_userId: string): Promise<boolean> => {
  const res = await api().request<{ enabled: boolean }>('GET', '/v1/profile/sentiment-preference')
  return res.enabled ?? true
}

export const updateSentimentAnalysisPreference = async (
  _userId: string,
  enabled: boolean
): Promise<void> => {
  await api().request('PUT', '/v1/profile/sentiment-preference', { body: { enabled } })
}
