import { config } from '../config';

export function getLocalDateString(date = new Date(), timeZone = config.timezone): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function getPreviousLocalDateString(date = new Date(), timeZone = config.timezone): string {
  const todayStr = getLocalDateString(date, timeZone);
  const [y, m, d] = todayStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d - 1, 12, 0, 0));
  return getLocalDateString(utcDate, timeZone);
}

/**
 * Computes the UTC Date representing the next 00:00:00 in the configured timezone.
 */
export function getNextLocalMidnight(date = new Date(), timeZone = config.timezone): Date {
  const todayStr = getLocalDateString(date, timeZone);
  const [y, m, d] = todayStr.split('-').map(Number);

  // Target tomorrow 00:00:00 in local timezone; iterate around UTC midnight to handle DST cleanly
  const approx = new Date(Date.UTC(y, m - 1, d + 1, 0, 0, 0));
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = fmt.formatToParts(approx);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localHour = get('hour') % 24;
  const localMinute = get('minute');
  const localDayStr = `${get('year')}-${String(get('month')).padStart(2, '0')}-${String(
    get('day')
  ).padStart(2, '0')}`;

  const tomorrowRef = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0));
  const tomorrowStr = getLocalDateString(tomorrowRef, timeZone);

  let diffMinutes = localHour * 60 + localMinute;
  if (localDayStr < tomorrowStr) {
    diffMinutes -= 24 * 60;
  } else if (localDayStr > tomorrowStr) {
    diffMinutes += 24 * 60;
  }

  return new Date(approx.getTime() - diffMinutes * 60 * 1000);
}
