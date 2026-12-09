import { BookingError } from './contracts.ts';

export function minuteLimiter() {
  const buckets = new Map<string, { count: number; through: number }>();
  let sweptAt = 0;
  return (key: string, maximum: number) => {
    const now = Date.now();
    if (sweptAt + 60_000 <= now) {
      for (const [id, bucket] of buckets) if (bucket.through <= now) buckets.delete(id);
      sweptAt = now;
    }
    const current = buckets.get(key);
    if ((!current && buckets.size >= 10_000) || (current && current.through > now && current.count >= maximum)) {
      throw new BookingError(429, 'Please wait before trying again');
    }
    if (!current || current.through <= now) buckets.set(key, { count: 1, through: now + 60_000 });
    else current.count++;
  };
}
