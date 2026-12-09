import { z } from 'zod';
import { BookingError } from './contracts.ts';

export const invoiceSections = {
  header: 'Header', issuer: 'Issuer', recipient: 'Recipient', items: 'Line items', taxes: 'Taxes',
  totals: 'Totals', payment: 'Payment and terms', footer: 'Footer',
} as const;
type InvoiceSection = keyof typeof invoiceSections;
export const requiredInvoiceSections = ['issuer', 'recipient', 'totals'] as const;
export const invoiceCurrencies = [
  'AED', 'AUD', 'CAD', 'CHF', 'CNY', 'DKK', 'EUR', 'GBP', 'HKD', 'IDR', 'INR', 'JPY', 'KRW', 'MYR',
  'NOK', 'NZD', 'PHP', 'SAR', 'SEK', 'SGD', 'THB', 'TWD', 'USD', 'VND',
] as const;
export const maxLogoBytes = 256 * 1024;
export const maxInvoiceSettingsBody = Math.ceil(maxLogoBytes / 3) * 4 + 32_768;
const section = z.enum(Object.keys(invoiceSections) as InvoiceSection[]);
const moneyRate = z.string().regex(/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,12})?$/).refine(value => Number(value) > 0);
const templateInput = z.object({
  logo: z.string().max(Math.ceil(maxLogoBytes / 3) * 4 + 30)
    .regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/).nullable(),
  headerText: z.string().trim().max(240),
  footerText: z.string().trim().max(400),
  issuerName: z.string().trim().max(140),
  issuerDetails: z.string().trim().max(700),
  paymentInstructions: z.string().trim().max(1200).optional(),
  additionalTerms: z.string().trim().max(1200).optional(),
  taxName: z.string().trim().max(60).optional(),
  layout: z.array(section).max(Object.keys(invoiceSections).length)
    .refine(values => new Set(values).size === values.length && requiredInvoiceSections.every(key => values.includes(key))),
}).strict();
export const invoiceSettingsInput = templateInput.extend({
  currency: z.enum(invoiceCurrencies).nullable(),
  exchangeRate: moneyRate.nullable(),
  sourceCurrency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  taxRateBps: z.number().int().min(0).max(10_000),
}).strict();

export type InvoiceTemplate = z.infer<typeof templateInput>;
export type InvoiceSettings = z.infer<typeof invoiceSettingsInput>;
export type InvoiceLine = { label: string; quantity: number; amount: number };
export type InvoiceAmounts = {
  currency: string; total: number; deposit: number; items: InvoiceLine[]; taxRateBps: number;
  source?: { currency: string; rate: string };
};

export const defaultInvoiceSettings: InvoiceSettings = {
  currency: null, exchangeRate: null, sourceCurrency: null, taxRateBps: 0,
  logo: null, headerText: '', footerText: '', issuerName: '', issuerDetails: '',
  layout: ['header', 'issuer', 'recipient', 'items', 'totals', 'payment', 'footer'],
};

export function invoiceTemplate(settings: InvoiceSettings): InvoiceTemplate {
  const { logo, headerText, footerText, issuerName, issuerDetails, paymentInstructions, additionalTerms, taxName, layout } = settings;
  return { logo, headerText, footerText, issuerName, issuerDetails, paymentInstructions, additionalTerms, taxName, layout };
}

export function minorDigits(currency: string): number {
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!;
}

function rounded(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

export function includedTax(amount: number, bps: number): number {
  return Number(rounded(BigInt(amount) * BigInt(bps), BigInt(10_000 + bps)));
}

export function invoiceAmounts(currency: string, total: number, deposit: number, items: InvoiceLine[],
  settings: InvoiceSettings): InvoiceAmounts {
  const target = settings.currency ?? currency;
  if (target === currency) return { currency, total, deposit, items, taxRateBps: settings.taxRateBps };
  const rate = settings.exchangeRate;
  if (!rate || settings.sourceCurrency !== currency) {
    throw new BookingError(503, 'Invoice exchange rate is unavailable for the current tour currency');
  }
  const [whole, fraction = ''] = rate.split('.');
  const numerator = BigInt(whole + fraction) * 10n ** BigInt(minorDigits(target));
  const denominator = 10n ** BigInt(fraction.length + minorDigits(currency));
  const convert = (amount: number) => {
    const result = rounded(BigInt(amount) * numerator, denominator);
    if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new BookingError(503, 'Converted invoice amount is too large');
    return Number(result);
  };
  const convertedDeposit = convert(deposit);
  if (!convertedDeposit) throw new BookingError(503, 'The converted deposit rounds to zero');
  let sourceSubtotal = 0;
  let convertedSubtotal = 0;
  const convertedItems = items.map(item => {
    sourceSubtotal += item.amount;
    const cumulative = convert(sourceSubtotal);
    const amount = cumulative - convertedSubtotal;
    convertedSubtotal = cumulative;
    return { ...item, amount };
  });
  return { currency: target, total: convert(total), deposit: convertedDeposit, items: convertedItems,
    taxRateBps: settings.taxRateBps, source: { currency, rate } };
}
