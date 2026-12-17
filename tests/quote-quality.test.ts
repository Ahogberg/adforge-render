import { describe, expect, it } from 'vitest';
import { assessSpokenQuote, isStandaloneSpokenQuote, rankSpokenQuotes, spokenQuoteProblem } from '../src/quote-quality.js';

const FILLER = "We're trying to validate what was presented to us, right?";
const CONCRETE = 'The rate does not move on the first conversation.';

describe('standalone spoken quotes', () => {
  it('rejects the production filler line for a tag question and a vague referent', () => {
    const assessment = assessSpokenQuote(FILLER);
    expect(isStandaloneSpokenQuote(FILLER)).toBe(false);
    expect(assessment.rejects.join(' ')).toMatch(/tag question/i);
    expect(assessment.rejects.join(' ')).toMatch(/what was presented to us/i);
    expect(spokenQuoteProblem(FILLER)).toBeTruthy();
  });

  it('rejects replies, tag endings, vague referents, and fragments', () => {
    const rejected = [
      'Yes, that is exactly the issue with the first meeting.',
      'Yeah, the handover is where the rate actually dies.',
      'Well, the spreadsheet was never the real problem here.',
      'Neither. Most teams already have more expertise than they publish.',
      'So yeah, the rate should probably move before Monday.',
      'The handover is where firms lose the rate, you know?',
      'The handover is where firms lose the rate, right?',
      "It's kind of the handover that decides whether the rate holds.",
      'We should revisit that thing before the next client meeting.',
      'We still need to sort out this stuff before Monday morning.',
      'treat a recording as source evidence rather than finished content',
      'Too short.',
      'And the rate does not move.',
    ];
    for (const quote of rejected) expect(isStandaloneSpokenQuote(quote), quote).toBe(false);
  });

  it('keeps concrete claims that only look like replies at a glance', () => {
    const kept = [
      CONCRETE,
      'Right now, the rate does not move on the first conversation.',
      'No one should publish a recording they cannot defend on Monday.',
      'Neither of those two pricing models survives the first client conversation.',
      'Most teams already have more expertise than they publish.',
      'An argument tells them what to do differently on Monday.',
      'The spreadsheet was never the problem.',
      'That thing you call a webinar is not an asset until the team reuses it.',
    ];
    for (const quote of kept) expect(isStandaloneSpokenQuote(quote), `${quote} :: ${spokenQuoteProblem(quote)}`).toBe(true);
  });

  it('ranks a concrete expert line ahead of filler and will not return the filler', () => {
    const ranked = rankSpokenQuotes([
      { quote: FILLER, headline: 'Filler', timestamp: '00:00', speaker: 'Maya Chen' },
      { quote: 'Yeah, exactly.', headline: 'Reply', speaker: 'Maya Chen' },
      { quote: CONCRETE, headline: 'The rate', timestamp: '01:10', speaker: 'Maya Chen' },
      { quote: 'Most teams already have more expertise than they publish.', headline: 'Expertise', speaker: 'Maya Chen' },
    ]);
    expect(ranked.map((candidate) => candidate.quote)).toEqual([
      CONCRETE,
      'Most teams already have more expertise than they publish.',
    ]);
  });

  it('drops an interviewer line when the expert also speaks, and keeps a solo host', () => {
    const interview = rankSpokenQuotes([
      { quote: 'An argument tells them what to do differently on Monday.', headline: 'Host', speaker: 'Interviewer' },
      { quote: CONCRETE, headline: 'Expert', speaker: 'Maya Chen' },
    ], { expertName: 'Maya Chen, Partner' });
    expect(interview.map((candidate) => candidate.quote)).toEqual([CONCRETE]);

    const solo = rankSpokenQuotes([
      { quote: CONCRETE, headline: 'Host', speaker: 'Host' },
    ], { expertName: 'Maya Chen' });
    expect(solo.map((candidate) => candidate.quote)).toEqual([CONCRETE]);
  });
});
