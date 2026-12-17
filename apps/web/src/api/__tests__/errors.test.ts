// Admin and Contacts forms share one formatter, so the same failed request reads the same in both.
import { describe, expect, it } from 'bun:test';
import { ApiError, formatMutationError, isRefused } from '../errors';

describe('formatMutationError', () => {
  it('joins field error messages when the envelope has any', () => {
    const err = new ApiError({
      status: 422,
      code: 'validation_failed',
      message: 'Invalid input.',
      fieldErrors: [
        { code: 'required', field: 'email', message: 'Email is required.' },
        { code: 'too_long', field: 'name', message: 'Name is too long.' },
      ],
    });
    expect(formatMutationError(err)).toBe('Email is required. Name is too long.');
  });

  it('uses the envelope message when there are no field errors', () => {
    const err = new ApiError({ status: 409, code: 'conflict', message: 'Already a member.' });
    expect(formatMutationError(err)).toBe('Already a member.');
  });

  it('falls back to one fixed text for an error without a message or a non-error value', () => {
    expect(formatMutationError(new Error(''))).toBe('Something went wrong. Try again.');
    expect(formatMutationError('boom')).toBe('Something went wrong. Try again.');
  });
});

describe('isRefused', () => {
  it('is true for 403 and 404 only', () => {
    const answered = (status: number) => new ApiError({ status, code: 'any', message: 'Any.' });
    expect([400, 401, 403, 404, 409, 500].filter((status) => isRefused(answered(status)))).toEqual([403, 404]);
    expect(isRefused(new Error('The network is down.'))).toBe(false);
    expect(isRefused(null)).toBe(false);
  });
});
