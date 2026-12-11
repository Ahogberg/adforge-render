import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

/** Thin, dependency-free wrappers around the ffmpeg and ffprobe binaries. */

let availability: Promise<boolean> | undefined;

export function ffmpegAvailable(): Promise<boolean> {
  availability ??= new Promise((resolve) => {
    const child = spawn(config.ffmpegPath, ['-hide_banner', '-version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return availability;
}

/** Loudness per video frame (0-1) for a passage of a recording, for drawing a waveform that moves with the voice. */
export function audioEnvelope(file: string, start: number, duration: number, fps: number): Promise<number[]> {
  const rate = 8000;
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(3), '-t', duration.toFixed(3), '-i', file, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg exited with ${code} while reading audio`));
      const pcm = Buffer.concat(chunks);
      const perFrame = Math.round(rate / fps);
      const frames = Math.floor(pcm.length / 2 / perFrame);
      const rms: number[] = [];
      for (let frame = 0; frame < frames; frame += 1) {
        let sum = 0;
        for (let i = 0; i < perFrame; i += 1) { const v = pcm.readInt16LE((frame * perFrame + i) * 2) / 32768; sum += v * v; }
        rms.push(Math.sqrt(sum / perFrame));
      }
      // Normalise to the 95th percentile so one loud plosive does not flatten the rest.
      const sorted = rms.slice().sort((a, b) => a - b);
      const peak = Math.max(1e-6, sorted[Math.floor(sorted.length * 0.95)] ?? 0);
      resolve(rms.map((value) => Math.min(1, Math.sqrt(value / peak))));
    });
  });
}

export const VERTICAL_WIDTH = 1080;
export const VERTICAL_HEIGHT = 1920;

/**
 * Extends a 4:5 clip to 9:16 in its own background colour. The 4:5 layout sits in the middle,
 * which keeps every line inside the safe area that Reels, Shorts and TikTok leave free of buttons.
 */
export async function verticalVersion(input: string, output: string, background: string): Promise<void> {
  const color = `0x${background.replace('#', '')}`;
  await runFfmpeg(['-i', input, '-vf', `scale=${VERTICAL_WIDTH}:-2,pad=${VERTICAL_WIDTH}:${VERTICAL_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=${color},setsar=1`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', output]);
}

/** Runs ffmpeg and rejects with the tail of its log on failure. */
export function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${log.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

export interface FrameEncoder {
  write(frame: Buffer): Promise<void>;
  finish(): Promise<void>;
  /** Stops ffmpeg without waiting; the partial output must be discarded by the caller. */
  abort(): void;
}

/** Encodes a stream of JPEG frames into an H.264 MP4 that LinkedIn and every phone can play. */
/** A passage of a recording to lay under rendered frames, starting `delay` seconds into the video. */
export interface SoundTrack { file: string; start: number; duration: number; delay: number }

export function encodeJpegFrames(output: string, fps: number, sound?: SoundTrack): FrameEncoder {
  const audioInput = sound
    ? ['-ss', sound.start.toFixed(3), '-t', sound.duration.toFixed(3), '-i', sound.file]
    // A silent audio track: some platforms treat video without audio as a GIF and will not autoplay it with sound controls.
    : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'];
  const delayMs = Math.round((sound?.delay ?? 0) * 1000);
  const audioFilter = sound
    ? ['-filter_complex', `[1:a]aformat=channel_layouts=stereo,aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.12,afade=t=out:st=${Math.max(0, sound.duration - 0.25).toFixed(2)}:d=0.25,adelay=${delayMs}|${delayMs},apad[a]`, '-map', '0:v', '-map', '[a]']
    : [];
  const child = spawn(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', '-',
    ...audioInput,
    ...audioFilter,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', sound ? '160k' : '96k', '-shortest', '-movflags', '+faststart', output,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let log = '';
  let failed: Error | undefined;
  child.stderr.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-4000); });
  child.on('error', (error) => { failed = error; });
  const closed = new Promise<void>((resolve, reject) => {
    child.on('close', (code) => (code === 0 ? resolve() : reject(failed ?? new Error(`ffmpeg exited with ${code}: ${log.trim().split('\n').slice(-3).join(' | ')}`))));
  });
  closed.catch(() => undefined);
  // If ffmpeg dies mid-stream, writes fail with EPIPE; without this listener that error crashes the process.
  child.stdin.on('error', (error) => { failed ??= error; });
  return {
    async write(frame) {
      if (failed) throw failed;
      if (!child.stdin.write(frame)) {
        await Promise.race([new Promise<void>((resolve) => child.stdin.once('drain', () => resolve())), closed.then(() => undefined)]);
        if (failed) throw failed;
      }
    },
    async finish() {
      if (!child.stdin.destroyed) child.stdin.end();
      await closed;
    },
    abort() {
      child.stdin.destroy();
      child.kill('SIGKILL');
    },
  };
}

export interface MediaInfo {
  format: string;
  durationSeconds: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width?: number;
  height?: number;
}

export function probe(file: string): Promise<MediaInfo> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffprobePath, ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,width,height', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error(`ffprobe failed: ${err.trim().slice(-300)}`)); return; }
      try {
        const data = JSON.parse(out) as { format?: { duration?: string; format_name?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
        const video = data.streams?.find((stream) => stream.codec_type === 'video' && (stream.width ?? 0) > 0);
        resolve({
          format: data.format?.format_name ?? '',
          durationSeconds: Number(data.format?.duration ?? 0),
          hasVideo: Boolean(video),
          hasAudio: Boolean(data.streams?.some((stream) => stream.codec_type === 'audio')),
          width: video?.width,
          height: video?.height,
        });
      } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
    });
  });
}

/** Container formats ffmpeg may open from client uploads; playlists and other indirect formats are refused. */
const ALLOWED_FORMATS = new Set(['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'mp3', 'wav', 'ogg', 'flac', 'aac', 'avi', 'mpeg', 'mpegts']);

/** Probes an uploaded file and refuses anything that is not a plain audio or video container. */
export async function probeUpload(file: string): Promise<MediaInfo> {
  const info = await probe(file);
  if (!info.format.split(',').some((name) => ALLOWED_FORMATS.has(name.trim()))) throw new Error(`Unsupported media format "${info.format || 'unknown'}"`);
  return info;
}

/** Speech-transcription APIs cap uploads at 25 MB; a 75-minute mono 32 kbps MP3 is about 18 MB. */
export const TRANSCRIPTION_UPLOAD_LIMIT = 24 * 1024 * 1024;

/**
 * Returns a file that is safe to send for transcription: the original when it is already a small
 * audio file, otherwise a mono 16 kHz MP3 extracted with ffmpeg.
 */
export async function prepareAudioForTranscription(file: string, workDir: string): Promise<string> {
  const size = (await stat(file)).size;
  const isAudio = /\.(mp3|m4a|wav|ogg|oga|webm|flac|mpga|mpeg)$/i.test(file);
  if (isAudio && size <= TRANSCRIPTION_UPLOAD_LIMIT) return file;
  if (!(await ffmpegAvailable())) {
    if (size > TRANSCRIPTION_UPLOAD_LIMIT) throw new Error('The source file is over 25 MB and ffmpeg is not installed to extract its audio');
    return file;
  }
  await probeUpload(file);
  await mkdir(workDir, { recursive: true });
  const output = path.join(workDir, `${path.basename(file).replace(/\.[^.]+$/, '')}-speech.mp3`);
  await runFfmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', output]);
  return output;
}

/** Longest piece sent to the transcription model in one request; the diarizing model refuses audio over 1,400 seconds. */
export const TRANSCRIPTION_SEGMENT_SECONDS = 600;

/**
 * Splits a source into speech MP3 pieces of at most TRANSCRIPTION_SEGMENT_SECONDS, each with the
 * second in the recording where it starts, so long episodes can be transcribed piece by piece.
 * A short source comes back as one piece.
 */
export async function splitAudioForTranscription(file: string, workDir: string): Promise<Array<{ file: string; offsetSeconds: number }>> {
  const speech = await prepareAudioForTranscription(file, workDir);
  if (!(await ffmpegAvailable())) return [{ file: speech, offsetSeconds: 0 }];
  const { durationSeconds } = await probe(speech);
  if (durationSeconds > 0 && durationSeconds <= TRANSCRIPTION_SEGMENT_SECONDS) return [{ file: speech, offsetSeconds: 0 }];
  const dir = path.join(workDir, `${path.basename(file).replace(/\.[^.]+$/, '')}-pieces`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await runFfmpeg(['-i', speech, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'segment', '-segment_time', String(TRANSCRIPTION_SEGMENT_SECONDS), '-reset_timestamps', '1', path.join(dir, 'piece-%03d.mp3')]);
  const files = (await readdir(dir)).filter((name) => name.endsWith('.mp3')).sort().map((name) => path.join(dir, name));
  const pieces: Array<{ file: string; offsetSeconds: number }> = [];
  let offsetSeconds = 0;
  for (const piece of files) {
    pieces.push({ file: piece, offsetSeconds });
    offsetSeconds += (await probe(piece)).durationSeconds;
  }
  return pieces;
}
