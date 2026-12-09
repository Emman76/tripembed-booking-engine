import { BookingError } from './contracts.ts';

export function normalizeMobile(value: string): string {
  const normalized = value.trim().replace(/[\s().-]/g, '');
  if (!/^\+[1-9][0-9]{6,14}$/.test(normalized)) {
    throw new BookingError(400, 'Enter a mobile number with its country code, for example +62 812 3456 7890');
  }
  return normalized;
}
