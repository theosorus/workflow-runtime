import { describe, expect, it } from 'vitest';
import { reviewProposal } from '../src/cli/builder-review.js';
import { META } from './helpers.js';

const keys = (source: string) => reviewProposal(`${META}\n${source}`, []).issues.map((issue) => issue.messageKey);

describe('vérification des propositions du Builder', () => {
  it('fait corriger les promesses passées à parallel()', () => {
    expect(keys('return await parallel([agent("a"), agent("b")]);'))
      .toEqual(['builder.review.parallelPromises', 'builder.review.parallelPromises']);
    expect(keys('const xs = ["a"];\nreturn await parallel(xs.map((x) => agent(x)));')).toEqual(['builder.review.parallelPromises']);
  });

  it('accepte une fonction par branche', () => {
    expect(keys('return await parallel([() => agent("a"), () => agent("b")]);')).toEqual([]);
    expect(keys('const xs = ["a"];\nreturn await parallel(xs.map((x) => () => agent(x)));')).toEqual([]);
    expect(keys('const xs = ["a"];\nreturn await pipeline(xs, (x) => agent(x));')).toEqual([]);
  });
});
