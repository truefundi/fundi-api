import { BadRequestException } from '@nestjs/common';
import { ChatMessageType } from '@prisma/client';
import { isUtf8 } from 'buffer';
import {
  CHAT_DOCUMENT_MAX_BYTES,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_VIDEO_MAX_BYTES,
  CHAT_VIDEO_MAX_SECONDS,
  CHAT_VOICE_MAX_BYTES,
  CHAT_VOICE_MAX_SECONDS,
} from './chat.constants';
import { mp4DurationSeconds } from '../jobs/job-media.util';

export interface ChatUpload {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}

export interface ValidatedChatUpload {
  mimeType: string;
  extension: string;
  sizeBytes: number;
  durationSeconds: number | null;
  /** The file name to show, with the extension of the real content. */
  fileName: string;
  /** Set when not every phone and browser opens this format. */
  convert: ChatConversion | null;
}

/** How to turn an upload into a format that plays everywhere. */
export interface ChatConversion {
  /** The ffmpeg demuxer for the detected content; never guessed from the file. */
  inputFormat: string;
  to: 'm4a' | 'mp4' | 'jpg';
  /** The original can still be stored when it cannot be converted. */
  optional: boolean;
  /** The picture track is already H.264, so only the container changes. */
  copyVideo?: boolean;
}

interface DetectedContent {
  mimeType: string;
  /** Extensions used for this content; the first is the usual one. */
  extensions: string[];
  convert?: ChatConversion;
}

/** Cameras stop a one-minute recording a fraction of a second late. */
const DURATION_TOLERANCE_SECONDS = 0.9;

/**
 * Decides what an upload is from its bytes. The extension and the MIME type the
 * client declares are not compared: phones name the same recording audio/x-m4a,
 * audio/m4a or audio/mp4, and keep "IMG_1.HEIC" for a photo they converted to
 * JPEG. The stored type and extension always come from the content.
 */
export function validateChatUpload(
  upload: ChatUpload,
  type: ChatMessageType,
  declaredDurationSeconds?: number,
): ValidatedChatUpload {
  const { buffer } = upload;
  if (!buffer.length)
    throw new BadRequestException('The chat attachment is empty.');

  let detected: DetectedContent | null;
  let maxBytes: number;
  let durationSeconds: number | null = null;

  if (type === ChatMessageType.IMAGE) {
    maxBytes = CHAT_IMAGE_MAX_BYTES;
    detected = imageType(buffer);
    if (!detected) {
      throw new BadRequestException(
        isHeic(buffer)
          ? 'This HEIC photo could not be converted. Send it as a JPEG.'
          : 'Images must be JPEG, PNG, WebP, GIF, BMP, TIFF, or AVIF files.',
      );
    }
  } else if (type === ChatMessageType.FILE) {
    maxBytes = CHAT_DOCUMENT_MAX_BYTES;
    detected = documentType(buffer, fileExtension(upload.originalname));
    if (!detected) {
      throw new BadRequestException(
        'Documents must be PDF, Word, Excel, PowerPoint, TXT, or CSV files.',
      );
    }
  } else if (type === ChatMessageType.VOICE_NOTE) {
    maxBytes = CHAT_VOICE_MAX_BYTES;
    detected = audioType(buffer);
    if (!detected) {
      throw new BadRequestException(
        'This audio format is not supported. Send M4A, MP3, AAC, AMR, 3GP, WAV, OGG, WebM, FLAC, AIFF, or WMA audio.',
      );
    }
    durationSeconds = declaredDurationSeconds ?? null;
    if (
      durationSeconds !== null &&
      (durationSeconds <= 0 || durationSeconds > CHAT_VOICE_MAX_SECONDS)
    ) {
      throw new BadRequestException(
        'Voice notes must be five minutes or shorter.',
      );
    }
  } else if (type === ChatMessageType.VIDEO) {
    maxBytes = CHAT_VIDEO_MAX_BYTES;
    detected = videoType(buffer);
    if (!detected) {
      throw new BadRequestException(
        'This video format is not supported. Send an MP4, MOV, WebM, 3GP, or AVI video.',
      );
    }
    durationSeconds = isMp4(buffer)
      ? mp4DurationSeconds(buffer)
      : isWebm(buffer)
        ? webmDurationSeconds(buffer)
        : null;
    // An unknown length is measured once the video is converted.
    if (durationSeconds !== null) assertVideoDuration(durationSeconds);
  } else {
    throw new BadRequestException('This message type does not accept a file.');
  }

  if (buffer.length > maxBytes) {
    throw new BadRequestException(
      `This attachment exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`,
    );
  }

  const declaredExtension = fileExtension(upload.originalname);
  const extension = detected.extensions.includes(declaredExtension)
    ? declaredExtension
    : detected.extensions[0];
  return {
    mimeType: detected.mimeType,
    extension,
    sizeBytes: buffer.length,
    durationSeconds,
    fileName: withExtension(upload.originalname, extension),
    convert: detected.convert ?? null,
  };
}

