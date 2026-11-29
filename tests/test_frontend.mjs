import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const frontend = require('../static/app.js');

test('isValidLocation validates city entries safely', () => {
  assert.equal(frontend.isValidLocation({ name: 'Delhi', lat: 28.65, lon: 77.23 }), true);
  assert.equal(frontend.isValidLocation({ name: '   ', lat: 28.65, lon: 77.23 }), false);
  assert.equal(frontend.isValidLocation({ name: 'Bad', lat: 'nan', lon: 77.23 }), false);
  assert.equal(frontend.isValidLocation(null), false);
});

test('sameCoord matches within tolerance and rejects invalid inputs', () => {
  assert.equal(
    frontend.sameCoord({ lat: 28.651, lon: 77.231 }, { lat: 28.654, lon: 77.235 }),
    true,
  );
  assert.equal(
    frontend.sameCoord({ lat: 28.65, lon: 77.23 }, { lat: 19.07, lon: 72.87 }),
    false,
  );
  assert.equal(frontend.sameCoord({ lat: 'x', lon: 77 }, { lat: 28, lon: 77 }), false);
});

test('getSubIndexCategoryClass maps all CPCB AQI tiers', () => {
  assert.equal(frontend.getSubIndexCategoryClass(null), '');
  assert.equal(frontend.getSubIndexCategoryClass(50), 'si-good');
  assert.equal(frontend.getSubIndexCategoryClass(100), 'si-satisfactory');
  assert.equal(frontend.getSubIndexCategoryClass(200), 'si-moderate');
  assert.equal(frontend.getSubIndexCategoryClass(300), 'si-poor');
  assert.equal(frontend.getSubIndexCategoryClass(400), 'si-very-poor');
  assert.equal(frontend.getSubIndexCategoryClass(450), 'si-severe');
});

test('formatPollutantValue formats CO to 2 decimals and others to 1', () => {
  assert.equal(frontend.formatPollutantValue('co', 0.412), '0.41');
  assert.equal(frontend.formatPollutantValue('pm2_5', 55.26), '55.3');
  assert.equal(frontend.formatPollutantValue('pm10', null), '—');
});

test('getAlertState enforces amber sensitive advisories and red > 200 alerts', () => {
  assert.equal(frontend.getAlertState(null, 'asthmatic').visible, false);
  assert.equal(frontend.getAlertState(150, 'overall').visible, false);

  const modKids = frontend.getAlertState(150, 'kids_0_4');
  assert.equal(modKids.visible, true);
  assert.equal(modKids.isAmber, true);

  const poorOverall = frontend.getAlertState(250, 'overall');
  assert.equal(poorOverall.visible, true);
  assert.equal(poorOverall.isAmber, false);
  assert.match(poorOverall.title, /Poor/);

  const severe = frontend.getAlertState(420, 'overall');
  assert.match(severe.title, /Severe/);
});

test('computeDefaultCompareList prepends current city and deduplicates presets', () => {
  const withPune = frontend.computeDefaultCompareList({ city: 'Pune', lat: 18.52, lon: 73.85 });
  assert.equal(withPune.length, 3);
  assert.equal(withPune[0].name, 'Pune');

  const withDelhi = frontend.computeDefaultCompareList({ city: 'Delhi, India', lat: 28.652, lon: 77.2315 });
  assert.equal(withDelhi.length, 3);
  assert.equal(withDelhi[0].name, 'Delhi, India');
  assert.notEqual(withDelhi[1].name, 'Delhi, India');
});

test('computeChartModel computes bounds, area path, and hides insufficient series', () => {
  assert.equal(frontend.computeChartModel({ time: ['10:00'], pm2_5: [40] }), null);

  const flat = frontend.computeChartModel({
    time: ['2024-01-15T10:00', '2024-01-15T11:00'],
    pm2_5: [50, 50],
  });
  assert.equal(flat.minV, 50);
  assert.equal(flat.maxV, 60);
  assert.equal(flat.midV, 55);
  assert.ok(flat.areaPath.startsWith('M68.0,140'));
  assert.ok(flat.ptStr.includes(','));
});
