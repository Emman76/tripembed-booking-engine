import { sampleCatalogue } from '../src/mock.ts';
import { sheetHeaders, type SheetRanges } from '../src/google-sheets.ts';

type Rows = Record<string, string | number | boolean | undefined>[];

export function sampleSheetRanges(): SheetRanges {
  const sample = sampleCatalogue();
  const time = (minute: number) => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
  const rows: Record<keyof typeof sheetHeaders, Rows> = {
    Agency: [{ legal_name: 'Sample Travel Agency', timezone: sample.timezone, currency: sample.currency,
      default_policy_id: sample.default_policy_id }],
    Tours: sample.tours.map(({ nameTranslations, descriptionTranslations, ...tour }) => ({
      ...tour, departures: tour.departures.join(','), skills: tour.skills.join(','),
      name_id: nameTranslations?.id ?? tour.name_id, description_id: descriptionTranslations?.id ?? tour.description_id,
    })),
    Itineraries: sample.itinerary,
    DutyWindows: sample.duty,
    Drivers: [],
    Guides: [],
    Vehicles: sample.vehicles.map(vehicle => ({ ...vehicle, vehicle_id: vehicle.id })),
    Pricing: sample.prices,
    Policies: sample.policies.map(({ termsTranslations, ...policy }) =>
      ({ ...policy, terms_id: termsTranslations?.id ?? policy.terms_id })),
    Extras: [],
    KnowledgeBase: [{ category: 'booking', question: 'Are these tours private?', answer: 'Yes.', active: true }],
    Settings: [],
  };
  for (const resource of sample.resources) {
    const tab = resource.role === 'driver' ? 'Drivers' : 'Guides';
    rows[tab].push({
      [resource.role + '_id']: resource.id, calendar_id: resource.calendar_id, active: resource.active,
      region: resource.region, priority: resource.priority, vehicle_id: resource.vehicle_id,
      email: resource.email,
      languages: resource.languages.join(','), skills: resource.skills.join(','),
      roster: resource.roster.map(item => item.weekday + ':' + time(item.start_minute) + '-' + time(item.end_minute)).join(','),
    });
  }
  return (Object.keys(sheetHeaders) as (keyof typeof sheetHeaders)[]).map(tab => ({
    range: tab + '!A1', values: [sheetHeaders[tab], ...rows[tab].map(row => sheetHeaders[tab].map(column => row[column] ?? ''))],
  }));
}

if (import.meta.main) process.stdout.write(JSON.stringify(sampleSheetRanges(), null, 2) + '\n');
