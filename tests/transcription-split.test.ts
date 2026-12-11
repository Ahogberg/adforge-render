import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { transcriptRows } from '../src/ai.js';
import { ffmpegAvailable, probe, runFfmpeg, splitAudioForTranscription, TRANSCRIPTION_SEGMENT_SECONDS } from '../src/media.js';

describe('long-source transcription', () => {
  it('offsets timestamps and marks speakers by piece', () => {
    const rows = transcriptRows({ segments: [{ speaker: 'A', start: 5, text: 'Cash is not profit.' }] }, 600, 2);
    expect(rows).toEqual(['[10:05] A (part 2): Cash is not profit.']);
    expect(transcriptRows({ segments: [{ speaker: 'A', start: 5, text: 'Hi' }] }, 0)).toEqual(['[00:05] A: Hi']);
  });

  it('splits a recording longer than one piece into pieces with running offsets', async () => {
    if (!(await ffmpegAvailable())) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'split-'));
    try {
      const source = path.join(dir, 'source');
      const seconds = TRANSCRIPTION_SEGMENT_SECONDS * 2 + 30;
      await runFfmpeg(['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'mp3', source]);
      const pieces = await splitAudioForTranscription(source, path.join(dir, 'work'));
      expect(pieces).toHaveLength(3);
      expect(pieces[0]?.offsetSeconds).toBe(0);
      expect(pieces[1]?.offsetSeconds).toBeGreaterThan(TRANSCRIPTION_SEGMENT_SECONDS - 2);
      expect(pieces[2]?.offsetSeconds).toBeLessThan(TRANSCRIPTION_SEGMENT_SECONDS * 2 + 2);
      for (const piece of pieces) expect((await probe(piece.file)).durationSeconds).toBeLessThanOrEqual(TRANSCRIPTION_SEGMENT_SECONDS + 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
