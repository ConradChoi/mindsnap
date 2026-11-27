export const NETWORK_MESSAGE = '네트워크 연결을 확인해주세요.';
export const INTERNAL_MESSAGE = '요청 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.';

export class ApiError extends Error {
  status: number;
  code: string;
  field?: string;
  extra: Record<string, unknown>;

  constructor(status: number, code: string, message: string, field?: string, extra?: Record<string, unknown>) {
    super(message);
    // target es5에서 Error 하위 클래스의 instanceof가 깨지지 않게 한다.
    Object.setPrototypeOf(this, ApiError.prototype);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.extra = extra || {};
  }
}

export function networkError(): ApiError {
  return new ApiError(0, 'network', NETWORK_MESSAGE);
}

// 서버 응답 본문(이미 파싱했거나 파싱 실패 시 undefined)을 ApiError로 바꾼다.
export function toApiError(status: number, body: unknown): ApiError {
  const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.code === 'string' && typeof e.message === 'string') {
      const extra: Record<string, unknown> = {};
      Object.keys(e).forEach((k) => {
        if (k !== 'code' && k !== 'message' && k !== 'field') extra[k] = e[k];
      });
      return new ApiError(status, e.code, e.message, typeof e.field === 'string' ? e.field : undefined, extra);
    }
  }
  return new ApiError(status, 'internal', INTERNAL_MESSAGE);
}
