import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ToneLayerSettings } from '../../types/editor';
import { ToneSettingsPanel } from '../tone/ToneSettingsPanel';

vi.mock('../tone/ToneSwatch', () => ({ ToneSwatch: () => null }));

it.each([
  [60, 5, 85],
  [120.4, 5, 121],
  [2, 2, 85],
])('shows a frequency of %d within %d to %d', (toneFrequency, min, max) => {
  const html = renderToStaticMarkup(<ToneSettingsPanel value={{ toneFrequency }} onChange={() => {}} />);
  const slider = html.match(/<[^>]*aria-label="Frequency"[^>]*>/)?.[0];
  expect(slider).toContain(`aria-valuemin="${min}"`);
  expect(slider).toContain(`aria-valuemax="${max}"`);
  expect(slider).toContain(`aria-valuenow="${toneFrequency}"`);
});

it('offers the density sources of Clip Studio and hides what does not apply', () => {
  const render = (value: ToneLayerSettings) =>
    renderToStaticMarkup(<ToneSettingsPanel value={value} onChange={() => {}} />);
  const chosen = (html: string) =>
    html.match(/tone-density-source.*?<\/select>/)?.[0].match(/<option (?=[^>]*selected)[^>]*value="(\w+)"/)?.[1];
  const color = render({ toneWhite: true, tonePosterize: [[77, 50], [54, 30]] });
  const brightness = render({ toneWhite: false });
  const flat = render({ toneDensityType: 'specified', toneWhite: true });
  expect([color, brightness, flat].map(chosen)).toEqual(['color', 'brightness', 'specified']);
  expect([color, brightness, flat].map((html) => html.includes('Posterization'))).toEqual([true, true, false]);
  expect([color, brightness].map((html) => html.includes('tone-posterize'))).toEqual([true, false]);
  expect(color.match(/aria-label="Edge \d"[^>]*aria-valuenow="(\d+)"/g)).toHaveLength(2);
});