export function assertVideoDuration(seconds: number | null): void {
  if (seconds === null || seconds <= 0) {
    throw new BadRequestException(
      'The length of this video could not be read.',
    );
  }
  if (seconds > CHAT_VIDEO_MAX_SECONDS + DURATION_TOLERANCE_SECONDS) {
    throw new BadRequestException('Videos must be no longer than 60 seconds.');
  }
}

/** "IMG_1.HEIC" with JPEG content becomes "IMG_1.jpg". */
export function withExtension(fileName: string, extension: string): string {
  const base = fileName.split(/[\\/]/).pop() || 'attachment';
  const dot = base.lastIndexOf('.');
  return `${dot > 0 ? base.slice(0, dot) : base}.${extension}`;
}

export function safeChatFileName(value: string): string {
  const baseName = value.split(/[\\/]/).pop() ?? 'attachment';
  return (
    baseName
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .slice(0, 255) || 'attachment'
  );
}

function fileExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function imageType(bytes: Buffer): DetectedContent | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mimeType: 'image/jpeg', extensions: ['jpg', 'jpeg'] };
  }
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return { mimeType: 'image/png', extensions: ['png'] };
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extensions: ['webp'] };
  }
  if (
    bytes.length >= 6 &&
    ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
  ) {
    return { mimeType: 'image/gif', extensions: ['gif'] };
  }
  const toJpeg = (inputFormat: string): ChatConversion => ({
    inputFormat,
    to: 'jpg',
    optional: false,
  });
  if (bytes.toString('ascii', 0, 2) === 'BM') {
    return {
      mimeType: 'image/bmp',
      extensions: ['bmp'],
      convert: toJpeg('bmp_pipe'),
    };
  }
  if (['II*\0', 'MM\0*'].includes(bytes.toString('latin1', 0, 4))) {
    return {
      mimeType: 'image/tiff',
      extensions: ['tiff', 'tif'],
      convert: toJpeg('tiff_pipe'),
    };
  }
  if (isMp4(bytes) && ['avif', 'avis'].includes(brand(bytes))) {
    return {
      mimeType: 'image/avif',
      extensions: ['avif'],
      convert: toJpeg('mov'),
    };
  }
  return null;
}

/** iPhone photos. The app converts them; ffmpeg would only read one tile. */
function isHeic(bytes: Buffer): boolean {
  return (
    isMp4(bytes) &&
    ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(
      brand(bytes),
    )
  );
}

function brand(bytes: Buffer): string {
  return bytes.toString('ascii', 8, 12);
}

const OLE_DOCUMENTS: Record<string, string> = {
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
};
const ZIP_DOCUMENTS = [
  ['docx', 'word/document.xml', 'wordprocessingml.document'],
  ['xlsx', 'xl/workbook.xml', 'spreadsheetml.sheet'],
  ['pptx', 'ppt/presentation.xml', 'presentationml.presentation'],
];

