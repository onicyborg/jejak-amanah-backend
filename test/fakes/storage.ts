/** Penyimpanan S3 tiruan di memori untuk tes e2e (tanpa MinIO). `upload` meniru PUT dari perangkat. */
export class FakeStorage {
  readonly objects = new Map<string, Buffer>();

  presignPut(key: string, mime: string) {
    return Promise.resolve({ url: `fake://put/${key}`, headers: { 'Content-Type': mime } });
  }
  presignGet(key: string) {
    return Promise.resolve(`fake://get/${key}`);
  }
  size(key: string) {
    return Promise.resolve(this.objects.get(key)?.length ?? null);
  }
  get(key: string) {
    const b = this.objects.get(key);
    return b ? Promise.resolve(b) : Promise.reject(new Error('NoSuchKey'));
  }
  removeObject(key: string) {
    // eslint-disable-next-line no-restricted-syntax -- Map tiruan penyimpanan, bukan data keuangan
    this.objects.delete(key);
    return Promise.resolve();
  }
  put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return Promise.resolve();
  }
  /** Simulasi klien mengunggah ke uploadUrl. */
  upload(uploadUrl: string, body: Buffer) {
    this.objects.set(uploadUrl.replace('fake://put/', ''), body);
  }
}
