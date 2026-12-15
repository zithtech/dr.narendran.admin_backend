import {beforeEach, describe, expect, it, vi} from 'vitest';

const {setContent, pdf, close} = vi.hoisted(() => ({
  setContent: vi.fn(),
  pdf: vi.fn(),
  close: vi.fn(),
}));

vi.mock('puppeteer', () => ({
  default: {
    launch: vi.fn(() =>
      Promise.resolve({
        newPage: () =>
          Promise.resolve({
            setJavaScriptEnabled: vi.fn(),
            setRequestInterception: vi.fn(),
            on: vi.fn(),
            setContent,
            pdf,
          }),
        close,
      }),
    ),
  },
}));

import {htmlToPdfBuffer} from '@/modules/patients/pdf/pdf.helpers.js';
import {PrescriptionTemplatesService} from '@/modules/prescription_templates/prescription_templates.service.js';

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

beforeEach(() => {
  vi.restoreAllMocks();
  setContent.mockReset();
  pdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe('PDF rendering embeds images before the network-blocked page loads', () => {
  it('passes the page HTML whose own-storage images are already data URLs', async () => {
    vi.spyOn(
      PrescriptionTemplatesService,
      'resolveImageBuffer',
    ).mockImplementation((src: string) =>
      Promise.resolve(
        src === 'uploads/logos/hospital.png'
          ? {buffer: Buffer.from(PNG_1PX, 'base64'), mimeType: 'image/png'}
          : null,
      ),
    );

    await htmlToPdfBuffer(
      '<html><body><img class="sig" src="uploads/logos/hospital.png"></body></html>',
    );

    const rendered = String(setContent.mock.calls[0]![0]);
    expect(rendered).toContain(`src="data:image/png;base64,${PNG_1PX}"`);
    expect(rendered).not.toContain('uploads/logos/hospital.png');
  });

  it('leaves an image it is not allowed to fetch unresolved (the page then blocks it)', async () => {
    vi.spyOn(
      PrescriptionTemplatesService,
      'resolveImageBuffer',
    ).mockResolvedValue(null);

    await htmlToPdfBuffer(
      '<img class="sig" src="http://169.254.169.254/latest/meta-data">',
    );

    const rendered = String(setContent.mock.calls[0]![0]);
    expect(rendered).not.toContain('data:image');
  });
});
