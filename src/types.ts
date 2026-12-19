export type Platform = 'youtube' | 'facebook' | 'tiktok' | 'instagram';
export type PlatformFilter = 'auto' | Platform;
export type FormatMode = 'video' | 'audio';

export interface VideoFormatOption {
  id: string;
  label: string;
  resolution: string;
  ext: string;
  mode: FormatMode;
  filesizeBytes: number | null;
  fps: number | null;
  vcodec: string | null;
  acodec: string | null;
  hasAudio: boolean;
  needsMerge: boolean;
  qualitySelector: string;
  bitrate?: string;
  directUrl?: string | null;
}

export interface AnalyzedVideo {
  id: string;
  platform: Platform;
  title: string;
  uploader: string;
  uploaderUrl: string | null;
  durationSeconds: number | null;
  durationFormatted: string;
  viewCount: number | null;
  thumbnailUrl: string | null;
  webpageUrl: string;
  videoFormats: VideoFormatOption[];
  audioFormats: VideoFormatOption[];
  streamBlockedByPlatform?: boolean;
  blockReason?: string;
}

export interface DownloadHistoryItem {
  id: string;
  platform: Platform;
  title: string;
  uploader: string;
  webpageUrl: string;
  thumbnailUrl: string | null;
  formatLabel: string;
  mode: FormatMode;
  timestamp: number;
}

export interface YouTubeSearchResult {
  id: string;
  title: string;
  channel: string;
  duration: string;
  views: string | null;
  published: string | null;
  thumbnailUrl: string;
  webpageUrl: string;
}
