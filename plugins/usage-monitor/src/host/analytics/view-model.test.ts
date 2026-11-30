import { describe, expect, it } from 'vitest';
import { windowShort } from './view-model';

describe('windowShort', () => {
  it('names a limit window in a word for the compact sidebar layouts', () => {
    expect(windowShort(300, 'five_hour')).toBe('5h');
    expect(windowShort(10080, 'seven_day')).toBe('Week');
    expect(windowShort(1440, 'daily')).toBe('1d');
    expect(windowShort(30, 'primary')).toBe('30m');
    expect(windowShort(null, 'spend_limit')).toBe('Spend');
    expect(windowShort(null, 'primary')).toBe('Limit');
  });
});
