import { formatRupiah } from '../../common/money/rupiah';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { toBuffer } from 'qrcode';

const FONTS = join(__dirname, '..', '..', '..', 'assets', 'fonts');
const NAVY = '#1E3A5F';
const SLATE = '#475569';
const AMBER = '#B45309';

export interface ReceiptData {
  id: string;
  code: string;
  status: string;
  givenAt: Date;
  respondedAt: Date;
  giver: { name: string; role: string };
  receiver: { name: string; role: string };
  items: { code: string; given: bigint; received: bigint }[];
  totalGiven: bigint;
  totalReceived: bigint;
  reason: string | null;
  giveLocation: string | null;
  receiveLocation: string | null;
  distanceM: number | null;
  distanceFlagged: boolean;
  givePhoto: Buffer | null;
  receivePhoto: Buffer | null;
  verifyUrl: string;
}

const ROLE: Record<string, string> = {
  SUPER_ADMIN: 'Super admin',
  TREASURER: 'Bendahara',
  FIELD_TEAM: 'Tim lapangan',
};
const DECISION: Record<string, string> = {
  ACCEPTED: 'Diterima sesuai',
  ACCEPTED_WITH_DISCREPANCY: 'Diterima dengan selisih',
};

export const rupiah = formatRupiah;

/** `16 Des 2026, 14.30 WIB` */
export function wib(d: Date) {
  const parts = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')} ${get('month').replace('.', '')} ${get('year')}, ${get('hour')}.${get('minute')} WIB`;
}

