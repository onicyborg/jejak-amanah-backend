import ExcelJS from 'exceljs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { formatRupiah as rupiah } from '../../common/money/rupiah';
import { wib } from '../handovers/receipt-pdf';

const FONTS = join(__dirname, '..', '..', '..', 'assets', 'fonts');
const NAVY = '#1E3A5F';
const INK = '#0F172A';
const SLATE = '#475569';
const STRIPE = '#F8FAFC';
const AMBER = '#B45309';
const GREEN = '#15803D';

const MONTHS = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];
export const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/** Label status dana sesuai Brand §3.7 (sama dengan badge di web). */
export function statusLabel(status: string, holderRole: string) {
  if (status === 'HELD') return holderRole === 'FIELD_TEAM' ? 'Di tim lapangan' : 'Di bendahara';
  return (
    { IN_HANDOVER: 'Menunggu penerima', DEPOSITED: 'Disetor', VERIFIED: 'Terverifikasi' }[status] ?? status
  );
}
const ROLE: Record<string, string> = {
  SUPER_ADMIN: 'Super admin',
  TREASURER: 'Bendahara',
  FIELD_TEAM: 'Tim lapangan',
};

/** `16 Des 2026` */
export function wibDate(d: Date) {
  return wib(d).split(',')[0];
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export interface MonthlyData {
  month: string; // YYYY-MM
  generatedAt: Date;
  summary: {
    tripCount: number;
    pickupCount: number;
    counted: bigint;
    received: bigint;
    deposited: bigint;
    verified: bigint;
    discrepancy: bigint;
    inTransit: bigint;
  };
  batches: {
    code: string;
    countedAt: Date;
    boxCount: number;
    counted: bigint;
    current: bigint;
    holder: string;
    holderRole: string;
    status: string;
    deposit: string | null;
  }[];
  discrepancies: {
    code: string;
    at: Date;
    giver: string;
    receiver: string;
    given: bigint;
    received: bigint;
    reason: string | null;
  }[];
}

export interface ChainData {
  generatedAt: Date;
  code: string;
  status: string;
  counted: bigint;
  current: bigint;
  holder: string;
  holderRole: string;
  events: { at: Date; title: string; lines: string[]; photos: Buffer[]; warn?: boolean }[];
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function newDoc(title: string, at: Date) {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    bufferPages: true,
    info: { Title: title, Author: 'Jejak Amanah', CreationDate: at },
  });
  doc.registerFont('body', join(FONTS, 'PlusJakartaSans-Regular.ttf'));
  doc.registerFont('bold', join(FONTS, 'PlusJakartaSans-Bold.ttf'));
  doc.registerFont('mono', join(FONTS, 'JetBrainsMono-SemiBold.ttf'));
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  return { doc, done };
}

/** Nomor halaman + waktu cetak di setiap halaman isi. */
function footer(doc: PDFKit.PDFDocument, at: Date, skipFirst: boolean) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    if (skipFirst && i === range.start) continue;
    doc.switchToPage(i);
    const bottom = doc.page.height - 32;
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    doc.page.margins.bottom = 0;
    doc
      .font('body')
      .fontSize(8)
      .fillColor(SLATE)
      .text(`Jejak Amanah · dicetak ${wib(at)}`, left, bottom, { width, lineBreak: false })
      .text(`Halaman ${i + 1} dari ${range.count}`, left, bottom, {
        width,
        align: 'right',
        lineBreak: false,
      });
  }
}

function heading(doc: PDFKit.PDFDocument, text: string) {
  const left = doc.page.margins.left;
  if (doc.y > doc.page.height - 160) doc.addPage();
  doc.moveDown(0.8).font('bold').fontSize(14).fillColor(NAVY).text(text, left);
  doc.moveDown(0.4);
}

interface Col {
  label: string;
  width: number;
  align?: 'left' | 'right';
  mono?: boolean;
}

