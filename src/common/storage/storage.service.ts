import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Penyimpanan objek S3: Syln Dev (berbasis Cloudflare R2), path-style, region auto (SRS §12). Pindah tempat = ganti env saja.
 * Bucket privat; klien hanya mendapat URL bertanda tangan yang berumur pendek.
 */
@Injectable()
export class StorageService {
  private client: S3Client | null = null;
  private bucket = '';

  constructor(private readonly config: ConfigService) {}

  private s3() {
    if (this.client) return this.client;
    const endpoint = this.config.get<string>('S3_ENDPOINT');
    const bucket = this.config.get<string>('S3_BUCKET');
    const accessKeyId = this.config.get<string>('S3_ACCESS_KEY');
    const secretAccessKey = this.config.get<string>('S3_SECRET_KEY');
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY wajib diisi untuk media.');
    }
    this.bucket = bucket;
    this.client = new S3Client({
      endpoint,
      region: this.config.get<string>('S3_REGION') ?? 'auto',
      forcePathStyle: this.config.get<string>('S3_FORCE_PATH_STYLE') !== 'false',
      credentials: { accessKeyId, secretAccessKey },
      // Tanpa ini SDK menaruh checksum CRC32 body kosong di URL presigned PUT; keutuhan file dicek lewat SHA-256 saat complete.
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    return this.client;
  }

  /** URL PUT bertanda tangan. Content-Type dan panjang ikut ditandatangani agar tidak bisa diganti. */
  async presignPut(key: string, mime: string, sizeBytes: number, ttlSeconds: number) {
    const url = await getSignedUrl(
      this.s3(),
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mime, ContentLength: sizeBytes }),
      { expiresIn: ttlSeconds },
    );
    return { url, headers: { 'Content-Type': mime } };
  }

  /** `downloadName` membuat browser mengunduh dengan nama file itu (laporan). */
  presignGet(key: string, ttlSeconds: number, downloadName?: string) {
    return getSignedUrl(
      this.s3(),
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(downloadName ? { ResponseContentDisposition: `attachment; filename="${downloadName}"` } : {}),
      }),
      { expiresIn: ttlSeconds },
    );
  }

  /** Ukuran objek, atau null bila belum diunggah. */
  async size(key: string): Promise<number | null> {
    try {
      const res = await this.s3().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return res.ContentLength ?? null;
    } catch (e) {
      if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  /** Hapus objek; tidak error bila objeknya memang tidak ada. Hanya untuk media yatim. */
  async removeObject(key: string) {
    await this.s3().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async put(key: string, body: Buffer, mime: string) {
    await this.s3().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: mime }),
    );
  }
}

@Global()
@Module({ providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
