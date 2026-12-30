import { describe, expect, it } from 'vitest';
import { powerLook } from './power';

describe('powerLook', () => {
  it.each([
    [{ online: true, busy: false, blocked: false }, 'on'],
    [{ online: false, busy: false, blocked: false }, 'off'],
    [{ online: true, busy: true, blocked: false }, 'busy'],
    [{ online: true, busy: false, blocked: true }, 'blocked'],
    [{ online: false, busy: false, blocked: true }, 'off'],
  ])('%o → %s', (input, look) => expect(powerLook(input)).toBe(look));
});
