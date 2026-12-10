import type { SiteLanguage } from '../src/appearance.ts';
import { asianMessages } from './messages-asia.ts';
import { moreMessages } from './messages-more.ts';

const en = {
  language: 'Website language', book: 'Book a private tour', concierge: 'Travel concierge', loading: 'Loading tours…',
  chatPrompt: 'What kind of tour are you looking for?', chatPrivacy: 'Keep personal and payment details for checkout.',
  send: 'Send', availability: 'Check availability', openBooking: 'Open booking', askConcierge: 'Ask the concierge',
  region: 'Region', allRegions: 'All regions',
  tour: 'Tour', travellers: 'Travellers', guideLanguage: 'Guide language', noLanguages: 'No guide languages available',
  departureMonth: 'Departure month', dates: 'Available dates', noDates: 'No departures match. Try another month or tour.',
  available: 'available', unavailable: 'unavailable', departuresOn: 'Departures on',
  quote: 'Review your quote', total: 'Total', deposit: 'Deposit', returnAt: 'Return',
  name: 'Full name', email: 'Email', mobile: 'Mobile number', mobileHint: 'Include your country code, such as +62.',
  pickup: 'Pickup location (optional)', consent: 'I accept this quote and its terms.', reserve: 'Reserve this tour',
  booking: 'Your booking', reference: 'Reference', deadline: 'Deposit deadline', invoice: 'Download invoice',
  pay: 'Pay deposit', another: 'Start another booking', error: 'Something went wrong. Please try again.',
  itinerary: 'Itinerary', pastDate: 'That date has passed. Choose a future date.',
  partyNeeded: 'How many people are travelling?', availabilityUnknown: 'Availability could not be verified. Try again shortly.',
  invoiceError: 'Invoice is unavailable.', chatOffline: 'Choose a tour below to check availability.',
  HOLD_PENDING_SYNC: 'Checking the reservation with the agency calendar.',
  AWAITING_DEPOSIT: 'The tour is held while you pay the deposit.', CONFIRMED: 'Your tour is confirmed.',
  EXCEPTION: 'The agency is reviewing your booking.', EXPIRED: 'Your reservation hold expired.',
  CANCELLED: 'Your booking was cancelled.', IN_PROGRESS: 'Your tour is in progress.', COMPLETED: 'Your tour is complete.',
};

export type Messages = typeof en;

const id: Messages = {
  language: 'Bahasa situs', book: 'Pesan tur privat', concierge: 'Asisten perjalanan', loading: 'Memuat tur…',
  chatPrompt: 'Tur seperti apa yang Anda cari?', chatPrivacy: 'Masukkan data pribadi dan pembayaran hanya saat pemesanan.',
  send: 'Kirim', availability: 'Cek ketersediaan', openBooking: 'Buka pemesanan', askConcierge: 'Tanya asisten perjalanan',
  region: 'Wilayah', allRegions: 'Semua wilayah',
  tour: 'Tur', travellers: 'Jumlah peserta', guideLanguage: 'Bahasa pemandu', noLanguages: 'Tidak ada bahasa pemandu yang tersedia',
  departureMonth: 'Bulan keberangkatan', dates: 'Tanggal yang tersedia', noDates: 'Tidak ada keberangkatan yang cocok. Coba bulan atau tur lain.',
  available: 'tersedia', unavailable: 'tidak tersedia', departuresOn: 'Keberangkatan pada',
  quote: 'Tinjau penawaran Anda', total: 'Total', deposit: 'Uang muka', returnAt: 'Kembali',
  name: 'Nama lengkap', email: 'Email', mobile: 'Nomor ponsel', mobileHint: 'Sertakan kode negara, misalnya +62.',
  pickup: 'Lokasi penjemputan (opsional)', consent: 'Saya menyetujui penawaran dan ketentuannya.', reserve: 'Pesan tur ini',
  booking: 'Pemesanan Anda', reference: 'Referensi', deadline: 'Batas pembayaran uang muka', invoice: 'Unduh faktur',
  pay: 'Bayar uang muka', another: 'Buat pemesanan baru', error: 'Terjadi kesalahan. Silakan coba lagi.',
  itinerary: 'Rencana perjalanan', pastDate: 'Tanggal itu sudah lewat. Pilih tanggal mendatang.',
  partyNeeded: 'Berapa jumlah peserta?', availabilityUnknown: 'Ketersediaan belum dapat dipastikan. Coba lagi sebentar.',
  invoiceError: 'Faktur tidak tersedia.', chatOffline: 'Pilih tur di bawah untuk mengecek ketersediaan.',
  HOLD_PENDING_SYNC: 'Sedang memeriksa pemesanan di kalender agen.',
  AWAITING_DEPOSIT: 'Tur dicadangkan sementara Anda membayar uang muka.', CONFIRMED: 'Tur Anda telah dikonfirmasi.',
  EXCEPTION: 'Agen sedang meninjau pemesanan Anda.', EXPIRED: 'Masa berlaku reservasi sementara telah berakhir.',
  CANCELLED: 'Pemesanan Anda telah dibatalkan.', IN_PROGRESS: 'Tur Anda sedang berlangsung.', COMPLETED: 'Tur Anda telah selesai.',
};

export const messages = { en, id, ...asianMessages, ...moreMessages } satisfies Record<SiteLanguage, Messages>;
export const localeTags: Record<SiteLanguage, string> = {
  en: 'en-GB', id: 'id-ID', 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW',
  ko: 'ko-KR', ja: 'ja-JP', th: 'th-TH', vi: 'vi-VN', fr: 'fr-FR', de: 'de-DE', es: 'es-ES', ar: 'ar',
};

const indonesianErrors: Record<string, string> = {
  'Quote expired': 'Penawaran telah kedaluwarsa. Silakan minta penawaran baru.',
  'Departure is unavailable': 'Keberangkatan tidak tersedia.',
  'Calendar availability could not be verified': 'Ketersediaan belum dapat dipastikan. Silakan coba lagi.',
  'Enter a mobile number with its country code, for example +62 812 3456 7890': 'Masukkan nomor ponsel dengan kode negara, misalnya +62 812 3456 7890.',
  'Session expired': 'Sesi telah berakhir. Muat ulang halaman untuk melanjutkan.',
  'Please wait before trying again': 'Mohon tunggu sebelum mencoba lagi.',
};

export function errorMessage(language: SiteLanguage, message: string): string {
  if (language === 'en') return message;
  if (message === en.invoiceError) return messages[language].invoiceError;
  return (language === 'id' && indonesianErrors[message]) || messages[language].error;
}
