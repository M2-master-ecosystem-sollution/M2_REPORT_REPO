import { describe, expect, it } from 'vitest';
import {
  autoDetectSheetMapping,
  buildDefaultValidationRows,
  buildValidationHeaders,
  computeCbnNubanCheckDigit,
  DEFAULT_VALIDATION_HEADERS,
  validateInteractiveSheetRows,
} from '../src/shared/validation/nubanAndSheet.ts';

function makeValidGtBankAccount(serial9: string): string {
  const check = computeCbnNubanCheckDigit('058', serial9);
  if (check === null) throw new Error('Invalid serial9');
  return `${serial9}${check}`;
}

describe('Interactive Validation Sheet Builder & Default Header Checks', () => {
  it('generates default column headers: S/N, Name of Account, Bank Name, Account Number', () => {
    expect(DEFAULT_VALIDATION_HEADERS).toEqual([
      'S/N',
      'Name of Account',
      'Bank Name',
      'Account Number',
    ]);
    expect(buildValidationHeaders(4)).toEqual([
      'S/N',
      'Name of Account',
      'Bank Name',
      'Account Number',
    ]);
    expect(buildValidationHeaders(6)).toEqual([
      'S/N',
      'Name of Account',
      'Bank Name',
      'Account Number',
      'Column 5',
      'Column 6',
    ]);
  });

  it('auto-populates S/N sequentially for generated rows', () => {
    const headers = buildValidationHeaders(4);
    const rows = buildDefaultValidationRows(headers, 3);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r['S/N'])).toEqual(['1', '2', '3']);
    expect(rows[0]['Name of Account']).toBe('');
    expect(rows[0]['Bank Name']).toBe('');
    expect(rows[0]['Account Number']).toBe('');
  });

  it('auto-detects all 4 default headers for validation mapping', () => {
    const headers = buildValidationHeaders(5);
    const mapping = autoDetectSheetMapping(headers);
    expect(mapping.serialNumberColumn).toBe('S/N');
    expect(mapping.accountNameColumn).toBe('Name of Account');
    expect(mapping.bankNameColumn).toBe('Bank Name');
    expect(mapping.accountNumberColumn).toBe('Account Number');
  });

  it('passes valid rows and flags invalid/missing/duplicate S/N, Name, Bank, and Account Number', () => {
    const headers = buildValidationHeaders(4);
    const mapping = autoDetectSheetMapping(headers);
    const validAcct1 = makeValidGtBankAccount('012345678');
    const validAcct2 = makeValidGtBankAccount('012345679');

    const rows = [
      {
        'S/N': '1',
        'Name of Account': 'Amina Musa',
        'Bank Name': 'GTBank',
        'Account Number': validAcct1,
      },
      {
        'S/N': '1', // duplicate S/N
        'Name of Account': '', // missing name
        'Bank Name': 'Unknown Bank XYZ', // unrecognized bank
        'Account Number': '12345', // incomplete account number
      },
      {
        'S/N': 'abc', // invalid S/N
        'Name of Account': 'Bello Ibrahim',
        'Bank Name': 'GTBank',
        'Account Number': validAcct2,
      },
    ];

    const res = validateInteractiveSheetRows(rows, headers, mapping);
    expect(res.totalRows).toBe(3);
    expect(res.summaryByCode.DUPLICATE_SERIAL_NUMBER).toBe(2);
    expect(res.summaryByCode.INVALID_SERIAL_NUMBER).toBe(1);
    expect(res.summaryByCode.MISSING_ACCOUNT_NAME).toBe(1);
    expect(res.summaryByCode.UNRECOGNIZED_BANK).toBe(1);
    expect(res.summaryByCode.INCOMPLETE_ACCOUNT_NUMBER).toBe(1);

    // Confirm a clean sheet passes with zero issues
    const cleanRows = [
      {
        'S/N': '1',
        'Name of Account': 'Amina Musa',
        'Bank Name': 'GTBank',
        'Account Number': validAcct1,
      },
      {
        'S/N': '2',
        'Name of Account': 'Bello Ibrahim',
        'Bank Name': 'GTBank',
        'Account Number': validAcct2,
      },
    ];
    const cleanRes = validateInteractiveSheetRows(cleanRows, headers, mapping);
    expect(cleanRes.totalIssues).toBe(0);
    expect(cleanRes.validRowCount).toBe(2);
  });
});
