import {describe, expect, it} from 'vitest';

import {PrescriptionTemplatesService} from '@/modules/prescription_templates/prescription_templates.service.js';
import {temperatureText} from '@/modules/prescription_templates/vitalUnits.js';

/** A Vitals cell as compileTemplateLayout.ts of the web admin writes it. */
const cell = (key: string, unit: string) =>
  `<div class="rx-vitals-container">{{${key}}} <span style="font-size: 8.5px; font-weight: 500; color: #64748b;">${unit}</span></div>`;
const fill = (key: string, unit: string, patient: Record<string, unknown>) =>
  PrescriptionTemplatesService.resolveTemplate(cell(key, unit), {patient})
    .replace(/<[^>]+>/g, '')
    .trim();

describe('A prescription prints one unit per vital', () => {
  it.each([
    ['body_temperature', '°F', {body_temperature: '37.2 °C'}, '37.2 °C'],
    ['body_temperature', '°F', {body_temperature: '98.4'}, '98.4 °F'],
    ['body_temperature', '°F', {body_temperature: '37'}, '37 °C'],
    ['blood_pressure', 'mmHg', {blood_pressure: '120/80 mmHg'}, '120/80 mmHg'],
    ['blood_pressure', 'mmHg', {blood_pressure: '120/80'}, '120/80 mmHg'],
    ['blood_sugar', 'mg/dL', {blood_sugar: '110 mg/dL'}, '110 mg/dL'],
    ['patient_height', 'cm', {height_cm: 170}, '170 cm'],
  ])('%s with fixed unit %s and %o → %s', (key, unit, patient, expected) => {
    expect(fill(key, unit, patient)).toBe(expected);
  });

  it('leaves a temperature it cannot read as written', () => {
    expect(temperatureText('normal')).toBe('normal');
    expect(temperatureText(null)).toBe('');
  });
});
