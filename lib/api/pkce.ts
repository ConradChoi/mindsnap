function base64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 32바이트 난수 → base64url 43자(RFC 7636 §4.1의 43~128자, [A-Za-z0-9-_] ⊂ 허용 문자).
export function createVerifier(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return base64url(bytes);
}

export async function challengeS256(verifier: string): Promise<string> {
  const data = new Uint8Array(verifier.length);
  for (let i = 0; i < verifier.length; i++) data[i] = verifier.charCodeAt(i);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return base64url(new Uint8Array(digest));
}
