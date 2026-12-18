const { deviceSearchQuery, isMobile } = require('../src/utils/deviceSearch');
const { dateRangeFilter, dateSort } = require('../src/utils/listFilters');

/** Evaluates a deviceSearchQuery filter against a plain auction-like object. */
const get = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const matches = (filter, doc) => {
  if (filter.$and) return filter.$and.every((f) => matches(f, doc));
  if (filter.$or) return filter.$or.some((f) => matches(f, doc));
  const [[path, cond]] = Object.entries(filter);
  const value = get(doc, path);
  if (cond instanceof RegExp) return value != null && cond.test(String(value));
  return value === cond;
};

const iphone15Plus = {
  device: { brand: 'Apple', model: 'iPhone 15 Plus', storageGb: 128, imei: '359793750614361' },
};
const iphone115 = { device: { brand: 'Apple', model: 'iPhone 115', storageGb: 64, imei: '111111111111111' } };
const vivo = {
  device: { brand: 'Vivo', model: 'V40', storageGb: 128, imei: '864604079000950' },
  diagnosisReport: { imei: '864604079000968' },
};

describe('deviceSearchQuery', () => {
  it('returns null for blank input', () => {
    expect(deviceSearchQuery('')).toBeNull();
    expect(deviceSearchQuery('   ')).toBeNull();
    expect(deviceSearchQuery(null)).toBeNull();
  });

  it('matches a full IMEI exactly', () => {
    const f = deviceSearchQuery('359793750614361');
    expect(matches(f, iphone15Plus)).toBe(true);
    expect(matches(f, vivo)).toBe(false);
    expect(f.$or[0]['device.imei']).toBe('359793750614361');
  });

  it('matches IMEI digits from the first digit, with spaces or dashes allowed', () => {
    expect(matches(deviceSearchQuery('3'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('3597937'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('3597 937'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('614361'), iphone15Plus)).toBe(false); // not from the start
    expect(matches(deviceSearchQuery('3597937'), vivo)).toBe(false);
  });

  it('lets a bare number match a model number, but never storage', () => {
    expect(matches(deviceSearchQuery('15'), iphone15Plus)).toBe(true); // model word
    expect(matches(deviceSearchQuery('15'), iphone115)).toBe(false);
    expect(matches(deviceSearchQuery('128'), vivo)).toBe(false); // 128 GB is not searched
  });

  it('matches the diagnosis-report IMEI too', () => {
    expect(matches(deviceSearchQuery('864604079000968'), vivo)).toBe(true);
  });

  it('requires every word to match brand or model, in any order', () => {
    expect(matches(deviceSearchQuery('iphone 15 plus'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('apple 15 plus'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('PLUS iPhone'), iphone15Plus)).toBe(true);
    expect(matches(deviceSearchQuery('iphone 15 pro'), iphone15Plus)).toBe(false);
    expect(matches(deviceSearchQuery('vivo v40'), vivo)).toBe(true);
    expect(matches(deviceSearchQuery('vivo v40 128'), vivo)).toBe(false); // storage not searched
  });

  it('matches words at a word start only', () => {
    expect(matches(deviceSearchQuery('iphone 15'), iphone115)).toBe(false);
    expect(matches(deviceSearchQuery('iphone 15'), iphone15Plus)).toBe(true);
  });

  it('escapes regex characters instead of running them', () => {
    expect(() => deviceSearchQuery('iphone (15')).not.toThrow();
    expect(matches(deviceSearchQuery('.*'), iphone15Plus)).toBe(false);
  });
});

describe('isMobile', () => {
  it('recognises a 10-digit number', () => {
    expect(isMobile('7082327727')).toBe(true);
    expect(isMobile('70823 27727')).toBe(true);
    expect(isMobile('708232772')).toBe(false);
    expect(isMobile('vivo')).toBe(false);
  });
});

describe('dateRangeFilter / dateSort', () => {
  it('uses whole IST days', () => {
    const f = dateRangeFilter('endAt', '2026-12-15', '2026-12-16');
    expect(f.endAt.$gte.toISOString()).toBe('2026-12-14T18:30:00.000Z');
    expect(f.endAt.$lte.toISOString()).toBe('2026-12-16T18:29:59.999Z');
  });

  it('ignores missing or malformed days', () => {
    expect(dateRangeFilter('endAt', '', '')).toEqual({});
    expect(dateRangeFilter('endAt', 'yesterday', null)).toEqual({});
    expect(Object.keys(dateRangeFilter('endAt', '2026-12-15', '').endAt)).toEqual(['$gte']);
  });

  it('sorts newest first unless asked for oldest', () => {
    expect(dateSort('endAt')).toEqual({ endAt: -1, _id: -1 });
    expect(dateSort('endAt', 'oldest')).toEqual({ endAt: 1, _id: 1 });
  });
});
