import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface ObjectStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  putFile(key: string, filePath: string, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

function safeJoin(rootDir: string, key: string): string {
  const cleanKey = normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
  return join(rootDir, cleanKey);
}

/** Stockage objet local simulant R2 (utilisé en dev, tests et rejeu hors ligne). */
export class LocalFsStorage implements ObjectStorage {
  constructor(private readonly rootDir: string) {}

  async put(key: string, body: Uint8Array, _contentType: string): Promise<void> {
    const target = safeJoin(this.rootDir, key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }

  async putFile(key: string, filePath: string, _contentType: string): Promise<void> {
    const target = safeJoin(this.rootDir, key);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(filePath, target);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const target = safeJoin(this.rootDir, key);
      const buf = await readFile(target);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(safeJoin(this.rootDir, key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(safeJoin(this.rootDir, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
}

export interface R2S3Config {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** Stockage objet Cloudflare R2 privé via API S3 (utilisé dans Cloud Run Jobs). */
export class R2S3Storage implements ObjectStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: R2S3Config) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: 'auto',
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      })
    );
  }

  async putFile(key: string, filePath: string, contentType: string): Promise<void> {
    const info = await stat(filePath);
    const body = createReadStream(filePath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentLength: info.size,
        ContentType: contentType,
      })
    );
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      if (!res.Body) return null;
      return await res.Body.transformToByteArray();
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
  }
}
