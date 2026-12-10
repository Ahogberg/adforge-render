import { describe, expect, it } from 'vitest';
import { wordTimes } from '../src/motion.js';
import { planTrailer } from '../src/trailer.js';
import type { VideoArtifact } from '../src/types.js';

const clip = (kind: VideoArtifact['kind'], durationSeconds: number, extra: Partial<VideoArtifact> = {}): VideoArtifact => ({ file: `${kind}.mp4`, poster: `${kind}.jpg`, title: kind, kind, durationSeconds, ...extra });

describe('episode trailer', () => {
  it('runs figure, voiced quote, then a speaker clip that does not repeat the quote', () => {
    const quote = clip('quote', 9, { voiced: true, sourceStart: 69, sourceEnd: 74 });
    const repeat = clip('audiogram', 20, { sourceStart: 68, sourceEnd: 90 });
    const other = clip('audiogram', 22, { sourceStart: 150, sourceEnd: 172 });
    const parts = planTrailer({ motionClips: [clip('stat', 11), quote], speakerClips: [repeat, other] });
    expect(parts.map((part) => part.kind)).toEqual(['stat', 'quote', 'audiogram']);
    expect(parts[2]).toBe(other);
  });

  it('needs two clips and keeps long speaker clips out', () => {
    expect(planTrailer({ motionClips: [clip('stat', 11)] })).toEqual([]);
    expect(planTrailer({ motionClips: [clip('stat', 11), clip('quote', 8)], speakerClips: [clip('speaker', 50)] }).length).toBe(2);
  });

  it('times each displayed word on the spoken word', () => {
    const spoken = { start: 0, end: 3, words: [{ word: 'The', start: 0, end: 0.2 }, { word: 'handover', start: 0.3, end: 0.9 }, { word: 'was.', start: 1, end: 1.3 }] };
    expect(wordTimes(spoken, 3)).toEqual([0, 0.3, 1]);
    expect(wordTimes(spoken, 2)).toEqual([0, 1]);
  });
});
