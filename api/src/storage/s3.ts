import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { assertUserPrefix, type Storage, type StoredObject } from './storage.js';

const DELETE_BATCH = 1000; // S3 DeleteObjects limit

// WHEN_REQUIRED: the default (WHEN_SUPPORTED) bakes the CRC32 of an empty body into presigned PUT URLs, which makes real uploads fail with BadDigest.
export function createS3Client(region: string, credentials?: S3ClientConfig['credentials']): S3Client {
  return new S3Client({ region, requestChecksumCalculation: 'WHEN_REQUIRED', ...(credentials ? { credentials } : {}) });
}

export class S3Storage implements Storage {
  private readonly client: S3Client;

  constructor(
    private readonly bucket: string,
    region: string,
    client?: S3Client,
  ) {
    this.client = client ?? createS3Client(region);
  }

  presignPut(key: string, contentType: string, contentLength: number, ttlSeconds: number): Promise<string> {
    // content-length must be listed as signable, otherwise the presigner drops it and the size limit would not be enforced
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: contentLength }), {
      expiresIn: ttlSeconds,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
  }

  presignGet(key: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async delete(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const r = await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
      if (r.Errors && r.Errors.length > 0) throw new Error(`S3 delete failed for ${r.Errors.length} object(s)`);
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    assertUserPrefix(prefix);
    let total = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k);
      if (keys.length > 0) {
        await this.delete(keys);
        total += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return total;
  }

  // ListObjectsV2 returns keys in UTF-8 binary order, 1000 per page
  async *list(prefix?: string): AsyncIterable<StoredObject> {
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key) yield { key: o.Key, lastModified: o.LastModified ?? new Date() };
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
}
