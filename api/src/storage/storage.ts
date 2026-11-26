export interface Storage {
  /** signed PUT URL; Content-Type and Content-Length are part of the signature */
  presignPut(key: string, contentType: string, contentLength: number, ttlSeconds: number): Promise<string>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
  /** missing keys are not an error */
  delete(keys: string[]): Promise<void>;
  /** deletes every object under a `<uuid>/` prefix (anything else throws), returns how many */
  deletePrefix(prefix: string): Promise<number>;
  /** every object (optionally under `prefix`) in key order, paging internally; errors are thrown, never swallowed */
  list(prefix?: string): AsyncIterable<StoredObject>;
}

/** lastModified: when the object was last written (a store that cannot tell reports "now", so the object is treated as new) */
export type StoredObject = { key: string; lastModified: Date };

const USER_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/i;

/** deletePrefix only works on one user's folder (`<uuid>/`), so a short prefix can never sweep across users */
export function assertUserPrefix(prefix: string): void {
  if (!USER_PREFIX_RE.test(prefix)) throw new Error('deletePrefix needs a prefix of the form <uuid>/');
}

export class MemoryStorage implements Storage {
  objects = new Map<string, { body: Buffer; contentType: string; lastModified?: Date }>();

  async presignPut(key: string, contentType: string, contentLength: number, ttlSeconds: number): Promise<string> {
    return `memory://put/${key}?type=${encodeURIComponent(contentType)}&length=${contentLength}&expires=${ttlSeconds}`;
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    return `memory://get/${key}?expires=${ttlSeconds}`;
  }

  async delete(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
  }

  async deletePrefix(prefix: string): Promise<number> {
    assertUserPrefix(prefix);
    let n = 0;
    for (const k of [...this.objects.keys()]) {
      if (k.startsWith(prefix)) {
        this.objects.delete(k);
        n++;
      }
    }
    return n;
  }

  async *list(prefix = ''): AsyncIterable<StoredObject> {
    for (const k of [...this.objects.keys()].sort()) {
      if (k.startsWith(prefix)) yield { key: k, lastModified: this.objects.get(k)?.lastModified ?? new Date() };
    }
  }
}
