import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ChatMessageType } from '@prisma/client';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as ffmpegStatic from 'ffmpeg-static';
import { tmpdir } from 'os';
import * as path from 'path';
import { mp4DurationSeconds } from '../jobs/job-media.util';
import { CHAT_VOICE_MAX_SECONDS } from './chat.constants';
import {
  assertVideoDuration,
  ChatConversion,
  ChatUpload,
  ValidatedChatUpload,
  withExtension,
} from './chat-media.util';

/** Bars in the wave of a voice note. */
export const WAVEFORM_BARS = 40;
const WAVEFORM_SAMPLE_RATE = 8_000;
const MAX_PARALLEL = 2;
const AUDIO_TIMEOUT_MS = 30_000;
const VIDEO_TIMEOUT_MS = 180_000;

export interface PreparedChatUpload extends Omit<
  ValidatedChatUpload,
  'convert'
> {
  buffer: Buffer;
  waveform: number[];
}

/**
 * Makes chat attachments open on every phone and browser: other audio formats
 * become AAC (M4A), videos H.264 (MP4) and pictures JPEG. Also measures the
 * wave and the length of voice notes.
 */
@Injectable()
export class ChatMediaConverter {
  private readonly logger = new Logger(ChatMediaConverter.name);
  private readonly binary =
    process.env.FFMPEG_PATH ||
    // The package exports the path itself, not an object with a default.
    (ffmpegStatic as unknown as string | null);
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  async prepare(
    upload: ChatUpload,
    validated: ValidatedChatUpload,
    type: ChatMessageType,
  ): Promise<PreparedChatUpload> {
    const { convert, ...content } = validated;
    const original = { ...content, buffer: upload.buffer, waveform: [] };
    if (!convert && type !== ChatMessageType.VOICE_NOTE) return original;
    return this.oneOfFew(async () => {
      const folder = await fs.mkdtemp(path.join(tmpdir(), 'fundi-chat-'));
      try {
        const input = path.join(folder, `input.${content.extension}`);
        await fs.writeFile(input, upload.buffer);
        const prepared: PreparedChatUpload = convert
          ? await this.convert(input, folder, convert, original)
          : original;
        if (type === ChatMessageType.VOICE_NOTE) {
          return await this.measureVoice(input, convert, prepared);
        }
        if (type === ChatMessageType.VIDEO) {
          assertVideoDuration(prepared.durationSeconds);
        }
        return prepared;
      } finally {
        await fs
          .rm(folder, { recursive: true, force: true })
          .catch(() => undefined);
      }
    });
  }

  private async convert(
    input: string,
    folder: string,
    convert: ChatConversion,
    original: PreparedChatUpload,
  ): Promise<PreparedChatUpload> {
    const output = path.join(folder, `output.${convert.to}`);
    try {
      await this.run(
        [...this.input(input, convert), ...this.target(convert), output],
        convert.to === 'mp4' ? VIDEO_TIMEOUT_MS : AUDIO_TIMEOUT_MS,
      );
      const buffer = await fs.readFile(output);
      if (!buffer.length) throw new Error('ffmpeg wrote an empty file.');
      return {
        ...original,
        buffer,
        mimeType: {
          m4a: 'audio/mp4',
          mp4: 'video/mp4',
          jpg: 'image/jpeg',
        }[convert.to],
        extension: convert.to,
        sizeBytes: buffer.length,
        durationSeconds:
          convert.to === 'mp4'
            ? mp4DurationSeconds(buffer)
            : original.durationSeconds,
        fileName: withExtension(original.fileName, convert.to),
      };
    } catch (error) {
      this.logger.warn(
        `Could not convert a ${original.mimeType} chat attachment: ${String(error)}`,
      );
      if (convert.optional) return original;
      throw new BadRequestException(
        'This file could not be converted. It may be damaged; try another format.',
      );
    }
  }

  /** The wave to draw and the real length. A note without them still plays. */
  private async measureVoice(
    input: string,
    convert: ChatConversion | null,
    prepared: PreparedChatUpload,
  ): Promise<PreparedChatUpload> {
    let samples: Buffer;
    try {
      samples = await this.run(
        [
          ...(convert ? this.input(input, convert) : ['-i', input]),
          ...['-t', String(CHAT_VOICE_MAX_SECONDS + 5)],
          ...['-vn', '-ac', '1', '-ar', String(WAVEFORM_SAMPLE_RATE)],
          ...['-f', 's16le', 'pipe:1'],
        ],
        AUDIO_TIMEOUT_MS,
      );
    } catch (error) {
      this.logger.warn(`Could not measure a voice note: ${String(error)}`);
      return prepared;
    }
    const seconds = samples.length / 2 / WAVEFORM_SAMPLE_RATE;
    if (!seconds) return prepared;
    // The recorder stops at the limit; the file runs on for a moment.
    if (seconds > CHAT_VOICE_MAX_SECONDS + 2) {
      throw new BadRequestException(
        'Voice notes must be five minutes or shorter.',
      );
    }
    return {
      ...prepared,
      durationSeconds: Math.round(seconds * 10) / 10,
      waveform: waveformOf(samples),
    };
  }

  private input(file: string, convert: ChatConversion): string[] {
    return ['-f', convert.inputFormat, '-i', file];
  }

  private target(convert: ChatConversion): string[] {
    if (convert.to === 'jpg') return ['-frames:v', '1', '-q:v', '3'];
    const audio = ['-c:a', 'aac', '-movflags', '+faststart'];
    if (convert.to === 'm4a') {
      return ['-vn', '-ac', '1', '-b:a', '64k', ...audio];
    }
    return [
      ...['-map', '0:v:0', '-map', '0:a:0?'],
      ...(convert.copyVideo
        ? ['-c:v', 'copy']
        : [
            ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26'],
            ...['-pix_fmt', 'yuv420p'],
            '-vf',
            "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          ]),
      ...['-b:a', '96k', ...audio],
    ];
  }

  /** Runs ffmpeg on local files only and returns what it writes to stdout. */
  private run(args: string[], timeoutMs: number): Promise<Buffer> {
    const { binary } = this;
    if (!binary) return Promise.reject(new Error('ffmpeg is not installed.'));
    return new Promise((resolve, reject) => {
      const child = spawn(
        binary,
        [
          ...['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'],
          ...['-protocol_whitelist', 'file,pipe', '-threads', '2'],
          ...args,
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      const output: Buffer[] = [];
      let errors = '';
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        errors = (errors + chunk.toString()).slice(-500);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(output));
        else reject(new Error(`ffmpeg exited with ${code}: ${errors.trim()}`));
      });
    });
  }

  /** Converting is heavy, so only a few run at once and the rest wait. */
  private async oneOfFew<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_PARALLEL) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running += 1;
    }
    try {
      return await work();
    } finally {
      // Hand the place to the next in line, or free it.
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }
}

/** Loudness of each part of the recording, 0-100, the loudest part being 100. */
export function waveformOf(samples: Buffer, bars = WAVEFORM_BARS): number[] {
  const count = Math.floor(samples.length / 2);
  if (!count) return [];
  const levels = Array.from({ length: bars }, (_, bar) => {
    const start = Math.floor((bar * count) / bars);
    const end = Math.max(start + 1, Math.floor(((bar + 1) * count) / bars));
    let sum = 0;
    for (let index = start; index < end && index < count; index += 1) {
      const value = samples.readInt16LE(index * 2);
      sum += value * value;
    }
    return Math.sqrt(sum / (end - start));
  });
  const loudest = Math.max(...levels);
  return levels.map((level) =>
    loudest > 0 ? Math.round((level / loudest) * 100) : 0,
  );
}
