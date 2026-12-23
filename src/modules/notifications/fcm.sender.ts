import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface PushMessage {
  token: string;
  title: string;
  body: string | null;
  data: Record<string, string>;
  highPriority: boolean;
}

/**
 * Kirim push lewat FCM HTTP v1 (FR-NTF-002). Aktif hanya bila `FCM_SERVICE_ACCOUNT_FILE` diisi
 * (berkas JSON service account proyek Firebase). Tanpa itu, notifikasi tetap tersimpan di inbox.
 */
@Injectable()
export class FcmSender {
  private readonly logger = new Logger(FcmSender.name);
  private readonly account: ServiceAccount | null;
  private token: { value: string; exp: number } | null = null;

  constructor(config: ConfigService) {
    const file = config.get<string>('FCM_SERVICE_ACCOUNT_FILE');
    this.account = file ? (JSON.parse(readFileSync(file, 'utf8')) as ServiceAccount) : null;
  }

  get enabled() {
    return this.account !== null;
  }

  /** Mengembalikan message id FCM, atau null bila push tidak aktif / token tidak berlaku lagi. */
  async send(msg: PushMessage): Promise<string | null> {
    if (!this.account) return null;
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: msg.token,
            notification: { title: msg.title, body: msg.body ?? undefined },
            data: msg.data,
            android: { priority: msg.highPriority ? 'HIGH' : 'NORMAL' },
          },
        }),
      },
    );
    if (!res.ok) {
      // Token kedaluwarsa/aplikasi dihapus: bukan error server. Isi token tidak pernah dicatat.
      this.logger.warn(`FCM gagal (${res.status})`);
      return null;
    }
    return ((await res.json()) as { name: string }).name;
  }

  private async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.exp - 60 > now) return this.token.value;
    const a = this.account!;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: a.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(a.private_key, 'base64url');
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
    });
    if (!res.ok) throw new Error(`Token FCM gagal (${res.status})`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, exp: now + json.expires_in };
    return json.access_token;
  }
}
