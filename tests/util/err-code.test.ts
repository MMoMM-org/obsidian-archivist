// errCode is the single helper that turns an unknown error into a loggable
// reason code (spec 003, SDD Logging). It must never return a message or path.

import { describe, expect, it } from 'vitest';
import { errCode } from '../../src/util/errCode';
import { ArchivistError } from '../../src/model/Errors';

describe('errCode', () => {
  it('prefers a string code', () => {
    const err = Object.assign(new Error('ENOENT /SECRET/path'), { code: 'ENOENT' });
    expect(errCode(err)).toBe('ENOENT');
  });

  it('uses the code of an ArchivistError', () => {
    expect(errCode(new ArchivistError('MANIFEST_CORRUPT', 'msg', false))).toBe('MANIFEST_CORRUPT');
  });

  it('stringifies a numeric code', () => {
    expect(errCode({ code: 409 })).toBe('409');
  });

  it('falls back to the name when there is no code', () => {
    expect(errCode(new TypeError('boom /SECRET/path'))).toBe('TypeError');
  });

  it.each([undefined, null, 'a string error /SECRET', 42, {}, { code: '' , name: '' }])(
    'returns unknown for %j',
    (value) => {
      expect(errCode(value)).toBe('unknown');
    },
  );
});
