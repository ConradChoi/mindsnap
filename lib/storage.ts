// 사진/음성 업로드 + 서명 URL 발급 (새 API의 /v1/media/*).
//
// DB(snaps.image_path/audio_path)에는 경로만 저장하고, 화면에 보여줄 때마다 서명 URL을 받는다.
// 서명 URL 자체는 저장하지 않는다.

import { getApi } from './api/instance'

const SIGNED_URL_CHUNK = 50

export const uploadSnapMedia = async (
  _userId: string,
  snapId: string,
  kind: 'image' | 'audio',
  file: File | Blob
): Promise<string> => {
  // 업로드 URL 요청과 PUT에 같은 값을 써야 한다(서명에 포함되어 있어 다르면 S3가 거절한다).
  // 브라우저가 붙이는 파라미터(예: audio/webm;codecs=opus)는 API가 허용하지 않으므로 떼어 낸다.
  const baseType = (file.type || '').split(';')[0].trim().toLowerCase()
  const contentType = baseType || (kind === 'image' ? 'image/jpeg' : 'audio/webm')
  const { url, path } = await getApi().request<{ url: string; path: string }>('POST', '/v1/media/upload-url', {
    body: { snapId, kind, contentType, size: file.size },
  })

  // Content-Length는 브라우저가 붙인다.
  const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: file })
  if (!res.ok) throw new Error('파일 업로드에 실패했습니다.')
  return path
}

// 여러 경로의 서명 URL을 50개씩 묶어 받는다. 한 묶음이 실패하면 그 묶음의 URL만 빠진다.
export const getSignedUrlMap = async (
  paths: (string | null | undefined)[]
): Promise<Record<string, string>> => {
  const unique = Array.from(new Set(paths.filter((p): p is string => !!p)))
  const out: Record<string, string> = {}
  for (let i = 0; i < unique.length; i += SIGNED_URL_CHUNK) {
    const chunk = unique.slice(i, i + SIGNED_URL_CHUNK)
    try {
      const res = await getApi().request<{ urls: Record<string, string> }>('POST', '/v1/media/signed-urls', {
        body: { paths: chunk },
      })
      Object.assign(out, res.urls)
    } catch (error) {
      console.error('Failed to create signed URLs:', error)
    }
  }
  return out
}

export const getSignedUrl = async (
  path: string | null | undefined,
  // 서버가 만료 시간(1시간)을 정한다. 기존 시그니처 유지를 위해 남긴 인자.
  _expiresInSeconds?: number
): Promise<string | undefined> => {
  if (!path) return undefined
  const map = await getSignedUrlMap([path])
  return map[path]
}

export const getSignedUrls = async (
  paths: { imagePath?: string | null; audioPath?: string | null }
): Promise<{ imageUrl?: string; audioUrl?: string }> => {
  const map = await getSignedUrlMap([paths.imagePath, paths.audioPath])
  return {
    imageUrl: paths.imagePath ? map[paths.imagePath] : undefined,
    audioUrl: paths.audioPath ? map[paths.audioPath] : undefined,
  }
}
