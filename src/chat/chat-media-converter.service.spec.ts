import { ChatMessageType } from '@prisma/client';
import { execFileSync } from 'child_process';
import * as ffmpegStatic from 'ffmpeg-static';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import {
  ChatMediaConverter,
  WAVEFORM_BARS,
  waveformOf,
} from './chat-media-converter.service';
import { validateChatUpload } from './chat-media.util';

const ffmpeg =
  process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string | null);

describe('waveformOf', () => {
  it('draws the loudest part highest and silence flat', () => {
    const samples = Buffer.alloc(4 * 100 * 2);
    for (let index = 100; index < 200; index += 1) {
      samples.writeInt16LE(1_000, index * 2);
    }
    for (let index = 200; index < 300; index += 1) {
      samples.writeInt16LE(10_000, index * 2);
    }
    expect(waveformOf(samples, 4)).toEqual([0, 10, 100, 0]);
    expect(waveformOf(Buffer.alloc(8), 2)).toEqual([0, 0]);
    expect(waveformOf(Buffer.alloc(0))).toEqual([]);
  });
});

(ffmpeg ? describe : describe.skip)('ChatMediaConverter', () => {
  const converter = new ChatMediaConverter();
  let folder: string;

  beforeAll(async () => {
    folder = await fs.mkdtemp(path.join(tmpdir(), 'fundi-spec-'));
  });
  afterAll(() => fs.rm(folder, { recursive: true, force: true }));

  async function sample(name: string, ...args: string[]) {
    const file = path.join(folder, name);
    execFileSync(ffmpeg!, ['-loglevel', 'error', '-y', ...args, file]);
    return {
      buffer: await fs.readFile(file),
      originalname: name,
      mimetype: 'application/octet-stream',
    };
  }
  const send = (
    upload: Awaited<ReturnType<typeof sample>>,
    type: ChatMessageType,
  ) => converter.prepare(upload, validateChatUpload(upload, type), type);

  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'];
  const picture = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:d=2'];

  it.each([
    ['note.amr', ['-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb']],
    ['note.3gp', ['-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb']],
    ['note.ogg', ['-c:a', 'libopus']],
    ['note.webm', ['-c:a', 'libopus']],
    ['note.caf', ['-c:a', 'pcm_s16le']],
    ['note.flac', []],
    ['note.aac', []],
    ['note.aiff', []],
    ['note.wma', []],
  ])('turns %s into an M4A voice note', async (name, codec) => {
    const result = await send(
      await sample(name, ...tone, ...codec),
      ChatMessageType.VOICE_NOTE,
    );
    expect(result).toMatchObject({
      mimeType: 'audio/mp4',
      extension: 'm4a',
      fileName: 'note.m4a',
      sizeBytes: result.buffer.length,
    });
    expect(result.buffer.includes('mp4a')).toBe(true);
    expect(result.durationSeconds).toBeGreaterThan(1.8);
    expect(result.durationSeconds).toBeLessThan(2.3);
    expect(result.waveform).toHaveLength(WAVEFORM_BARS);
  });

  it('keeps an M4A as it is and measures its wave', async () => {
    const upload = await sample('phone.m4a', ...tone);
    const result = await send(upload, ChatMessageType.VOICE_NOTE);
    expect(result.buffer).toBe(upload.buffer);
    expect(Math.max(...result.waveform)).toBe(100);
  });

  it('turns an iPhone MOV and a browser WebM into MP4', async () => {
    for (const upload of [
      await sample('IMG_1.MOV', ...picture, '-c:v', 'libx264'),
      await sample('clip.webm', ...picture, '-c:v', 'libvpx'),
    ]) {
      const result = await send(upload, ChatMessageType.VIDEO);
      expect(result).toMatchObject({ mimeType: 'video/mp4', extension: 'mp4' });
      expect(result.buffer.includes('avc1')).toBe(true);
      expect(Math.round(result.durationSeconds!)).toBe(2);
    }
  });

  it('turns a BMP picture into a JPEG', async () => {
    const upload = await sample('scan.bmp', ...picture, '-frames:v', '1');
    await expect(send(upload, ChatMessageType.IMAGE)).resolves.toMatchObject({
      mimeType: 'image/jpeg',
      fileName: 'scan.jpg',
    });
  });

  it('refuses damaged audio it cannot convert', async () => {
    const upload = {
      buffer: Buffer.from('fLaC this is not really music'),
      originalname: 'broken.flac',
      mimetype: 'audio/flac',
    };
    await expect(send(upload, ChatMessageType.VOICE_NOTE)).rejects.toThrow(
      'could not be converted',
    );
  });
});
