import type { INestApplication } from '@nestjs/common';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import request from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { fakeStorage } from '../helpers';

export async function jpeg(seed = Math.random()) {
  const c = Math.floor(seed * 255);
  return sharp({ create: { width: 800, height: 600, channels: 3, background: { r: c, g: 120, b: 80 } } })
    .jpeg()
    .toBuffer();
}

/** Alur lengkap seperti di HP: upload-url → PUT → complete. Mengembalikan id media READY. */
export async function uploadPhoto(
  app: INestApplication,
  auth: Record<string, string>,
  opts: { purpose?: string; source?: 'CAMERA' | 'GALLERY'; body?: Buffer } = {},
) {
  const body = opts.body ?? (await jpeg());
  const id = uuidv7();
  const http = () => request(app.getHttpServer());
  const res = await http()
    .post('/api/v1/media/upload-url')
    .set(auth)
    .send({
      id,
      purpose: opts.purpose ?? 'BOX',
      mime: 'image/jpeg',
      sizeBytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      source: opts.source ?? 'CAMERA',
      lat: -1.2654,
      lng: 116.8312,
      accuracyM: 8,
    })
    .expect(200);
  fakeStorage.upload(res.body.data.uploadUrl, body);
  await http().post(`/api/v1/media/${id}/complete`).set(auth).expect(200);
  return id;
}
