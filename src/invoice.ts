import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage } from 'pdf-lib';
import { BookingError, type Customer } from './contracts.ts';
import { defaultInvoiceSettings, includedTax, maxLogoBytes, minorDigits,
  type InvoiceAmounts, type InvoiceTemplate } from './invoice-settings.ts';

export type InvoiceDetails = {
  id: number; booking_id: string; amount: number; total: number; currency: string; deadline: string;
  tour: string; terms: string; departure: string; timezone: string;
  customer?: Omit<Customer, 'mobile'> & { mobile?: string };
  payable: boolean; invoiceAmounts?: InvoiceAmounts; template?: InvoiceTemplate;
};
export type InvoiceIssuer = { name: string; billing: string; instructions: string };

const depositPrefix = 'DEP-';

export function invoiceNumber(id: number): string {
  return depositPrefix + String(id).padStart(6, '0');
}

export function parseInvoiceNumber(value: string): number | undefined {
  const normalized = value.trim().toUpperCase();
  const digits = normalized.startsWith(depositPrefix) ? normalized.slice(depositPrefix.length) : normalized;
  if (!/^\d{1,16}$/.test(digits)) return undefined;
  const id = Number(digits);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

async function embedLogo(document: PDFDocument, logo: string): Promise<PDFImage> {
  const separator = logo.indexOf(',');
  const format = logo.slice(0, separator);
  const encoded = logo.slice(separator + 1);
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > maxLogoBytes || bytes.toString('base64') !== encoded) throw new Error('Invalid logo encoding');
  if (format === 'data:image/png;base64') {
    if (bytes.length < 24 || bytes.toString('ascii', 12, 16) !== 'IHDR'
      || !validSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) throw new Error('Invalid PNG dimensions');
    return document.embedPng(bytes);
  }
  if (format !== 'data:image/jpeg;base64') throw new Error('Invalid logo type');
  const image = await document.embedJpg(bytes);
  if (!validSize(image.width, image.height)) throw new Error('Invalid JPEG dimensions');
  return image;
}

function validSize(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= 2400 && height <= 2400 && width * height <= 3_000_000;
}

export async function validateInvoiceLogo(logo: string | null): Promise<void> {
  if (!logo) return;
  try {
    await embedLogo(await PDFDocument.create(), logo);
  } catch {
    throw new BookingError(400, 'Choose a readable PNG or JPEG logo up to 256 KB and 2400 pixels per side');
  }
}