/** Tabel berselang-seling slate-50, total dengan garis atas navy (Brand §8.5). */
function table(doc: PDFKit.PDFDocument, cols: Col[], rows: string[][], total?: string[]) {
  const left = doc.page.margins.left;
  const rowH = 20;
  const drawHeader = () => {
    let x = left;
    const y = doc.y;
    doc.font('bold').fontSize(8.5).fillColor(SLATE);
    for (const c of cols) {
      doc.text(c.label, x + 4, y + 5, { width: c.width - 8, align: c.align ?? 'left', lineBreak: false });
      x += c.width;
    }
    doc.y = y + rowH;
  };
  drawHeader();
  rows.forEach((r, i) => {
    if (doc.y + rowH > doc.page.height - 56) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    const w = cols.reduce((a, c) => a + c.width, 0);
    if (i % 2 === 0) doc.rect(left, y, w, rowH).fill(STRIPE);
    let x = left;
    cols.forEach((c, j) => {
      doc
        .font(c.mono ? 'mono' : 'body')
        .fontSize(c.mono ? 8 : 9)
        .fillColor(INK)
        .text(r[j] ?? '', x + 4, y + 5, {
          width: c.width - 8,
          align: c.align ?? 'left',
          lineBreak: false,
          ellipsis: true,
          height: 11,
        });
      x += c.width;
    });
    doc.y = y + rowH;
  });
  if (total) {
    const y = doc.y;
    const w = cols.reduce((a, c) => a + c.width, 0);
    doc
      .moveTo(left, y)
      .lineTo(left + w, y)
      .lineWidth(1.2)
      .strokeColor(NAVY)
      .stroke();
    let x = left;
    cols.forEach((c, j) => {
      doc
        .font('bold')
        .fontSize(9)
        .fillColor(NAVY)
        .text(total[j] ?? '', x + 4, y + 6, {
          width: c.width - 8,
          align: c.align ?? 'left',
          lineBreak: false,
        });
      x += c.width;
    });
    doc.y = y + rowH + 4;
  }
  doc.x = left;
}

/** R01 Laporan bulanan PDF (Brand §8.5). */
export async function monthlyPdf(d: MonthlyData): Promise<Buffer> {
  const title = `Laporan Bulanan ${monthLabel(d.month)}`;
  const { doc, done } = newDoc(title, d.generatedAt);
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;

  // Sampul navy
  doc.rect(0, 0, doc.page.width, doc.page.height).fill(NAVY);
  doc.font('bold').fontSize(22).fillColor('#FFFFFF').text('Jejak Amanah', left, 96);
  doc.font('body').fontSize(11).fillColor('#C3D1E4').text('Setiap amanah sampai tujuan.');
  doc.font('bold').fontSize(30).fillColor('#FFFFFF').text(title, left, 330, { width });
  doc
    .font('body')
    .fontSize(11)
    .fillColor('#C3D1E4')
    .text(`Dibuat ${wib(d.generatedAt)}`, left, doc.y + 12);

  // Ringkasan
  doc.addPage();
  doc.font('bold').fontSize(18).fillColor(NAVY).text('Ringkasan', left, 48);
  doc.font('body').fontSize(9.5).fillColor(SLATE).text(monthLabel(d.month)).moveDown(0.8);
  const s = d.summary;
  const items: [string, string, string?][] = [
    ['Perjalanan', `${s.tripCount}`],
    ['Kotak diambil', `${s.pickupCount}`],
    ['Total dihitung', rupiah(s.counted)],
    ['Diterima bendahara', rupiah(s.received), 'dari tim lapangan'],
    ['Disetor ke bank', rupiah(s.deposited), `${rupiah(s.verified)} sudah terverifikasi`],
    ['Selisih serah terima', rupiah(s.discrepancy)],
    ['Belum terverifikasi bank', rupiah(s.inTransit), 'saat laporan dibuat'],
  ];
  const cardW = (width - 12) / 2;
  items.forEach(([label, value, note], i) => {
    const x = left + (i % 2) * (cardW + 12);
    const y = 110 + Math.floor(i / 2) * 64;
    doc.roundedRect(x, y, cardW, 56, 8).fill(STRIPE);
    doc
      .font('body')
      .fontSize(9)
      .fillColor(SLATE)
      .text(label, x + 12, y + 9, { width: cardW - 24 });
    doc
      .font('bold')
      .fontSize(15)
      .fillColor(INK)
      .text(value, x + 12, y + 22, { width: cardW - 24 });
    if (note)
      doc
        .font('body')
        .fontSize(7.5)
        .fillColor(SLATE)
        .text(note, x + 12, y + 41, { width: cardW - 24 });
  });
  doc.y = 110 + Math.ceil(items.length / 2) * 64;

  heading(doc, 'Rincian per setoran');
  if (!d.batches.length) {
    doc.font('body').fontSize(10).fillColor(SLATE).text('Tidak ada penghitungan pada bulan ini.');
  } else {
    table(
      doc,
      [
        { label: 'Kode', width: 78, mono: true },
        { label: 'Dihitung', width: 62 },
        { label: 'Kotak', width: 34, align: 'right' },
        { label: 'Nominal', width: 78, align: 'right' },
        { label: 'Dipegang / disetor', width: 150 },
        { label: 'Status', width: 97 },
      ],
      d.batches.map((b) => [
        b.code,
        wibDate(b.countedAt),
        `${b.boxCount}`,
        rupiah(b.current),
        b.deposit ?? b.holder,
        statusLabel(b.status, b.holderRole),
      ]),
      [
        'Total',
        '',
        `${d.batches.reduce((a, b) => a + b.boxCount, 0)}`,
        rupiah(d.batches.reduce((a, b) => a + b.current, 0n)),
        '',
        '',
      ],
    );
  }

  heading(doc, 'Serah terima dengan selisih');
  if (!d.discrepancies.length) {
    doc.font('body').fontSize(10).fillColor(GREEN).text('Tidak ada selisih pada bulan ini.');
  } else {
    table(
      doc,
      [
        { label: 'Kode', width: 78, mono: true },
        { label: 'Tanggal', width: 62 },
        { label: 'Dari → ke', width: 130 },
        { label: 'Diserahkan', width: 74, align: 'right' },
        { label: 'Diterima', width: 74, align: 'right' },
        { label: 'Alasan', width: 81 },
      ],
      d.discrepancies.map((x) => [
        x.code,
        wibDate(x.at),
        `${x.giver} → ${x.receiver}`,
        rupiah(x.given),
        rupiah(x.received),
        x.reason ?? '-',
      ]),
    );
  }

  footer(doc, d.generatedAt, true);
  doc.end();
  return done;
}

