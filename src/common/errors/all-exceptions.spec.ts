import { BadRequestException, NotFoundException } from '@nestjs/common';
import { toErrorResponse } from './all-exceptions.filter';
import { AppError } from './app-error';

describe('format error (SRS §8.1, §15)', () => {
  it('AppError memakai status dan pesan dari SRS', () => {
    const { status, body } = toErrorResponse(new AppError('HANDOVER_NOT_HOLDER', { batchId: 'b1' }));
    expect(status).toBe(403);
    expect(body.error).toEqual({
      code: 'HANDOVER_NOT_HOLDER',
      message: 'Anda bukan pemegang batch ini.',
      details: { batchId: 'b1' },
    });
  });
  it('validasi meneruskan pesan per field', () => {
    const { status, body } = toErrorResponse(new BadRequestException(['name should not be empty']));
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toEqual({ fields: ['name should not be empty'] });
  });
  it('404 dan error tak terduga tidak membocorkan detail', () => {
    expect(toErrorResponse(new NotFoundException()).body.error.code).toBe('NOT_FOUND');
    const r = toErrorResponse(new Error('koneksi db putus: password=xxx'));
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('password');
  });
});