/** Tanda terima serah terima A4 (FR-HO-010). Hash SHA-256 dihitung pemanggil dari buffer hasil. */
export async function receiptPdf(r: ReceiptData): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    info: { Title: `Tanda terima ${r.code}`, Author: 'Jejak Amanah', CreationDate: r.respondedAt },
  });
  doc.registerFont('body', join(FONTS, 'PlusJakartaSans-Regular.ttf'));
  doc.registerFont('bold', join(FONTS, 'PlusJakartaSans-Bold.ttf'));
  doc.registerFont('mono', join(FONTS, 'JetBrainsMono-SemiBold.ttf'));
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;

  // Kepala
  doc.font('bold').fontSize(18).fillColor(NAVY).text('Jejak Amanah', left, 48);
  doc.font('body').fontSize(10).fillColor(SLATE).text('Setiap amanah sampai tujuan.');
  doc.font('bold').fontSize(14).fillColor('#0F172A').text('Tanda terima serah terima dana', left, 100);
  doc.font('mono').fontSize(12).fillColor(NAVY).text(r.code);
  const qr = await toBuffer(r.verifyUrl, { errorCorrectionLevel: 'M', margin: 0, width: 240 });
  doc.image(qr, left + width - 84, 48, { width: 84 });
  doc
    .font('body')
    .fontSize(7)
    .fillColor(SLATE)
    .text('Pindai untuk cek keaslian', left + width - 100, 136, { width: 116, align: 'center' });

  doc
    .moveTo(left, 160)
    .lineTo(left + width, 160)
    .lineWidth(0.5)
    .strokeColor('#CBD5E1')
    .stroke();

  const row = (label: string, value: string, y: number, color = '#0F172A') => {
    doc.font('body').fontSize(9).fillColor(SLATE).text(label, left, y, { width: 130 });
    doc
      .font('bold')
      .fontSize(10)
      .fillColor(color)
      .text(value, left + 135, y, { width: width - 135 });
    return doc.y + 4;
  };
  let y = 172;
  y = row('Keputusan', DECISION[r.status] ?? r.status, y, r.status === 'ACCEPTED' ? '#15803D' : AMBER);
  y = row('Diserahkan', wib(r.givenAt), y);
  y = row('Diterima', wib(r.respondedAt), y);
  y = row('Pemberi', `${r.giver.name} (${ROLE[r.giver.role] ?? r.giver.role})`, y);
  y = row('Penerima', `${r.receiver.name} (${ROLE[r.receiver.role] ?? r.receiver.role})`, y);
  y = row('Lokasi penyerahan', r.giveLocation ?? 'Tidak tercatat', y);
  y = row('Lokasi penerimaan', r.receiveLocation ?? 'Tidak tercatat', y);
  y = row(
    'Jarak kedua pihak',
    r.distanceM === null
      ? 'Tidak bisa dihitung'
      : `${Math.round(r.distanceM)} m${r.distanceFlagged ? ' (melebihi batas)' : ''}`,
    y,
    r.distanceFlagged ? AMBER : '#0F172A',
  );

  // Tabel batch
  y += 8;
  const col = [left, left + 200, left + 330];
  doc.rect(left, y, width, 20).fill('#F1F5F9');
  doc.font('bold').fontSize(9).fillColor(SLATE);
  doc.text('Setoran', col[0] + 8, y + 6);
  doc.text('Diserahkan', col[1], y + 6, { width: 120, align: 'right' });
  doc.text('Diterima', col[2], y + 6, { width: width - 330 - 8, align: 'right' });
  y += 24;
  for (const it of r.items) {
    doc
      .font('mono')
      .fontSize(9)
      .fillColor('#0F172A')
      .text(it.code, col[0] + 8, y);
    doc.font('body').fontSize(9).text(rupiah(it.given), col[1], y, { width: 120, align: 'right' });
    doc.fillColor(it.received === it.given ? '#0F172A' : AMBER).text(rupiah(it.received), col[2], y, {
      width: width - 330 - 8,
      align: 'right',
    });
    y += 16;
  }
  doc
    .moveTo(left, y)
    .lineTo(left + width, y)
    .lineWidth(0.5)
    .strokeColor('#CBD5E1')
    .stroke();
  y += 6;
  doc
    .font('bold')
    .fontSize(10)
    .fillColor('#0F172A')
    .text('Total', col[0] + 8, y);
  doc.text(rupiah(r.totalGiven), col[1], y, { width: 120, align: 'right' });
  doc
    .fillColor(r.totalReceived === r.totalGiven ? '#0F172A' : AMBER)
    .text(rupiah(r.totalReceived), col[2], y, {
      width: width - 330 - 8,
      align: 'right',
    });
  y += 22;
  if (r.totalReceived !== r.totalGiven) {
    const diff = r.totalReceived - r.totalGiven;
    doc
      .font('bold')
      .fontSize(9)
      .fillColor(AMBER)
      .text(`Selisih ${diff < 0n ? '-' : '+'}${rupiah(diff < 0n ? -diff : diff)}`, left, y);
    doc
      .font('body')
      .fontSize(9)
      .fillColor('#0F172A')
      .text(`Alasan: ${r.reason ?? '-'}`, left, doc.y + 2, { width });
    y = doc.y + 10;
  }

  // Foto
  const photoW = (width - 16) / 2;
  const photoH = 170;
  if (y + photoH + 30 > doc.page.height - 110) {
    doc.addPage();
    y = 48;
  }
  const photo = (buf: Buffer | null, label: string, x: number) => {
    doc.font('body').fontSize(8).fillColor(SLATE).text(label, x, y);
    if (buf) doc.image(buf, x, y + 12, { fit: [photoW, photoH], align: 'center', valign: 'center' });
    else
      doc
        .rect(x, y + 12, photoW, photoH)
        .lineWidth(0.5)
        .strokeColor('#CBD5E1')
        .stroke();
  };
  photo(r.givePhoto, 'Foto penyerahan', left);
  photo(r.receivePhoto, 'Foto penerimaan', left + photoW + 16);
  y += photoH + 24;

  doc
    .font('bold')
    .fontSize(9)
    .fillColor('#15803D')
    .text('Diverifikasi Google Authenticator oleh kedua pihak.', left, y);
  doc
    .font('body')
    .fontSize(8)
    .fillColor(SLATE)
    .text(`Cek keaslian: ${r.verifyUrl}`, left, doc.y + 4, { width })
    .text(
      'Sidik jari SHA-256 berkas ini tercatat di sistem dan tampil di halaman cek keaslian. Berkas yang diubah akan punya sidik jari berbeda.',
      { width },
    );

  doc.end();
  return done;
}