export async function renderInvoice(invoice: InvoiceDetails, issuer: InvoiceIssuer): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  const template = invoice.template ?? defaultInvoiceSettings;
  const number = invoiceNumber(invoice.id);
  const ink = rgb(0.10, 0.19, 0.18);
  const secondary = rgb(0.28, 0.37, 0.34);
  const border = rgb(0.79, 0.84, 0.81);
  const width = 595;
  const height = 842;
  const margin = 48;
  const contentWidth = width - 2 * margin;
  const glyphs = new Set(font.getCharacterSet());
  const logo = template.logo ? await embedLogo(document, template.logo) : undefined;
  document.setTitle('Deposit invoice ' + number);
  let page = document.addPage([width, height]);
  let y = height - margin;

  function safe(value: string): string {
    return [...value.normalize('NFC').replace(/[‐‑–—]/g, '-')]
      .map(character => glyphs.has(character.codePointAt(0)!) ? character : '?').join('');
  }

  function draw(text: string, x: number, at: number, face = font, size = 11, color = ink) {
    page.drawText(safe(text), { x, y: at, font: face, size, color });
  }

  function ensure(space: number) {
    if (y - space >= margin + 22) return;
    page = document.addPage([width, height]);
    y = height - margin;
    draw(number, margin, y, bold, 11, secondary);
    y -= 30;
  }

  function lines(value: string, maxWidth: number, face: PDFFont, size: number): string[] {
    return value.split(/\r?\n/).flatMap(paragraph => {
      let remaining = safe(paragraph);
      const result: string[] = [];
      do {
        let count = remaining.length;
        while (count > 1 && face.widthOfTextAtSize(remaining.slice(0, count), size) > maxWidth) count--;
        const breakAt = count < remaining.length ? remaining.lastIndexOf(' ', count) : -1;
        if (breakAt > 0) count = breakAt;
        result.push(remaining.slice(0, count));
        remaining = remaining.slice(count).trimStart();
      } while (remaining);
      return result;
    });
  }

  function paragraph(value: string, face = font, size = 11) {
    for (const text of lines(value, contentWidth, face, size)) {
      ensure(size + 5);
      draw(text, margin, y - size, face, size);
      y -= size + 5;
    }
  }

  function divider() {
    page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: 0.7, color: border });
  }

  function section(label: string) {
    ensure(51);
    y -= 11;
    draw(label.toUpperCase(), margin, y - 10, bold, 10, secondary);
    y -= 19;
  }

  function row(label: string, value: string, strong = false) {
    const face = strong ? bold : font;
    const size = strong ? 13 : 11;
    const labelLines = lines(label, contentWidth - 170, face, size);
    const rowHeight = labelLines.length * (size + 5);
    ensure(rowHeight + 4);
    labelLines.forEach((line, index) => draw(line, margin, y - size - index * (size + 5), face, size));
    draw(value, width - margin - face.widthOfTextAtSize(safe(value), size), y - size, face, size);
    y -= rowHeight;
  }

  const format = new Intl.NumberFormat('en-GB', { style: 'currency', currency: invoice.currency, currencyDisplay: 'code' });
  const factor = 10 ** minorDigits(invoice.currency);
  const money = (value: number) => format.format(value / factor);
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: invoice.timezone });
  const time = (value: string) => date.format(new Date(value)) + ' · ' + invoice.timezone;
  const amounts = invoice.invoiceAmounts;
  const items = amounts?.items ?? [{ label: invoice.tour, quantity: 1, amount: invoice.total }];

  draw('Deposit invoice', margin, y - 27, bold, 27);
  draw(number, margin, y - 51, bold, 13, secondary);
  if (logo) {
    const size = logo.scaleToFit(144, 58);
    page.drawImage(logo, { ...size, x: width - margin - size.width, y: y - 58 });
  }
  y -= 77;
  divider();
  y -= 8;
  paragraph('Booking ' + invoice.booking_id);
  paragraph(invoice.tour, bold);
  paragraph('Departure ' + time(invoice.departure));

  for (const block of template.layout) {
    switch (block) {
      case 'header':
        if (template.headerText) { y -= 10; paragraph(template.headerText, bold); }
        break;
      case 'issuer':
        section('Issued by');
        paragraph(template.issuerName || issuer.name, bold);
        if (template.issuerDetails || issuer.billing) paragraph(template.issuerDetails || issuer.billing);
        break;
      case 'recipient':
        if (invoice.customer) {
          section('Billed to');
          paragraph(invoice.customer.name, bold);
          paragraph(invoice.customer.email);
        }
        break;
      case 'items':
        section('Line items');
        row('Description and quantity', 'Amount', true);
        divider();
        y -= 4;
        for (const item of items) row(item.label + ' (qty ' + item.quantity + ')', money(item.amount));
        break;
      case 'taxes': {
        section('Taxes');
        const bps = amounts?.taxRateBps ?? 0;
        const tax = includedTax(invoice.total, bps);
        const name = template.taxName || 'Tax';
        row('Tour subtotal before tax', money(invoice.total - tax));
        row(name + ' included in the total (' + bps / 100 + '%)', money(tax));
        row(name + ' included in the deposit', money(includedTax(invoice.amount, bps)));
        break;
      }
      case 'totals':
        section('Totals');
        row('Tour total', money(invoice.total));
        row('Remaining balance', money(invoice.total - invoice.amount));
        row('Deposit', money(invoice.amount), true);
        paragraph('Deposit deadline ' + time(invoice.deadline));
        if (amounts?.source) paragraph('Exchange rate: 1 ' + amounts.source.currency + ' = ' + amounts.source.rate + ' ' + invoice.currency);
        break;
      case 'payment': {
        const instructions = template.paymentInstructions || issuer.instructions;
        if (invoice.payable && instructions) { section('Payment'); paragraph(instructions); }
        if (invoice.terms || template.additionalTerms) {
          section('Terms');
          if (invoice.terms) paragraph(invoice.terms);
          if (template.additionalTerms) paragraph(template.additionalTerms);
        }
        break;
      }
      case 'footer':
        if (template.footerText) {
          ensure(35);
          y -= 13;
          divider();
          y -= 8;
          paragraph(template.footerText);
        }
        break;
    }
  }
  const pages = document.getPages();
  pages.forEach((item, index) => {
    const label = String(index + 1) + ' / ' + pages.length;
    item.drawText(label, { x: width - margin - font.widthOfTextAtSize(label, 9), y: margin - 3, font, size: 9, color: secondary });
  });
  return document.save();
}