/** R02 Rantai serah terima per batch (PDF). */
export async function chainPdf(d: ChainData): Promise<Buffer> {
  const { doc, done } = newDoc(`Rantai serah terima ${d.code}`, d.generatedAt);
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;

  doc.font('bold').fontSize(18).fillColor(NAVY).text('Jejak Amanah', left, 48);
  doc.font('body').fontSize(10).fillColor(SLATE).text('Setiap amanah sampai tujuan.');
  doc.font('bold').fontSize(14).fillColor(INK).text('Rantai serah terima', left, 100);
  doc.font('mono').fontSize(12).fillColor(NAVY).text(`Setoran ${d.code}`);
  doc.moveDown(0.6);
  const meta: [string, string][] = [
    ['Status', statusLabel(d.status, d.holderRole)],
    ['Nominal dihitung', rupiah(d.counted)],
    ['Nominal saat ini', rupiah(d.current)],
    ['Dipegang oleh', d.holder],
  ];
  for (const [k, v] of meta) {
    const y = doc.y;
    doc.font('body').fontSize(9).fillColor(SLATE).text(k, left, y, { width: 130 });
    doc
      .font('bold')
      .fontSize(10)
      .fillColor(INK)
      .text(v, left + 130, y, { width: width - 130 });
    doc.moveDown(0.25);
  }

  heading(doc, 'Jejak dana');
  for (const e of d.events) {
    const photoH = e.photos.length ? 110 : 0;
    const need = 30 + e.lines.length * 13 + photoH;
    if (doc.y + need > doc.page.height - 56) doc.addPage();
    const y = doc.y;
    doc.circle(left + 5, y + 6, 4).fill(e.warn ? AMBER : NAVY);
    doc
      .font('bold')
      .fontSize(10.5)
      .fillColor(e.warn ? AMBER : INK)
      .text(e.title, left + 18, y, { width: width - 18 });
    doc
      .font('body')
      .fontSize(8.5)
      .fillColor(SLATE)
      .text(wib(e.at), left + 18);
    for (const l of e.lines)
      doc
        .font('body')
        .fontSize(9)
        .fillColor(INK)
        .text(l, left + 18, doc.y, { width: width - 18 });
    if (e.photos.length) {
      const py = doc.y + 6;
      e.photos.slice(0, 3).forEach((p, i) => {
        try {
          doc.image(p, left + 18 + i * 150, py, { fit: [140, 100] });
        } catch {
          /* foto rusak dilewati */
        }
      });
      doc.y = py + 104;
    }
    doc.moveDown(0.8);
  }

  footer(doc, d.generatedAt, false);
  doc.end();
  return done;
}

