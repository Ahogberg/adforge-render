import { describe, expect, it } from 'vitest';
import { isVerbatim, unitRatio } from '../src/design.js';
import { cardKindFor } from '../src/social.js';
import type { Project } from '../src/types.js';

describe('post card choice', () => {
  it('reads small ratios as units', () => {
    expect(unitRatio('19 of those 31')).toEqual({ of: 19, total: 31 });
    expect(unitRatio('40%')).toBeUndefined();
    expect(unitRatio('5 of 500')).toBeUndefined();
  });

  it('only treats exact words as a quotation', () => {
    const transcript = 'Well, the spreadsheet was never the problem. The handover was.';
    expect(isVerbatim('The spreadsheet was never the problem.', transcript)).toBe(true);
    expect(isVerbatim('A client asks to keep paying the old rate.', transcript)).toBe(false);
  });

  it('uses the figure card once, for the post that cites the figure', () => {
    const project = {
      transcript: "The spreadsheet was never the problem. We're trying to validate what was presented to us, right?",
      bundle: {
        sections: [{ title: 'The gap', layout: 'stat', body: [], stat: { value: '19 of those 31', label: 'reverted', context: '', sourceTimestamp: '00:45' } }],
        sourceReferences: [],
      },
    } as unknown as Project;
    const used = new Set<string>();
    expect(cardKindFor(project, { hook: 'Approval is not the finish.', body: '19 of 31 approved changes reverted.' }, used).kind).toBe('figure');
    expect(cardKindFor(project, { hook: 'Approval is not the finish.', body: '19 of 31 again.' }, used).kind).toBe('statement');
    expect(cardKindFor(project, { hook: 'The spreadsheet was never the problem.', body: '' }, used).kind).toBe('quote');
    expect(cardKindFor(project, { hook: "We're trying to validate what was presented to us, right?", body: '' }, used).kind).toBe('statement');
  });
});
