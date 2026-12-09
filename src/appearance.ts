export const siteLanguages = {
  en: 'English', id: 'Bahasa Indonesia', 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文',
  ko: '한국어', ja: '日本語', th: 'ไทย', vi: 'Tiếng Việt',
  fr: 'Français', de: 'Deutsch', es: 'Español', ar: 'العربية',
} as const;
export type SiteLanguage = keyof typeof siteLanguages;
export type LocalizedText = Partial<Record<SiteLanguage, string>>;

export function isSiteLanguage(value: unknown): value is SiteLanguage {
  return typeof value === 'string' && Object.hasOwn(siteLanguages, value);
}

export const siteFonts = {
  system: { name: 'System sans serif', stack: 'system-ui, sans-serif' },
  arial: { name: 'Arial', stack: 'Arial, Helvetica, sans-serif' },
  georgia: { name: 'Georgia', stack: 'Georgia, serif' },
  trebuchet: { name: 'Trebuchet MS', stack: '"Trebuchet MS", Arial, sans-serif' },
  verdana: { name: 'Verdana', stack: 'Verdana, sans-serif' },
} as const;

export type SiteAppearance = {
  defaultLanguage: SiteLanguage;
  colours: { background: string; surface: string; text: string; accent: string };
  bodyFont: keyof typeof siteFonts;
  headingFont: keyof typeof siteFonts;
  headings: LocalizedText;
};

export const defaultAppearance: SiteAppearance = {
  defaultLanguage: 'en',
  colours: { background: '#edf3ed', surface: '#ffffff', text: '#172d29', accent: '#1d5143' },
  bodyFont: 'system',
  headingFont: 'georgia',
  headings: { en: '', id: '' },
};

function luminance(hex: string): number {
  const channels = [1, 3, 5].map(offset => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

export function contrast(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function buttonText(colour: string): string {
  return contrast(colour, '#ffffff') >= 4.5 ? '#ffffff' : '#000000';
}