// ---------------------------------------------------------------------------
// Excel (FR-RPT-004): sheet ringkasan + sheet rincian, rupiah & tanggal WIB
// ---------------------------------------------------------------------------

const RP = '"Rp" #,##0;-"Rp" #,##0';

export async function monthlyXlsx(d: MonthlyData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Jejak Amanah';
  wb.created = d.generatedAt;
  const head = (ws: ExcelJS.Worksheet) => {
    const r = ws.getRow(1);
    r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  };
  // Nilai rupiah ditulis sebagai angka (aman: jauh di bawah 2^53) agar bisa dijumlah di Excel.
  const num = (v: bigint) => Number(v);

  const sum = wb.addWorksheet('Ringkasan');
  sum.columns = [
    { header: `Laporan Bulanan ${monthLabel(d.month)}`, key: 'k', width: 34 },
    { header: '', key: 'v', width: 22 },
  ];
  head(sum);
  const s = d.summary;
  const rows: [string, number | string, boolean?][] = [
    ['Perjalanan', s.tripCount],
    ['Kotak diambil', s.pickupCount],
    ['Total dihitung', num(s.counted), true],
    ['Diterima bendahara (dari tim lapangan)', num(s.received), true],
    ['Disetor ke bank', num(s.deposited), true],
    ['Disetor ke bank, sudah terverifikasi', num(s.verified), true],
    ['Selisih serah terima', num(s.discrepancy), true],
    ['Belum terverifikasi bank (saat laporan dibuat)', num(s.inTransit), true],
    ['Dibuat', wib(d.generatedAt)],
  ];
  for (const [k, v, money] of rows) {
    const r = sum.addRow({ k, v });
    if (money) r.getCell('v').numFmt = RP;
  }

  const det = wb.addWorksheet('Rincian setoran');
  det.columns = [
    { header: 'Kode', key: 'code', width: 16 },
    { header: 'Dihitung (WIB)', key: 'at', width: 22 },
    { header: 'Kotak', key: 'box', width: 8 },
    { header: 'Nominal dihitung', key: 'counted', width: 18, style: { numFmt: RP } },
    { header: 'Nominal saat ini', key: 'current', width: 18, style: { numFmt: RP } },
    { header: 'Dipegang oleh', key: 'holder', width: 22 },
    { header: 'Setoran bank', key: 'deposit', width: 30 },
    { header: 'Status', key: 'status', width: 26 },
  ];
  head(det);
  for (const b of d.batches) {
    det.addRow({
      code: b.code,
      at: wib(b.countedAt),
      box: b.boxCount,
      counted: num(b.counted),
      current: num(b.current),
      holder: b.holder,
      deposit: b.deposit ?? '',
      status: statusLabel(b.status, b.holderRole),
    });
  }
  if (d.batches.length) {
    const last = d.batches.length + 1;
    const t = det.addRow({
      code: 'Total',
      box: { formula: `SUM(C2:C${last})` },
      counted: { formula: `SUM(D2:D${last})` },
      current: { formula: `SUM(E2:E${last})` },
    });
    t.font = { bold: true };
  }

  const dis = wb.addWorksheet('Selisih');
  dis.columns = [
    { header: 'Kode', key: 'code', width: 16 },
    { header: 'Waktu (WIB)', key: 'at', width: 22 },
    { header: 'Dari', key: 'giver', width: 22 },
    { header: 'Ke', key: 'receiver', width: 22 },
    { header: 'Diserahkan', key: 'given', width: 16, style: { numFmt: RP } },
    { header: 'Diterima', key: 'received', width: 16, style: { numFmt: RP } },
    { header: 'Alasan', key: 'reason', width: 40 },
  ];
  head(dis);
  for (const x of d.discrepancies) {
    dis.addRow({
      ...x,
      at: wib(x.at),
      given: num(x.given),
      received: num(x.received),
      reason: x.reason ?? '',
    });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const roleLabel = (r: string) => ROLE[r] ?? r;