function documentType(
  bytes: Buffer,
  extension: string,
): DetectedContent | null {
  if (bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-') {
    return { mimeType: 'application/pdf', extensions: ['pdf'] };
  }
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
  ) {
    // The older Office formats share one signature; the name tells them apart.
    const kind = extension in OLE_DOCUMENTS ? extension : 'doc';
    return { mimeType: OLE_DOCUMENTS[kind], extensions: [kind] };
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const office = ZIP_DOCUMENTS.find(([, part]) =>
      bytes.includes(Buffer.from(part)),
    );
    return office
      ? {
          mimeType: `application/vnd.openxmlformats-officedocument.${office[2]}`,
          extensions: [office[0]],
        }
      : null;
  }
  if (
    ['txt', 'csv'].includes(extension) &&
    isUtf8(bytes) &&
    !bytes.includes(0)
  ) {
    return {
      mimeType: extension === 'csv' ? 'text/csv' : 'text/plain',
      extensions: [extension],
    };
  }
  return null;
}

/** AAC in an MP4 file is what every phone and browser plays. */
function toM4a(inputFormat: string, optional = false): ChatConversion {
  return { inputFormat, to: 'm4a', optional };
}

const ASF_SIGNATURE = Buffer.from([
  0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
]);

function audioType(bytes: Buffer): DetectedContent | null {
  if (bytes.length < 4) return null;
  const magic = bytes.toString('latin1', 0, 4);
  const form = bytes.toString('latin1', 8, 12);
  if (magic === 'RIFF' && form === 'WAVE') {
    return { mimeType: 'audio/wav', extensions: ['wav'] };
  }
  // iPhones do not play Ogg or WebM.
  if (magic === 'OggS') {
    return {
      mimeType: 'audio/ogg',
      extensions: ['ogg', 'oga', 'opus'],
      convert: toM4a('ogg', true),
    };
  }
  if (magic.startsWith('ID3')) {
    return { mimeType: 'audio/mpeg', extensions: ['mp3'] };
  }
  // Raw AAC starts with the same bits as MP3, but its layer field is always 0.
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return {
      mimeType: 'audio/aac',
      extensions: ['aac'],
      convert: toM4a('aac'),
    };
  }
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    return { mimeType: 'audio/mpeg', extensions: ['mp3'] };
  }
  if (isMp4(bytes)) {
    // 3GP recordings hold AMR, which browsers and iPhones refuse.
    return bytes.includes('mp4a')
      ? { mimeType: 'audio/mp4', extensions: ['m4a', 'mp4'] }
      : {
          mimeType: 'audio/3gpp',
          extensions: ['3gp'],
          convert: toM4a('mov'),
        };
  }
  if (isWebm(bytes)) {
    return {
      mimeType: 'audio/webm',
      extensions: ['webm'],
      convert: toM4a('matroska', true),
    };
  }
  if (magic === '#!AM') {
    return {
      mimeType: 'audio/amr',
      extensions: ['amr'],
      convert: toM4a('amr'),
    };
  }
  if (magic === 'caff') {
    return {
      mimeType: 'audio/x-caf',
      extensions: ['caf'],
      convert: toM4a('caf'),
    };
  }
  if (magic === 'fLaC') {
    return {
      mimeType: 'audio/flac',
      extensions: ['flac'],
      convert: toM4a('flac'),
    };
  }
  if (magic === 'FORM' && ['AIFF', 'AIFC'].includes(form)) {
    return {
      mimeType: 'audio/aiff',
      extensions: ['aiff', 'aif'],
      convert: toM4a('aiff'),
    };
  }
  if (bytes.subarray(0, 8).equals(ASF_SIGNATURE)) {
    return {
      mimeType: 'audio/x-ms-wma',
      extensions: ['wma'],
      convert: toM4a('asf'),
    };
  }
  return null;
}

function videoType(bytes: Buffer): DetectedContent | null {
  if (isMp4(bytes)) {
    const h264 = bytes.includes('avc1');
    const quickTime = brand(bytes) === 'qt  ';
    if (isHeic(bytes) || ['avif', 'M4A '].includes(brand(bytes))) return null;
    return {
      mimeType: quickTime ? 'video/quicktime' : 'video/mp4',
      extensions: quickTime ? ['mov'] : ['mp4', 'm4v', '3gp'],
      ...(h264 && !quickTime
        ? {}
        : {
            convert: {
              inputFormat: 'mov',
              to: 'mp4' as const,
              optional: true,
              copyVideo: h264,
            },
          }),
    };
  }
  if (isWebm(bytes)) {
    return {
      mimeType: 'video/webm',
      extensions: ['webm'],
      convert: { inputFormat: 'matroska', to: 'mp4', optional: true },
    };
  }
  if (
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'AVI '
  ) {
    return {
      mimeType: 'video/x-msvideo',
      extensions: ['avi'],
      convert: { inputFormat: 'avi', to: 'mp4', optional: false },
    };
  }
  return null;
}

