import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { toBuffer } from 'qrcode';

const FONTS = join(__dirname, '..', '..', '..', 'assets', 'fonts');
const MM = 72 / 25.4;
const COLS = 3;
const ROWS = 7;
const W = 70 * MM;
const H = 42.3 * MM;
const QR = 32 * MM;
const NAVY = '#1E3A5F';

/** Isi QR stiker kotak (FR-BOX-013/014). */
export const qrPayload = (boxId: string) => `JA:BOX:${boxId}`;

/** PDF A4 berisi stiker QR 3 × 7 per halaman (ukuran label 70 × 42,3 mm). */
export async function qrSheetPdf(
  boxes: { id: string; code: string; placeName: string | null }[],
): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 0, info: { Title: 'Stiker QR Jejak Amanah' } });
  doc.registerFont('body', join(FONTS, 'PlusJakartaSans-Regular.ttf'));
  doc.registerFont('bold', join(FONTS, 'PlusJakartaSans-Bold.ttf'));
  doc.registerFont('mono', join(FONTS, 'JetBrainsMono-SemiBold.ttf'));
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const left = (doc.page.width - COLS * W) / 2;
  const top = (doc.page.height - ROWS * H) / 2;
  for (let i = 0; i < boxes.length; i++) {
    const slot = i % (COLS * ROWS);
    if (i > 0 && slot === 0) doc.addPage();
    const x = left + (slot % COLS) * W;
    const y = top + Math.floor(slot / COLS) * H;
    const b = boxes[i];
    const png = await toBuffer(qrPayload(b.id), { errorCorrectionLevel: 'M', margin: 0, width: 300 });
    doc
      .rect(x + 1, y + 1, W - 2, H - 2)
      .lineWidth(0.3)
      .strokeColor('#CBD5E1')
      .stroke();
    doc.image(png, x + 4 * MM, y + (H - QR) / 2, { width: QR, height: QR });
    const tx = x + 4 * MM + QR + 3 * MM;
    const tw = W - (tx - x) - 3 * MM;
    doc
      .font('bold')
      .fontSize(7)
      .fillColor(NAVY)
      .text('JEJAK AMANAH', tx, y + 7 * MM, { width: tw });
    doc
      .font('mono')
      .fontSize(10)
      .fillColor('#0F172A')
      .text(b.code, tx, y + 12 * MM, { width: tw });
    doc
      .font('body')
      .fontSize(7.5)
      .fillColor('#334155')
      .text(b.placeName ?? '', tx, y + 19 * MM, { width: tw, height: 13 * MM, ellipsis: true });
    doc
      .font('body')
      .fontSize(6)
      .fillColor('#64748B')
      .text('Setiap amanah sampai tujuan', tx, y + H - 8 * MM, { width: tw });
  }
  if (!boxes.length) doc.font('body').fontSize(12).text('Tidak ada kotak untuk dicetak.', 72, 72);
  doc.end();
  return done;
}
