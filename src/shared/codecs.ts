import type { ContainerFormat, QualityPreset } from './types';

export interface QualityPresetConfig {
  label: string;
  description: string;
  maxWidth: number;
  maxHeight: number;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  approxMbPerMin: number;
}

export const QUALITY_PRESETS: Record<QualityPreset, QualityPresetConfig> = {
  compact: {
    label: 'Лёгкое (720p)',
    description: 'Для\u00A0длинных звонков и\u00A0отправки в\u00A0чат',
    maxWidth: 1280,
    maxHeight: 720,
    videoBitsPerSecond: 650_000,
    audioBitsPerSecond: 64_000,
    approxMbPerMin: 5,
  },
  standard: {
    label: 'Оптимальное (1080p)',
    description: 'Чёткий текст на\u00A0экране и\u00A0малый вес',
    maxWidth: 1920,
    maxHeight: 1080,
    videoBitsPerSecond: 1_250_000,
    audioBitsPerSecond: 80_000,
    approxMbPerMin: 10,
  },
  high: {
    label: 'Чёткое (1080p+)',
    description: 'Для\u00A0показа дизайна и\u00A0мелких деталей',
    maxWidth: 1920,
    maxHeight: 1080,
    videoBitsPerSecond: 2_400_000,
    audioBitsPerSecond: 128_000,
    approxMbPerMin: 19,
  },
};

interface MimeCandidate {
  mimeType: string;
  extension: ContainerFormat;
  codecLabel: string;
}

const MP4_CANDIDATES: MimeCandidate[] = [
  {
    mimeType: 'video/mp4;codecs=avc1.640028,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'MP4 (H.264 High + AAC)',
  },
  {
    mimeType: 'video/mp4;codecs=avc1.4D4028,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'MP4 (H.264 Main + AAC)',
  },
  {
    mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'MP4 (H.264 + AAC)',
  },
  {
    mimeType: 'video/mp4;codecs=avc1,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'MP4 (H.264 + AAC)',
  },
  {
    mimeType: 'video/mp4',
    extension: 'mp4',
    codecLabel: 'MP4',
  },
];

const WEBM_CANDIDATES: MimeCandidate[] = [
  {
    mimeType: 'video/webm;codecs=vp9,opus',
    extension: 'webm',
    codecLabel: 'WebM (VP9 + Opus)',
  },
  {
    mimeType: 'video/webm;codecs=h264,opus',
    extension: 'webm',
    codecLabel: 'WebM (H.264 + Opus)',
  },
  {
    mimeType: 'video/webm;codecs=vp8,opus',
    extension: 'webm',
    codecLabel: 'WebM (VP8 + Opus)',
  },
  {
    mimeType: 'video/webm',
    extension: 'webm',
    codecLabel: 'WebM',
  },
];

function isMimeSupported(mimeType: string): boolean {
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof MediaRecorder.isTypeSupported !== 'function'
  ) {
    return false;
  }
  try {
    return MediaRecorder.isTypeSupported(mimeType);
  } catch {
    return false;
  }
}

export function selectBestMimeType(preferred: ContainerFormat): {
  mimeType: string;
  extension: ContainerFormat;
  codecLabel: string;
} {
  const orderedCandidates =
    preferred === 'mp4'
      ? [...MP4_CANDIDATES, ...WEBM_CANDIDATES]
      : WEBM_CANDIDATES;

  for (const candidate of orderedCandidates) {
    if (isMimeSupported(candidate.mimeType)) {
      return { ...candidate };
    }
  }

  return {
    mimeType: 'video/webm',
    extension: 'webm',
    codecLabel: 'WebM',
  };
}

export function getSupportedFormats(): { mp4: boolean; webm: boolean } {
  return {
    mp4: MP4_CANDIDATES.some((candidate) => isMimeSupported(candidate.mimeType)),
    webm: WEBM_CANDIDATES.some((candidate) => isMimeSupported(candidate.mimeType)),
  };
}
