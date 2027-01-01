import type { CampaignBundle } from './types.js';

/** On-screen quote clips have to be readable in one breath. Speaker clips can run longer. */
export const MOTION_QUOTE_MAX_WORDS = 28;
export const SPEAKER_QUOTE_MAX_WORDS = 42;

/** Below this, a line is not strong enough to feature on its own. */
export const MIN_STANDALONE_SCORE = 58;

export interface SpokenQuoteAssessment {
  score: number;
  /** Hard reasons this line must not be a featured quote or a video clip. */
  rejects: string[];
  /** Softer weaknesses. They lower the score and only block the line when it falls under the bar. */
  penalties: string[];
}

export interface SpokenSegment {
  start: number;
  speaker: string;
  text: string;
}

export interface ClipQuoteCandidate {
  quote: string;
  headline: string;
  timestamp?: string;
  speaker?: string;
}

// Punctuation after the reply word, so "Right now" and "No one" stay eligible.
const ANSWER_OPENER = /^(?:so[\s,]+yeah|yeah|yep|yup|yes|nope|nah|exactly|right|well|absolutely|sure|neither|correct|okay|ok|um+|uh+|hmm+|no)(?:\s*[,.!?…]+|\s*$)/i;
const TAG_ENDING = /(?:,|\s)\s*(?:right|you know|ya know|isn['’]t it|aren['’]t they|don['’]t you(?: think)?|wouldn['’]t you|okay|ok|yeah|see|huh|correct|am i right)\s*\?\s*["”']*\s*$/i;
const VAGUE_PHRASES = [
  'what was presented to us', 'what was presented', 'what they presented', 'what you presented', 'what we presented',
  'what was shown to us', 'what they showed us', 'what you showed us',
  'that thing', 'this thing', 'this stuff', 'that stuff', 'these things', 'those things',
  "it's kind of", 'it is kind of', 'kind of like',
  'what they said', 'what you said', 'what i said', 'what he said', 'what she said',
  'what we just talked about', 'what we talked about', 'what we discussed',
  'what you were saying', 'what i was saying', 'like i said', 'as i said', 'as i mentioned', 'as we said', 'as we discussed',
  'that part', 'this part', 'the whole thing', 'all of that', 'going back to that', 'you know what i mean',
];
const INSIGHT = /\b(never|always|instead|rather than|the problem|not the|is not|isn't|doesn't|does not|cannot|can't|fail(?:s|ed)?|because|monday|decision|buyer|client|price|pricing|rate|handover|invoice|evidence|argument)\b/i;
const HEDGE = /\b(i think|i guess|i feel like|sort of|kind of|maybe|probably|a bit|a little)\b/i;
const PRONOUN_START = /^(?:they|it|this|that|those|these|he|she|we|you)\b/i;
const STOP = new Set([
  'that', 'this', 'they', 'them', 'their', 'there', 'these', 'those', 'with', 'from', 'have', 'been', 'were', 'what', 'when',
  'where', 'which', 'about', 'would', 'could', 'should', 'being', 'into', 'your', 'ours', 'itself', 'something', 'anything',
  'everything', 'nothing', 'really', 'actually', 'basically', 'already', 'because', 'while', 'after', 'before', 'through',
  'during', 'does', 'doing', 'make', 'makes', 'made', 'want', 'wants', 'need', 'needs', 'going', 'just', 'like', 'very',
  'more', 'most', 'than', 'then', 'also', 'only', 'even', 'still', 'back', 'over', 'such', 'some', 'many', 'much', 'other',
  'another', 'every', 'each', 'both', 'same', 'here', 'again', 'around',
]);

/** Pull quotes first, then source references. Ranking, not this order, decides what gets cut. */
export function collectClipQuotes(bundle: CampaignBundle): ClipQuoteCandidate[] {
  return [
    ...bundle.sections.flatMap((section) => (section.pullQuote
      ? [{ quote: section.pullQuote, headline: section.title, timestamp: section.sourceTimestamp }]
      : [])),
    ...bundle.sourceReferences.map((reference) => ({
      quote: reference.quote, headline: reference.claim, timestamp: reference.timestamp, speaker: reference.speaker,
    })),
  ];
}

export function quoteKey(quote: string): string {
  return quoteWords(quote).join(' ');
}

/** Why a line cannot be featured, or undefined when it clears the standalone bar. */
export function spokenQuoteProblem(quote: string): string | undefined {
  const assessment = assessSpokenQuote(quote);
  if (assessment.rejects.length) return assessment.rejects.join('; ');
  if (assessment.score < MIN_STANDALONE_SCORE) return assessment.penalties.join('; ') || 'too weak to stand alone on a feed';
  return undefined;
}

export function isStandaloneSpokenQuote(quote: string): boolean {
  return spokenQuoteProblem(quote) === undefined;
}

/**
 * Scores one verbatim line for use as a pull quote or a video clip.
 * Rejects conversational filler outright. Complete, concrete claims score higher.
 * The words of the quote are never rewritten.
 */
export function assessSpokenQuote(quote: string): SpokenQuoteAssessment {
  const bare = bareQuote(quote);
  const words = quoteWords(bare);
  const rejects: string[] = [];
  const penalties: string[] = [];
  if (!bare) rejects.push('empty');
  if (TAG_ENDING.test(bare)) rejects.push('ends in a conversational tag question');
  if (ANSWER_OPENER.test(bare)) rejects.push('answers an unseen question');
  const vague = vagueReferent(bare);
  if (vague) rejects.push(`depends on an unseen referent (“${vague}”)`);
  const fragment = fragmentReason(bare, words);
  if (fragment) rejects.push(fragment);
  if (rejects.length) return { score: 0, rejects, penalties };

  let score = 28;
  if (words.length >= 8 && words.length <= 26) score += 14;
  else if (words.length > 34) score -= 20;
  if (/[.!]["”']?$/.test(bare)) score += 24;
  else score -= 8;
  if (INSIGHT.test(bare)) score += 14;
  if (/\d/.test(bare)) score += 8;
  const concrete = concreteCount(words);
  if (concrete >= 2) score += 10;
  else {
    score -= 30;
    penalties.push('no concrete subject');
  }
  if (PRONOUN_START.test(bare) && concrete < 2) {
    score -= 18;
    penalties.push('opens on a pronoun with no clear subject');
  }
  if (/^\d+\s+of\s+(?:them|those|these)\b/i.test(bare)) {
    score -= 24;
    penalties.push('a number whose subject was in an earlier sentence');
  }
  if (HEDGE.test(bare)) {
    score -= 36;
    penalties.push('hedged or noncommittal');
  }
  if (/^(?:so|because)\b/i.test(bare)) {
    score -= 16;
    penalties.push('starts mid-thought');
  }
  return { score, rejects, penalties };
}

/**
 * Highest standalone impact first. Host or interviewer lines are dropped when someone else
 * actually speaks; a solo recording labeled "Host" is kept, because that speaker is the expert.
 * Equal scores keep the earlier candidate (pull quotes before source references).
 */
export function rankSpokenQuotes<T extends { quote: string; speaker?: string; timestamp?: string }>(
  candidates: T[],
  options: { segments?: SpokenSegment[]; expertName?: string; maxWords?: number } = {},
): T[] {
  const unique: T[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = quoteKey(candidate.quote);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  const scored = unique.map((candidate) => {
    const speaker = (candidate.speaker || (options.segments ? speakerForQuote(options.segments, candidate.quote, candidate.timestamp) : '')).trim();
    const assessment = assessSpokenQuote(candidate.quote);
    const rejects = [...assessment.rejects];
    if (options.maxWords && quoteWords(candidate.quote).length > options.maxWords) rejects.push('too long to read as one clip');
    let score = assessment.score;
    if (!rejects.length && speaker && isExpertSpeaker(speaker, options.expertName)) score += 16;
    if (!rejects.length && speaker && options.expertName && !isGenericSpeaker(speaker) && !isHostSpeaker(speaker) && !isExpertSpeaker(speaker, options.expertName)) score -= 12;
    return { candidate, speaker, rejects, score };
  });
  const speakers = scored.map((row) => row.speaker).filter(Boolean);
  const dropHosts = speakers.some((speaker) => isHostSpeaker(speaker)) && speakers.some((speaker) => !isHostSpeaker(speaker));
  return scored
    .filter((row) => row.rejects.length === 0 && !(dropHosts && isHostSpeaker(row.speaker)) && row.score >= MIN_STANDALONE_SCORE)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.candidate);
}

export function speakerForQuote(segments: SpokenSegment[], quote: string, timestamp?: string): string {
  const words = quoteWords(quote);
  if (words.length < 4 || !segments.length) return '';
  const probe = words.slice(0, Math.min(6, words.length)).join(' ');
  const hits = segments.filter((segment) => ` ${quoteWords(segment.text).join(' ')} `.includes(` ${probe} `));
  const first = hits[0];
  if (!first) return '';
  const at = clockSeconds(timestamp);
  if (at === undefined) return first.speaker;
  return hits.reduce((best, segment) => (Math.abs(segment.start - at) < Math.abs(best.start - at) ? segment : best)).speaker;
}

function bareQuote(quote: string): string {
  return quote.trim().replace(/^(?:["“”']\s*)+/, '').replace(/(?:\s*["“”'])+$/, '').replace(/^[-–—]\s*/, '').trim();
}

function quoteWords(value: string): string[] {
  return value.toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter(Boolean);
}

function vagueReferent(bare: string): string | undefined {
  const padded = ` ${quoteWords(bare).join(' ')} `;
  for (const phrase of VAGUE_PHRASES) {
    if (!padded.includes(` ${phrase} `)) continue;
    if ((phrase === 'that thing' || phrase === 'this thing') && new RegExp(` ${phrase} (?:you|we|they|i) (?:call|called) `).test(padded)) continue;
    if ((phrase === 'that part' || phrase === 'this part') && padded.includes(` ${phrase} of `)) continue;
    return phrase;
  }
  return undefined;
}

function fragmentReason(bare: string, words: string[]): string | undefined {
  if (words.length < 5) return 'too short to state a claim';
  if (/^[a-z]/.test(bare) || !/[.!?]["”']?$/.test(bare)) return 'fragment, not a complete sentence';
  if (/^(?:and|but|which|or)\b/i.test(bare)) return 'starts mid-thought';
  return undefined;
}

function concreteCount(words: string[]): number {
  return words.filter((word) => (word.length >= 4 && !STOP.has(word)) || /\d/.test(word)).length;
}

function speakerName(label: string): string {
  return label.replace(/\s*\(part\s+\d+\)\s*$/i, '').trim();
}

function isHostSpeaker(label: string): boolean {
  const name = speakerName(label);
  return /^(?:host|interviewer|moderator|reporter|narrator|anchor)\b/i.test(name);
}

function isGenericSpeaker(label: string): boolean {
  const name = speakerName(label);
  return !name || /^(?:speaker|spk|guest|unknown)(?:\s+[a-z0-9]+)?$/i.test(name);
}

function isExpertSpeaker(label: string, expertName: string | undefined): boolean {
  if (!expertName?.trim() || isGenericSpeaker(label) || isHostSpeaker(label)) return false;
  const nameParts = speakerName(label).toLowerCase().split(/\s+/).filter((part) => part.length > 2);
  const expertParts = (expertName.split(',')[0] ?? '').trim().toLowerCase().split(/\s+/).filter((part) => part.length > 2);
  if (!nameParts.length || !expertParts.length) return false;
  const sameWords = nameParts.every((part) => expertParts.includes(part)) || expertParts.every((part) => nameParts.includes(part));
  return sameWords;
}

function clockSeconds(value: string | undefined): number | undefined {
  const match = value?.match(/(\d{1,3}):(\d{2})(?::(\d{2}))?/);
  if (!match?.[1] || !match[2]) return undefined;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (match[3] === undefined) return a * 60 + b;
  return a * 3600 + b * 60 + Number(match[3]);
}

/**
 * The person a featured quote should be credited to, when it is a named guest rather than the client's
 * expert: transcript labels such as "A (part 2)" or "Speaker 1" and hosts never count as a name.
 */
export function guestSpeaker(label: string | undefined, expertName: string | undefined): string | undefined {
  if (!label) return undefined;
  const name = speakerName(label);
  if (isGenericSpeaker(label) || isHostSpeaker(label) || isExpertSpeaker(label, expertName)) return undefined;
  // Diarization labels are single letters or numbers; only a real name (two letters or more, with a capital) credits a guest.
  if (!/[A-Z][a-z]/.test(name) || name.length < 3) return undefined;
  return name;
}

/** The speaker the campaign's source references give for this quote, if any. */
export function referencedSpeaker(bundle: CampaignBundle, quote: string): string | undefined {
  const key = quoteKey(quote);
  return bundle.sourceReferences.find((reference) => quoteKey(reference.quote) === key)?.speaker;
}
