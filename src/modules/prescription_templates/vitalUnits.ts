/**
 * Vitals are saved as text, usually with their unit ("37.2 °C", "120/80 mmHg"), and
 * older ones as a bare number. The Vitals block of a template writes a fixed unit after
 * each value, which would print "37.2 °C °F". Here a value that has its own unit
 * replaces the fixed one. It is done while filling the template, so templates saved
 * before this are right too. Same rule as vitalUnits.ts in the web admin.
 */
const VITAL_WITH_FIXED_UNIT =
  /\{\{(blood_pressure|blood_sugar|body_temperature|patient_height|patient_weight|pulse_rate|spo2|respiratory_rate)\}\}\s*<span[^>]*font-size:\s*8\.5px[^>]*>[^<]*<\/span>/g;

const BARE_READING = /^\d+(\.\d+)?(\s*\/\s*\d+(\.\d+)?)?$/;

/** A temperature with its unit. A bare number above 50 can only be °F, any other is °C. */
export function temperatureText(value: unknown): string {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(text)) return text;
  return `${text} ${Number(text) > 50 ? '°F' : '°C'}`;
}

export function fillVitalsWithOwnUnit(
  html: string,
  values: Record<string, string | undefined>,
): string {
  return html.replace(VITAL_WITH_FIXED_UNIT, (match, key: string) => {
    const value = (values[key] ?? '').trim();
    if (key === 'body_temperature' && value) return temperatureText(value);
    return !value || BARE_READING.test(value) ? match : value;
  });
}
