import { describe, expect, it } from 'vitest';
import { parseTokenPrice, priceTokens, TokenPriceError } from '../../src/providers/pricing.js';

describe('parseTokenPrice', () => {
  it('leser input, output og cached; uten cached gjelder input-prisen', () => {
    expect(parseTokenPrice('input=2, output=8, cached=0.5')).toEqual({
      input: 2,
      output: 8,
      cached: 0.5,
    });
    expect(parseTokenPrice('output=8,input=2')).toEqual({ input: 2, output: 8, cached: 2 });
  });

  it.each([
    'input=2',
    'output=8',
    'input=2,output=',
    'input=2,output=-1',
    'input=2,output=8usd',
    'input=2,output=Infinity',
    'input=2,input=3,output=8',
    'input=2,output=8,reasoning=1',
    'input=2=3,output=8',
    '2,8',
  ])('avviser "%s"', (raw) => {
    expect(() => parseTokenPrice(raw)).toThrow(TokenPriceError);
  });
});

describe('priceTokens', () => {
  const price = { input: 2, output: 8, cached: 0.5 };

  it('priser cachede tokens for seg: de er en del av input', () => {
    const usd = priceTokens(price, {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 100_000,
    });
    expect(usd).toBeCloseTo(0.6 * 2 + 0.4 * 0.5 + 0.1 * 8);
  });

  it('er null, ikke 0, uten pris eller uten tokens', () => {
    const usage = { inputTokens: 10, cachedInputTokens: null, outputTokens: 5 };
    expect(priceTokens(undefined, usage)).toBeNull();
    expect(priceTokens(price, { ...usage, inputTokens: null })).toBeNull();
    expect(priceTokens(price, { ...usage, outputTokens: null })).toBeNull();
    expect(priceTokens(price, usage)).toBeCloseTo((10 * 2 + 5 * 8) / 1e6);
  });
});