function isMp4(bytes: Buffer): boolean {
  return bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
}

function isWebm(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  );
}

function webmDurationSeconds(bytes: Buffer): number | null {
  const segmentId = Buffer.from([0x18, 0x53, 0x80, 0x67]);
  const segmentOffset = bytes.indexOf(segmentId);
  if (segmentOffset < 0) return null;
  const segment = readElement(bytes, segmentOffset);
  if (!segment || segment.id !== 0x18538067) return null;

  const segmentEnd = segment.unknownSize
    ? bytes.length
    : Math.min(segment.end, bytes.length);
  let offset = segment.dataStart;
  while (offset < segmentEnd) {
    const element = readElement(bytes, offset);
    if (!element || element.end <= offset) return null;
    if (element.id === 0x1549a966) {
      return durationFromInfo(bytes, element.dataStart, element.end);
    }
    offset = element.unknownSize ? segmentEnd : element.end;
  }
  return null;
}

function durationFromInfo(
  bytes: Buffer,
  start: number,
  end: number,
): number | null {
  let timecodeScale = 1_000_000;
  let durationValue: number | null = null;
  let offset = start;
  while (offset < end) {
    const element = readElement(bytes, offset);
    if (!element || element.unknownSize || element.end > end) return null;
    if (element.id === 0x2ad7b1) {
      const integer = readUnsignedInteger(
        bytes,
        element.dataStart,
        element.end - element.dataStart,
      );
      if (integer === null || integer <= 0) return null;
      timecodeScale = integer;
    } else if (element.id === 0x4489) {
      const length = element.end - element.dataStart;
      if (length === 4) durationValue = bytes.readFloatBE(element.dataStart);
      if (length === 8) durationValue = bytes.readDoubleBE(element.dataStart);
    }
    offset = element.end;
  }
  if (
    durationValue === null ||
    !Number.isFinite(durationValue) ||
    durationValue <= 0
  ) {
    return null;
  }
  return (durationValue * timecodeScale) / 1_000_000_000;
}

interface EbmlElement {
  id: number;
  dataStart: number;
  end: number;
  unknownSize: boolean;
}

function readElement(bytes: Buffer, offset: number): EbmlElement | null {
  const id = readVint(bytes, offset, true);
  if (!id) return null;
  const size = readVint(bytes, offset + id.length, false);
  if (!size) return null;
  const dataStart = offset + id.length + size.length;
  if (size.unknown) {
    return {
      id: Number(id.value),
      dataStart,
      end: bytes.length,
      unknownSize: true,
    };
  }
  if (size.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const end = dataStart + Number(size.value);
  if (end > bytes.length) return null;
  return { id: Number(id.value), dataStart, end, unknownSize: false };
}

function readVint(
  bytes: Buffer,
  offset: number,
  isId: boolean,
): { value: bigint; length: number; unknown: boolean } | null {
  if (offset >= bytes.length || bytes[offset] === 0) return null;
  const first = bytes[offset];
  let marker = 0x80;
  let length = 1;
  while ((first & marker) === 0) {
    marker >>= 1;
    length += 1;
    if (length > (isId ? 4 : 8)) return null;
  }
  if (offset + length > bytes.length) return null;
  let value = BigInt(isId ? first : first & (marker - 1));
  for (let index = 1; index < length; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]);
  }
  const unknown = !isId && value === (1n << BigInt(7 * length)) - 1n;
  return { value, length, unknown };
}

function readUnsignedInteger(
  bytes: Buffer,
  offset: number,
  length: number,
): number | null {
  if (length < 1 || length > 8) return null;
  let value = 0n;
  for (let index = offset; index < offset + length; index += 1) {
    value = (value << 8n) | BigInt(bytes[index]);
  }
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}
