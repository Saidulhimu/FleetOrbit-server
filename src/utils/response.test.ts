import { describe, expect, it } from 'vitest';
import { serializeForJson } from './response';

describe('serializeForJson', () => {
  it('converts BigInt money values (paisa) into strings safely', () => {
    const input = {
      amountPaisa: 125050n,
      nested: { refundPaisa: 25000n },
      label: 'BDT quote',
    };

    expect(serializeForJson(input)).toEqual({
      amountPaisa: '125050',
      nested: { refundPaisa: '25000' },
      label: 'BDT quote',
    });
  });
});
