import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import express from 'express';
import type { Express, Request, Response } from 'express';
import type {
  AnalyzedVideo,
  Platform,
  VideoFormatOption,
  YouTubeSearchResult,
} from '../src/types.ts';

const execFileAsync = promisify(execFile);

const YTDLP_FILENAME = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const YTDLP_TMP_PATH = path.resolve(os.tmpdir(), YTDLP_FILENAME);
const FFMPEG_TMP_PATH = path.resolve(
  os.tmpdir(),
  process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
);
const DOWNLOAD_CACHE_DIR = path.resolve(os.tmpdir(), 'adrtube-dl-cache');
const DOWNLOAD_CACHE_TTL_MS = 15 * 60 * 1000;

interface CachedMediaResult {
  cacheDir: string;
  filePath: string;
  actualExt: string;
  size: number;
  etag: string;
}

const pendingExtractions = new Map<string, Promise<CachedMediaResult>>();
let ffmpegInstallPromise: Promise<string | undefined> | null = null;

function detectFfmpegPath(): string | undefined {
  if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
  if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  if (fs.existsSync(FFMPEG_TMP_PATH)) return FFMPEG_TMP_PATH;
  return undefined;
}

function canProvideFfmpeg(): boolean {
  return Boolean(detectFfmpegPath()) || (process.platform === 'linux' && process.arch === 'x64');
}

async function ensureFfmpegBinary(): Promise<string | undefined> {
  const existing = detectFfmpegPath();
  if (existing) {
    if (existing === FFMPEG_TMP_PATH && process.platform !== 'win32') {
      try {
        fs.accessSync(FFMPEG_TMP_PATH, fs.constants.X_OK);
      } catch {
        fs.chmodSync(FFMPEG_TMP_PATH, 0o755);
      }
    }
    return existing;
  }

  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return undefined;
  }

  if (!ffmpegInstallPromise) {
    ffmpegInstallPromise = (async () => {
      const url =
        'https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-x64.gz';
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(25000) });
      if (!response.ok || !response.body) {
        return undefined;
      }

      const tmpDownload = `${FFMPEG_TMP_PATH}.${crypto.randomUUID()}`;
      try {
        const bodyStream = Readable.fromWeb(
          response.body as unknown as import('node:stream/web').ReadableStream
        );
        await pipeline(bodyStream, createGunzip(), fs.createWriteStream(tmpDownload, { mode: 0o755 }));
        fs.chmodSync(tmpDownload, 0o755);
        fs.renameSync(tmpDownload, FFMPEG_TMP_PATH);
        return FFMPEG_TMP_PATH;
      } catch {
        if (fs.existsSync(tmpDownload)) {
          fs.rmSync(tmpDownload, { force: true });
        }
        return undefined;
      }
    })().finally(() => {
      ffmpegInstallPromise = null;
    });
  }

  return ffmpegInstallPromise;
}

const ALLOWED_VIDEO_HOSTS = new Map<string, Platform>([
  ['youtube.com', 'youtube'],
  ['www.youtube.com', 'youtube'],
  ['m.youtube.com', 'youtube'],
  ['music.youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['www.youtu.be', 'youtube'],
  ['facebook.com', 'facebook'],
  ['www.facebook.com', 'facebook'],
  ['m.facebook.com', 'facebook'],
  ['mbasic.facebook.com', 'facebook'],
  ['web.facebook.com', 'facebook'],
  ['fb.watch', 'facebook'],
  ['www.fb.watch', 'facebook'],
  ['fb.com', 'facebook'],
  ['www.fb.com', 'facebook'],
  ['tiktok.com', 'tiktok'],
  ['www.tiktok.com', 'tiktok'],
  ['m.tiktok.com', 'tiktok'],
  ['vm.tiktok.com', 'tiktok'],
  ['vt.tiktok.com', 'tiktok'],
  ['instagram.com', 'instagram'],
  ['www.instagram.com', 'instagram'],
  ['m.instagram.com', 'instagram'],
  ['instagr.am', 'instagram'],
  ['www.instagr.am', 'instagram'],
]);

let ytDlpInstallPromise: Promise<string> | null = null;

function hasPython3(): boolean {
  return fs.existsSync('/usr/bin/python3') || fs.existsSync('/usr/local/bin/python3');
}

async function ensureYtDlpBinary(): Promise<string> {
  const isWindows = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const useStandaloneLinux = !isWindows && !isMac && (Boolean(process.env.VERCEL) || !hasPython3());
  const bundledPath = path.resolve(
    process.cwd(),
    `node_modules/youtube-dl-exec/bin/${YTDLP_FILENAME}`
  );
  if (!useStandaloneLinux && fs.existsSync(bundledPath)) {
    return bundledPath;
  }

  if (fs.existsSync(YTDLP_TMP_PATH)) {
    if (!isWindows) {
      try {
        fs.accessSync(YTDLP_TMP_PATH, fs.constants.X_OK);
      } catch {
        fs.chmodSync(YTDLP_TMP_PATH, 0o755);
      }
    }
    return YTDLP_TMP_PATH;
  }

  if (!ytDlpInstallPromise) {
    ytDlpInstallPromise = (async () => {
      const downloadUrl = isWindows
        ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
        : isMac
          ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'
          : useStandaloneLinux
            ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux'
            : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

      const response = await fetch(downloadUrl, { redirect: 'follow' });
      if (!response.ok) {
        throw new Error(`Falha ao preparar o motor de extração (${response.status}).`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const tmpDownload = `${YTDLP_TMP_PATH}.${crypto.randomUUID()}`;
      fs.writeFileSync(tmpDownload, buffer, { mode: 0o755 });
      fs.renameSync(tmpDownload, YTDLP_TMP_PATH);
      if (!isWindows) {
        fs.chmodSync(YTDLP_TMP_PATH, 0o755);
      }
      return YTDLP_TMP_PATH;
    })().finally(() => {
      ytDlpInstallPromise = null;
    });
  }

  return ytDlpInstallPromise;
}

function validateAndClassifyUrl(rawUrl: unknown): { url: string; platform: Platform } {
  if (typeof rawUrl !== 'string') {
    throw new Error('Informe uma URL válida do YouTube, Facebook, TikTok ou Instagram.');
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('A URL informada é inválida ou excede o limite permitido.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Formato de URL inválido. Cole o link completo iniciando com https://');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Apenas links HTTP ou HTTPS são aceitos.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Links com credenciais incorporadas não são permitidos.');
  }

  const hostname = parsed.hostname.toLowerCase();
  const platform = ALLOWED_VIDEO_HOSTS.get(hostname);
  if (!platform) {
    throw new Error(
      'Domínio não suportado. Utilize links públicos do YouTube (youtube.com, youtu.be), Facebook (facebook.com, fb.watch), TikTok (tiktok.com) ou Instagram (instagram.com).'
    );
  }

  return { url: parsed.toString(), platform };
}

function getExtractorEnvArgs(): {
  args: string[];
  hasCookies: boolean;
  cleanup: () => void;
} {
  const args: string[] = [];
  let hasCookies = false;
  let tmpCookiesPath: string | null = null;

  const cookiesPath = process.env.YT_DLP_COOKIES_PATH?.trim();
  const rawCookies = process.env.YT_DLP_COOKIES?.trim();

  if (cookiesPath && fs.existsSync(cookiesPath)) {
    tmpCookiesPath = path.resolve(os.tmpdir(), `adrtube-cookies-${crypto.randomUUID()}.txt`);
    fs.copyFileSync(cookiesPath, tmpCookiesPath);
    fs.chmodSync(tmpCookiesPath, 0o600);
    args.push('--cookies', tmpCookiesPath);
    hasCookies = true;
  } else if (rawCookies) {
    const normalizedCookies = (
      !rawCookies.includes('\n') && rawCookies.includes('\\n')
        ? rawCookies.replace(/\\n/g, '\n')
        : rawCookies
    ).replace(/\r\n/g, '\n');
    tmpCookiesPath = path.resolve(os.tmpdir(), `adrtube-cookies-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(tmpCookiesPath, `${normalizedCookies}\n`, { mode: 0o600 });
    args.push('--cookies', tmpCookiesPath);
    hasCookies = true;
  }

  const proxyUrl = process.env.YT_DLP_PROXY?.trim();
  if (proxyUrl && /^(https?|socks5h?):\/\//i.test(proxyUrl)) {
    args.push('--proxy', proxyUrl);
  }

  const cleanup = () => {
    if (tmpCookiesPath && fs.existsSync(tmpCookiesPath)) {
      try {
        fs.rmSync(tmpCookiesPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  };

  return { args, hasCookies, cleanup };
}

function isAllowedMediaCdnHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h.endsWith('.fbcdn.net') ||
    h.endsWith('.fbsbx.com') ||
    h.endsWith('.tiktokcdn.com') ||
    h.endsWith('.tiktokcdn-us.com') ||
    h.endsWith('.tiktokv.com') ||
    h === 'www.tikwm.com' ||
    h.endsWith('.tikwm.com') ||
    h.endsWith('.cdninstagram.com') ||
    h === 'scontent.cdninstagram.com'
  );
}

function isAllowedThumbnailHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    isAllowedMediaCdnHost(h) ||
    h === 'i.ytimg.com' ||
    h === 'i9.ytimg.com' ||
    h === 'img.youtube.com' ||
    h.endsWith('.ytimg.com')
  );
}

function isSafeDirectCdnUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    return isAllowedMediaCdnHost(parsed.hostname) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return '0:00';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function sanitizeFilename(name: string, ext: string): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _.-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const base = cleaned || 'AdrTube_Video';
  return `${base}.${ext}`;
}

interface RawYtDlpFormat {
  format_id?: string;
  ext?: string;
  protocol?: string;
  url?: string;
  width?: number;
  height?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  filesize?: number;
  filesize_approx?: number;
  tbr?: number;
  abr?: number;
  format_note?: string;
}

interface RawYtDlpInfo {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  uploader_url?: string;
  channel_url?: string;
  duration?: number;
  view_count?: number;
  thumbnail?: string;
  webpage_url?: string;
  formats?: RawYtDlpFormat[];
}

function buildCuratedFormats(
  info: RawYtDlpInfo,
  platform: Platform,
  hasFfmpeg: boolean
): {
  videoFormats: VideoFormatOption[];
  audioFormats: VideoFormatOption[];
} {
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];
  const duration = info.duration ?? 0;
  const estimateSize = (kbps: number) =>
    duration > 0 ? Math.round((kbps * 1000 * duration) / 8) : null;

  const bestAudioStream = rawFormats
    .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
    .sort((a, b) => (b.abr ?? 0) - (a.abr ?? 0))[0];

  const bestAudioBytes =
    bestAudioStream?.filesize ??
    bestAudioStream?.filesize_approx ??
    (bestAudioStream?.abr ? estimateSize(bestAudioStream.abr) : estimateSize(128)) ??
    0;

  const videoFormats: VideoFormatOption[] = [];
  const seenKeys = new Set<string>();

  const videoCandidates = rawFormats
    .filter((f) => {
      if (!f.format_id) return false;
      if (f.vcodec === 'none') return false;
      if (!hasFfmpeg && f.acodec === 'none') return false;
      if (f.vcodec) return true;
      return f.ext === 'mp4' || f.format_id === 'hd' || f.format_id === 'sd';
    })
    .sort((a, b) => {
      // Prefer non-watermarked streams on TikTok
      const aWatermark = a.format_note === 'watermarked' || a.format_id === 'download' ? 1 : 0;
      const bWatermark = b.format_note === 'watermarked' || b.format_id === 'download' ? 1 : 0;
      if (aWatermark !== bWatermark) return aWatermark - bWatermark;

      const hDiff = (b.height ?? 0) - (a.height ?? 0);
      if (hDiff !== 0) return hDiff;

      const aIsHls = a.protocol === 'm3u8' || a.protocol === 'm3u8_native' ? 1 : 0;
      const bIsHls = b.protocol === 'm3u8' || b.protocol === 'm3u8_native' ? 1 : 0;
      if (aIsHls !== bIsHls) return aIsHls - bIsHls;

      const aIsH264 = a.vcodec?.includes('h264') || a.vcodec?.includes('avc') ? 1 : 0;
      const bIsH264 = b.vcodec?.includes('h264') || b.vcodec?.includes('avc') ? 1 : 0;
      if (bIsH264 !== aIsH264) return bIsH264 - aIsH264;

      const aIsHd = a.format_id === 'hd' ? 1 : 0;
      const bIsHd = b.format_id === 'hd' ? 1 : 0;
      if (bIsHd !== aIsHd) return bIsHd - aIsHd;

      return (b.tbr ?? 0) - (a.tbr ?? 0);
    });

  for (const f of videoCandidates) {
    const height = f.height ?? 0;
    const formatId = String(f.format_id);

    if (platform === 'facebook' && (formatId === 'hd' || formatId === 'sd' || height === 0)) {
      const key = `fb-${height > 0 ? height : formatId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const isHd = formatId === 'hd' || height >= 720;
      const hasAudio = f.acodec !== 'none';
      const baseBytes =
        f.filesize ?? f.filesize_approx ?? (f.tbr ? estimateSize(f.tbr) : null);

      videoFormats.push({
        id: formatId,
        label: isHd ? 'Alta Definição (HD)' : 'Definição Padrão (SD)',
        resolution: height > 0 ? `${height}p` : isHd ? 'HD' : 'SD',
        ext: 'mp4',
        mode: 'video',
        filesizeBytes: baseBytes,
        fps: f.fps ? Math.round(f.fps) : null,
        vcodec: f.vcodec ?? 'h264',
        acodec: f.acodec ?? 'aac',
        hasAudio,
        needsMerge: !hasAudio,
        qualitySelector: hasAudio ? formatId : `${formatId}+bestaudio/best`,
        directUrl: hasAudio ? isSafeDirectCdnUrl(f.url) : null,
      });
      continue;
    }

    if (platform === 'tiktok') {
      const isWatermark = f.format_note === 'watermarked' || formatId === 'download';
      const codecTag = f.vcodec?.includes('265') || f.vcodec?.includes('hevc') ? 'HEVC' : 'H.264';
      const resLabel = height > 0 ? `${height}p` : 'Original';
      const dedupeKey = `tt-${resLabel}-${isWatermark ? 'wm' : 'clean'}`;
      if (seenKeys.has(dedupeKey)) continue;
      if (videoFormats.length >= 5) break;
      seenKeys.add(dedupeKey);

      const hasAudio = f.acodec !== 'none';
      const baseBytes =
        f.filesize ?? f.filesize_approx ?? (f.tbr ? estimateSize(f.tbr) : null);

      videoFormats.push({
        id: formatId,
        label: isWatermark
          ? `MP4 com marca d'água`
          : `${resLabel} Sem marca d'água (${codecTag})`,
        resolution: resLabel,
        ext: 'mp4',
        mode: 'video',
        filesizeBytes: baseBytes,
        fps: f.fps ? Math.round(f.fps) : null,
        vcodec: f.vcodec ?? 'h264',
        acodec: f.acodec ?? 'aac',
        hasAudio,
        needsMerge: !hasAudio,
        qualitySelector: formatId,
        directUrl: hasAudio ? isSafeDirectCdnUrl(f.url) : null,
      });
      continue;
    }

    if (height < 144 && formatId !== '0') continue;
    const key = `vid-${height}`;
    if (seenKeys.has(key)) continue;
    if (videoFormats.length >= 6) break;
    seenKeys.add(key);

    const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
    const resText = height > 0 ? `${height}p` : 'Original';
    const qualityTag =
      height >= 2160
        ? '4K'
        : height >= 1440
          ? '2K'
          : height >= 1080
            ? 'Full HD'
            : height >= 720
              ? 'HD'
              : height > 0
                ? 'SD'
                : 'MP4';

    const videoTrackBytes =
      f.filesize ?? f.filesize_approx ?? (f.tbr ? estimateSize(f.tbr) : null);
    const totalEstimatedBytes =
      videoTrackBytes !== null
        ? videoTrackBytes + (!hasAudio ? bestAudioBytes : 0)
        : null;

    videoFormats.push({
      id: `mp4-${formatId}`,
      label: height > 0 ? `${height}p ${qualityTag}` : 'Vídeo Original (MP4)',
      resolution: resText,
      ext: 'mp4',
      mode: 'video',
      filesizeBytes: totalEstimatedBytes,
      fps: f.fps ? Math.round(f.fps) : null,
      vcodec: f.vcodec ?? null,
      acodec: f.acodec ?? null,
      hasAudio,
      needsMerge: !hasAudio,
      qualitySelector: hasAudio
        ? formatId
        : hasFfmpeg
          ? `${formatId}+bestaudio/best`
          : 'best[ext=mp4]/best',
      directUrl: hasAudio ? isSafeDirectCdnUrl(f.url) : null,
    });
  }

  if (videoFormats.length === 0) {
    videoFormats.push({
      id: 'best-mp4',
      label: 'Melhor Qualidade Disponível',
      resolution: 'Auto',
      ext: 'mp4',
      mode: 'video',
      filesizeBytes: null,
      fps: null,
      vcodec: null,
      acodec: null,
      hasAudio: true,
      needsMerge: hasFfmpeg,
      qualitySelector: hasFfmpeg ? 'bestvideo+bestaudio/best' : 'best[ext=mp4]/best',
    });
  }

  const audioFormats: VideoFormatOption[] = hasFfmpeg
    ? [
        {
          id: 'mp3-320',
          label: 'MP3 Alta Qualidade',
          resolution: '320 kbps',
          ext: 'mp3',
          mode: 'audio',
          filesizeBytes: estimateSize(320),
          fps: null,
          vcodec: null,
          acodec: 'mp3',
          hasAudio: true,
          needsMerge: true,
          qualitySelector: 'bestaudio/best',
          bitrate: '320',
        },
        {
          id: 'mp3-192',
          label: 'MP3 Padrão',
          resolution: '192 kbps',
          ext: 'mp3',
          mode: 'audio',
          filesizeBytes: estimateSize(192),
          fps: null,
          vcodec: null,
          acodec: 'mp3',
          hasAudio: true,
          needsMerge: true,
          qualitySelector: 'bestaudio/best',
          bitrate: '192',
        },
        {
          id: 'm4a-original',
          label: 'Áudio Original (M4A)',
          resolution: bestAudioStream?.abr ? `${Math.round(bestAudioStream.abr)} kbps` : 'AAC',
          ext: 'm4a',
          mode: 'audio',
          filesizeBytes:
            bestAudioStream?.filesize ?? bestAudioStream?.filesize_approx ?? estimateSize(128),
          fps: null,
          vcodec: null,
          acodec: bestAudioStream?.acodec ?? 'aac',
          hasAudio: true,
          needsMerge: false,
          qualitySelector: 'bestaudio[ext=m4a]/bestaudio/best',
        },
      ]
    : [
        {
          id: 'm4a-original',
          label: 'Áudio Original (M4A)',
          resolution: bestAudioStream?.abr ? `${Math.round(bestAudioStream.abr)} kbps` : 'AAC',
          ext: 'm4a',
          mode: 'audio',
          filesizeBytes:
            bestAudioStream?.filesize ?? bestAudioStream?.filesize_approx ?? estimateSize(128),
          fps: null,
          vcodec: null,
          acodec: bestAudioStream?.acodec ?? 'aac',
          hasAudio: true,
          needsMerge: false,
          qualitySelector: 'bestaudio[ext=m4a]/bestaudio/best',
        },
      ];

  return { videoFormats, audioFormats };
}

async function fetchTikTokViaTikwm(url: string): Promise<AnalyzedVideo | null> {
  try {
    const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`;
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      code?: number;
      data?: {
        id?: string;
        title?: string;
        duration?: number;
        cover?: string;
        play?: string;
        hdplay?: string;
        wmplay?: string;
        music?: string;
        size?: number;
        hd_size?: number;
        wm_size?: number;
        play_count?: number;
        author?: { nickname?: string; unique_id?: string };
      };
    };

    const data = json.data;
    if (json.code !== 0 || !data || (!data.play && !data.hdplay)) return null;

    const videoFormats: VideoFormatOption[] = [];
    if (data.hdplay) {
      videoFormats.push({
        id: 'tikwm-hd',
        label: "HD Sem marca d'água",
        resolution: 'HD',
        ext: 'mp4',
        mode: 'video',
        filesizeBytes: data.hd_size ?? null,
        fps: null,
        vcodec: 'h264',
        acodec: 'aac',
        hasAudio: true,
        needsMerge: false,
        qualitySelector: 'best',
        directUrl: data.hdplay,
      });
    }
    if (data.play) {
      videoFormats.push({
        id: 'tikwm-sd',
        label: "Padrão Sem marca d'água",
        resolution: 'SD',
        ext: 'mp4',
        mode: 'video',
        filesizeBytes: data.size ?? null,
        fps: null,
        vcodec: 'h264',
        acodec: 'aac',
        hasAudio: true,
        needsMerge: false,
        qualitySelector: 'best',
        directUrl: data.play,
      });
    }
    if (data.wmplay) {
      videoFormats.push({
        id: 'tikwm-wm',
        label: "MP4 Com marca d'água",
        resolution: 'SD',
        ext: 'mp4',
        mode: 'video',
        filesizeBytes: data.wm_size ?? null,
        fps: null,
        vcodec: 'h264',
        acodec: 'aac',
        hasAudio: true,
        needsMerge: false,
        qualitySelector: 'download',
        directUrl: data.wmplay,
      });
    }

    const audioFormats: VideoFormatOption[] = data.music
      ? [
          {
            id: 'tikwm-mp3',
            label: 'Áudio Original (MP3)',
            resolution: '128 kbps',
            ext: 'mp3',
            mode: 'audio',
            filesizeBytes: null,
            fps: null,
            vcodec: null,
            acodec: 'mp3',
            hasAudio: true,
            needsMerge: false,
            qualitySelector: 'bestaudio',
            directUrl: data.music,
          },
        ]
      : [];

    const authorHandle = data.author?.unique_id || data.author?.nickname || 'TikTok';

    return {
      id: data.id || crypto.randomUUID(),
      platform: 'tiktok',
      title: data.title || 'Vídeo do TikTok',
      uploader: authorHandle,
      uploaderUrl: data.author?.unique_id
        ? `https://www.tiktok.com/@${data.author.unique_id}`
        : null,
      durationSeconds: typeof data.duration === 'number' ? data.duration : null,
      durationFormatted: formatDuration(data.duration),
      viewCount: typeof data.play_count === 'number' ? data.play_count : null,
      thumbnailUrl: data.cover || null,
      webpageUrl: url,
      videoFormats,
      audioFormats,
    };
  } catch {
    return null;
  }
}

function extractInstagramShortcode(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    const match = parsed.pathname.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`) as string;
  } catch {
    return raw.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  }
}

async function fetchInstagramEmbedFallback(url: string): Promise<AnalyzedVideo | null> {
  const shortcode = extractInstagramShortcode(url);
  if (!shortcode) return null;

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  };

  try {
    const embedUrl = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
    const res = await fetch(embedUrl, {
      headers,
      signal: AbortSignal.timeout(10000),
    });

    if (res.ok) {
      const html = await res.text();
      const ogVideoMatch = html.match(/<meta\s+property="og:video"\s+content="([^"]+)"/i);
      const jsonVideoMatch = html.match(/"video_url":"([^"]+)"/);

      const rawVideoUrl = ogVideoMatch?.[1]
        ? ogVideoMatch[1].replace(/&amp;/g, '&')
        : jsonVideoMatch?.[1]
          ? unescapeJsonString(jsonVideoMatch[1])
          : null;

      if (rawVideoUrl && rawVideoUrl.startsWith('https://')) {
        const thumbMatch =
          html.match(/"thumbnail_src":"([^"]+)"/) ||
          html.match(/"display_url":"([^"]+)"/) ||
          html.match(/<img[^>]+class="EmbeddedMediaImage"[^>]+src="([^"]+)"/i);
        const ownerMatch =
          html.match(/"username":"([^"]+)"/) ||
          html.match(/class="UsernameText"[^>]*>([^<]+)</i);
        const captionMatch = html.match(/"caption":"([^"]{1,180})"/);

        const rawThumb = thumbMatch?.[1] ? unescapeJsonString(thumbMatch[1]) : null;
        const uploader = ownerMatch?.[1]?.trim() || 'Instagram';
        const title = captionMatch?.[1]
          ? unescapeJsonString(captionMatch[1])
          : `Reel de ${uploader}`;

        return {
          id: shortcode,
          platform: 'instagram',
          title,
          uploader,
          uploaderUrl:
            uploader !== 'Instagram' ? `https://www.instagram.com/${uploader}/` : null,
          durationSeconds: null,
          durationFormatted: '0:00',
          viewCount: null,
          thumbnailUrl: rawThumb?.startsWith('https://') ? rawThumb : null,
          webpageUrl: url,
          videoFormats: [
            {
              id: 'ig-mp4',
              label: 'Vídeo Original (MP4)',
              resolution: 'HD',
              ext: 'mp4',
              mode: 'video',
              filesizeBytes: null,
              fps: null,
              vcodec: 'h264',
              acodec: 'aac',
              hasAudio: true,
              needsMerge: false,
              qualitySelector: 'best',
              directUrl: isSafeDirectCdnUrl(rawVideoUrl),
            },
          ],
          audioFormats: [],
        };
      }
    }
  } catch {
    // Fall through to GraphQL check
  }

  // Secondary fallback via public Instagram web GraphQL query
  try {
    const variables = JSON.stringify({
      shortcode,
      child_comment_count: 0,
      fetch_comment_count: 0,
      parent_comment_count: 0,
      has_threaded_comments: false,
    });
    const gqlUrl = `https://www.instagram.com/graphql/query?doc_id=8845758582119845&variables=${encodeURIComponent(variables)}`;
    const gqlRes = await fetch(gqlUrl, {
      headers: {
        'User-Agent': headers['User-Agent'],
        'X-IG-App-ID': '936619743392459',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (gqlRes.ok) {
      const gqlData = (await gqlRes.json()) as {
        data?: {
          xdt_shortcode_media?: {
            is_video?: boolean;
            video_url?: string;
            display_url?: string;
            video_duration?: number;
            owner?: { username?: string };
            edge_media_to_caption?: { edges?: Array<{ node?: { text?: string } }> };
          };
        };
      };
      const media = gqlData.data?.xdt_shortcode_media;
      if (media?.is_video && media.video_url) {
        const uploader = media.owner?.username || 'Instagram';
        const caption = media.edge_media_to_caption?.edges?.[0]?.node?.text;
        return {
          id: shortcode,
          platform: 'instagram',
          title: caption ? caption.slice(0, 140) : `Vídeo de ${uploader}`,
          uploader,
          uploaderUrl:
            uploader !== 'Instagram' ? `https://www.instagram.com/${uploader}/` : null,
          durationSeconds: typeof media.video_duration === 'number' ? media.video_duration : null,
          durationFormatted: formatDuration(media.video_duration),
          viewCount: null,
          thumbnailUrl: media.display_url || null,
          webpageUrl: url,
          videoFormats: [
            {
              id: 'ig-gql-mp4',
              label: 'Vídeo Original (MP4)',
              resolution: 'HD',
              ext: 'mp4',
              mode: 'video',
              filesizeBytes: null,
              fps: null,
              vcodec: 'h264',
              acodec: 'aac',
              hasAudio: true,
              needsMerge: false,
              qualitySelector: 'best',
              directUrl: isSafeDirectCdnUrl(media.video_url),
            },
          ],
          audioFormats: [],
        };
      }
    }
  } catch {
    // Ignore GraphQL failure
  }

  return null;
}

async function fetchYouTubeOEmbedFallback(
  url: string,
  hasCookies: boolean
): Promise<AnalyzedVideo | null> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
    const res = await fetch(oembedUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      title?: string;
      author_name?: string;
      author_url?: string;
      thumbnail_url?: string;
    };

    const blockReason = hasCookies
      ? 'O YouTube solicitou uma nova verificação para os cookies atuais em YT_DLP_COOKIES. Exporte um cookies.txt atualizado de uma janela anônima logada no YouTube e atualize a variável YT_DLP_COOKIES nas configurações do servidor.'
      : 'Este servidor em nuvem ainda não possui cookies autenticados configurados para o YouTube. Cole o conteúdo do seu cookies.txt na variável de ambiente YT_DLP_COOKIES (na Vercel ou .env) para liberar os downloads de vídeo e áudio do YouTube.';

    return {
      id: crypto.randomUUID(),
      platform: 'youtube',
      title: data.title || 'Vídeo do YouTube',
      uploader: data.author_name || 'YouTube',
      uploaderUrl: data.author_url || null,
      durationSeconds: null,
      durationFormatted: '0:00',
      viewCount: null,
      thumbnailUrl: data.thumbnail_url || null,
      webpageUrl: url,
      videoFormats: [],
      audioFormats: [],
      streamBlockedByPlatform: true,
      blockReason,
    };
  } catch {
    return null;
  }
}

async function enrichDirectFormatSizes(formats: VideoFormatOption[]) {
  await Promise.all(
    formats.map(async (fmt) => {
      if (fmt.filesizeBytes === null && fmt.directUrl) {
        try {
          const headRes = await fetch(fmt.directUrl, {
            method: 'HEAD',
            signal: AbortSignal.timeout(2500),
          });
          const len = Number(headRes.headers.get('content-length'));
          if (Number.isFinite(len) && len > 0) {
            fmt.filesizeBytes = len;
          }
        } catch {
          // Keep null fallback
        }
      }
    })
  );
}

export function createApiApp(): Express {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.post('/api/analyze', async (req: Request, res: Response) => {
    try {
      const { url: rawUrl, preferredPlatform } = req.body ?? {};
      const { url, platform } = validateAndClassifyUrl(rawUrl);

      const platformNames: Record<Platform, string> = {
        youtube: 'YouTube',
        facebook: 'Facebook',
        tiktok: 'TikTok',
        instagram: 'Instagram',
      };

      const filterPlatform: Platform | null =
        preferredPlatform === 'youtube' ||
        preferredPlatform === 'facebook' ||
        preferredPlatform === 'tiktok' ||
        preferredPlatform === 'instagram'
          ? preferredPlatform
          : null;

      if (filterPlatform && filterPlatform !== platform) {
        res.status(400).json({
          error: `Você selecionou o modo ${platformNames[filterPlatform]}, mas o link informado é do ${platformNames[platform]}. Altere o filtro para Automático ou ${platformNames[platform]}.`,
        });
        return;
      }

      const binary = await ensureYtDlpBinary();
      const ffmpegAvailable = canProvideFfmpeg();

      const runAnalyze = async (extraArgs: string[] = []) => {
        const envCtx = getExtractorEnvArgs();
        try {
          const baseArgs = [
            '--dump-json',
            '--no-playlist',
            '--no-warnings',
            '--no-check-certificates',
            '--js-runtimes',
            `node:${process.execPath}`,
            ...envCtx.args,
            ...extraArgs,
            '--',
            url,
          ];
          const { stdout } = await execFileAsync(binary, baseArgs, {
            timeout: 30000,
            maxBuffer: 15 * 1024 * 1024,
          });
          return { info: JSON.parse(stdout) as RawYtDlpInfo, hasCookies: envCtx.hasCookies };
        } finally {
          envCtx.cleanup();
        }
      };

      const hasCookies = Boolean(
        process.env.YT_DLP_COOKIES?.trim() ||
          (process.env.YT_DLP_COOKIES_PATH?.trim() &&
            fs.existsSync(process.env.YT_DLP_COOKIES_PATH.trim()))
      );
      try {
        let analyzed: { info: RawYtDlpInfo; hasCookies: boolean };
        try {
          analyzed = await runAnalyze();
        } catch (firstErr: unknown) {
          if (platform === 'youtube') {
            analyzed = await runAnalyze([
              '--extractor-args',
              hasCookies ? 'youtube:player_client=web,mweb,tv' : 'youtube:player_client=ios,android_vr,mweb',
            ]);
          } else {
            throw firstErr;
          }
        }
        const info = analyzed.info;

        const { videoFormats, audioFormats } = buildCuratedFormats(
          info,
          platform,
          ffmpegAvailable
        );

        await enrichDirectFormatSizes(videoFormats);

        const payload: AnalyzedVideo = {
          id: info.id || crypto.randomUUID(),
          platform,
          title: info.title || `Vídeo do ${platformNames[platform]}`,
          uploader: info.uploader || info.channel || platformNames[platform],
          uploaderUrl: info.uploader_url || info.channel_url || null,
          durationSeconds: typeof info.duration === 'number' ? info.duration : null,
          durationFormatted: formatDuration(info.duration),
          viewCount: typeof info.view_count === 'number' ? info.view_count : null,
          thumbnailUrl: info.thumbnail || null,
          webpageUrl: info.webpage_url || url,
          videoFormats,
          audioFormats,
        };

        res.json(payload);
        return;
      } catch (execErr: unknown) {
        const errMsg =
          execErr instanceof Error
            ? `${execErr.message} ${(execErr as { stderr?: string }).stderr || ''}`
            : String(execErr);

        if (platform === 'youtube') {
          const ytFallback = await fetchYouTubeOEmbedFallback(url, hasCookies);
          if (ytFallback) {
            res.json(ytFallback);
            return;
          }
          res.status(422).json({
            error: hasCookies
              ? 'O YouTube solicitou renovação dos cookies em YT_DLP_COOKIES. Atualize os cookies nas variáveis de ambiente e tente novamente.'
              : 'Configure a variável de ambiente YT_DLP_COOKIES no servidor para baixar vídeos do YouTube.',
          });
          return;
        }

        if (platform === 'tiktok') {
          const tikwmFallback = await fetchTikTokViaTikwm(url);
          if (tikwmFallback) {
            await enrichDirectFormatSizes(tikwmFallback.videoFormats);
            res.json(tikwmFallback);
            return;
          }
        }

        if (platform === 'instagram') {
          const igFallback = await fetchInstagramEmbedFallback(url);
          if (igFallback) {
            await enrichDirectFormatSizes(igFallback.videoFormats);
            res.json(igFallback);
            return;
          }
          res.status(422).json({
            error:
              'O Instagram solicitou login ou bloqueou o acesso público para esta publicação. Verifique se o perfil e o vídeo são públicos e tente outro link.',
          });
          return;
        }

        if (
          /Private video|login required|This video is only available for registered users/i.test(
            errMsg
          )
        ) {
          res.status(422).json({
            error:
              'Este vídeo é privado ou exige login na plataforma. Apenas vídeos públicos podem ser baixados.',
          });
          return;
        }

        if (/Video unavailable|not available|removed/i.test(errMsg)) {
          res.status(404).json({
            error: 'Vídeo indisponível ou removido pela plataforma.',
          });
          return;
        }

        res.status(422).json({
          error:
            'Não foi possível extrair os formatos deste link. Verifique se o vídeo é público e tente novamente.',
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Erro ao analisar a URL.';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/search', async (req: Request, res: Response) => {
    try {
      const rawQuery = req.query.q;
      if (typeof rawQuery !== 'string') {
        res.status(400).json({ error: 'Digite o nome de uma música ou vídeo para pesquisar.' });
        return;
      }

      const query = rawQuery.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (query.length < 2 || query.length > 120) {
        res.status(400).json({ error: 'A pesquisa deve ter entre 2 e 120 caracteres.' });
        return;
      }

      const results: YouTubeSearchResult[] = [];
      const seenIds = new Set<string>();
      const validVideoId = /^[A-Za-z0-9_-]{11}$/;

      const sanitizeThumbUrl = (rawThumb: unknown, videoId: string): string => {
        if (typeof rawThumb === 'string' && rawThumb.length <= 2048) {
          try {
            const parsed = new URL(rawThumb);
            if (parsed.protocol === 'https:' && isAllowedThumbnailHost(parsed.hostname)) {
              return parsed.toString();
            }
          } catch {
            // Fall through to canonical ytimg thumbnail
          }
        }
        return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      };

      const readRunsText = (node: unknown): string => {
        if (!node || typeof node !== 'object') return '';
        const rec = node as { simpleText?: unknown; runs?: Array<{ text?: unknown }> };
        if (typeof rec.simpleText === 'string') return rec.simpleText;
        if (Array.isArray(rec.runs)) {
          return rec.runs
            .map((r) => (typeof r?.text === 'string' ? r.text : ''))
            .join('');
        }
        return '';
      };

      const appendVideoRenderers = (data: {
        contents?: {
          twoColumnSearchResultsRenderer?: {
            primaryContents?: {
              sectionListRenderer?: {
                contents?: Array<{
                  itemSectionRenderer?: {
                    contents?: Array<{
                      videoRenderer?: {
                        videoId?: string;
                        title?: unknown;
                        lengthText?: unknown;
                        ownerText?: unknown;
                        shortBylineText?: unknown;
                        shortViewCountText?: unknown;
                        publishedTimeText?: unknown;
                        thumbnail?: { thumbnails?: Array<{ url?: string }> };
                        badges?: Array<{
                          metadataBadgeRenderer?: { style?: string };
                        }>;
                      };
                    }>;
                  };
                }>;
              };
            };
          };
        };
      }) => {
        const sections =
          data.contents?.twoColumnSearchResultsRenderer?.primaryContents
            ?.sectionListRenderer?.contents ?? [];

        for (const section of sections) {
          const items = section.itemSectionRenderer?.contents ?? [];
          for (const item of items) {
            if (results.length >= 12) break;
            const vr = item.videoRenderer;
            if (!vr || typeof vr.videoId !== 'string' || !validVideoId.test(vr.videoId)) {
              continue;
            }
            if (seenIds.has(vr.videoId)) continue;

            const isLive = Boolean(
              vr.badges?.some(
                (b) => b.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW'
              )
            );
            const duration = readRunsText(vr.lengthText).trim();
            if (isLive || !duration) continue;

            const title = readRunsText(vr.title).trim();
            if (!title) continue;

            const channel =
              readRunsText(vr.ownerText).trim() ||
              readRunsText(vr.shortBylineText).trim() ||
              'YouTube';
            const views =
              readRunsText(vr.shortViewCountText).replace(/\u00a0/g, ' ').trim() || null;
            const published = readRunsText(vr.publishedTimeText).trim() || null;
            const thumbs = vr.thumbnail?.thumbnails ?? [];
            const bestThumb = thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url : null;

            seenIds.add(vr.videoId);
            results.push({
              id: vr.videoId,
              title,
              channel,
              duration,
              views,
              published,
              thumbnailUrl: sanitizeThumbUrl(bestThumb, vr.videoId),
              webpageUrl: `https://www.youtube.com/watch?v=${vr.videoId}`,
            });
          }
          if (results.length >= 12) break;
        }
      };

      // Primary: YouTube search results HTML (fast, works reliably without cookies on Node/Vercel)
      try {
        const resultsUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`;
        const htmlRes = await fetch(resultsUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
          },
          signal: AbortSignal.timeout(10000),
        });

        if (htmlRes.ok) {
          const html = await htmlRes.text();
          const match = html.match(/(?:var\s+)?ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s);
          if (match?.[1]) {
            const parsed = JSON.parse(match[1]) as Parameters<typeof appendVideoRenderers>[0];
            appendVideoRenderers(parsed);
          }
        }
      } catch {
        // Fall through to InnerTube API
      }

      // Secondary: YouTube InnerTube search endpoint
      if (results.length === 0) {
        try {
          const ytRes = await fetch('https://www.youtube.com/youtubei/v1/search', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'WEB',
                  clientVersion: '2.20250101.00.00',
                  hl: 'pt',
                  gl: 'BR',
                },
              },
              query,
              params: 'EgIQAQ%3D%3D',
            }),
            signal: AbortSignal.timeout(10000),
          });

          if (ytRes.ok) {
            const data = (await ytRes.json()) as Parameters<typeof appendVideoRenderers>[0];
            appendVideoRenderers(data);
          }
        } catch {
          // Fall through to yt-dlp fallback
        }
      }

      if (results.length === 0) {
        const binary = await ensureYtDlpBinary();
        const envCtx = getExtractorEnvArgs();
        try {
          const { stdout } = await execFileAsync(
            binary,
            [
              '--flat-playlist',
              '--dump-single-json',
              '--no-warnings',
              '--no-check-certificates',
              ...envCtx.args,
              '--',
              `ytsearch12:${query}`,
            ],
            { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
          );
          const parsed = JSON.parse(stdout) as {
            entries?: Array<{
              id?: string;
              title?: string;
              uploader?: string;
              channel?: string;
              duration?: number;
              view_count?: number;
              live_status?: string;
              thumbnails?: Array<{ url?: string }>;
            }>;
          };
          for (const entry of parsed.entries ?? []) {
            if (results.length >= 12) break;
            if (!entry.id || !validVideoId.test(entry.id) || seenIds.has(entry.id)) continue;
            if (entry.live_status === 'is_live' || !entry.duration) continue;
            seenIds.add(entry.id);
            const bestThumb =
              entry.thumbnails && entry.thumbnails.length > 0
                ? entry.thumbnails[entry.thumbnails.length - 1]?.url
                : null;
            const views =
              typeof entry.view_count === 'number' && entry.view_count > 0
                ? entry.view_count >= 1_000_000
                  ? `${(entry.view_count / 1_000_000).toFixed(1).replace('.', ',')} mi visualizações`
                  : entry.view_count >= 1_000
                    ? `${Math.round(entry.view_count / 1_000)} mil visualizações`
                    : `${entry.view_count} visualizações`
                : null;
            results.push({
              id: entry.id,
              title: entry.title?.trim() || 'Vídeo do YouTube',
              channel: entry.channel || entry.uploader || 'YouTube',
              duration: formatDuration(entry.duration),
              views,
              published: null,
              thumbnailUrl: sanitizeThumbUrl(bestThumb, entry.id),
              webpageUrl: `https://www.youtube.com/watch?v=${entry.id}`,
            });
          }
        } finally {
          envCtx.cleanup();
        }
      }

      res.json({ query, results });
    } catch {
      res.status(502).json({
        error: 'Não foi possível pesquisar no YouTube agora. Tente novamente em instantes.',
      });
    }
  });

  app.get('/api/thumbnail', async (req: Request, res: Response) => {
    try {
      const rawUrl = req.query.url;
      if (typeof rawUrl !== 'string' || rawUrl.length > 4096) {
        res.status(400).end();
        return;
      }
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || !isAllowedThumbnailHost(parsed.hostname)) {
        res.status(403).end();
        return;
      }

      const upstream = await fetch(parsed.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; AdrTube/1.0)',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (!upstream.ok) {
        res.status(404).end();
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'image/jpeg';
      if (!contentType.startsWith('image/')) {
        res.status(415).end();
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      const arrayBuf = await upstream.arrayBuffer();
      res.send(Buffer.from(arrayBuf));
    } catch {
      res.status(404).end();
    }
  });

  const pruneDownloadCache = () => {
    try {
      if (!fs.existsSync(DOWNLOAD_CACHE_DIR)) return;
      const now = Date.now();
      const entries = fs.readdirSync(DOWNLOAD_CACHE_DIR, { withFileTypes: true });
      const aged: Array<{ dir: string; mtimeMs: number }> = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullDir = path.join(DOWNLOAD_CACHE_DIR, entry.name);
        try {
          const st = fs.statSync(fullDir);
          if (now - st.mtimeMs > DOWNLOAD_CACHE_TTL_MS) {
            fs.rmSync(fullDir, { recursive: true, force: true });
          } else {
            aged.push({ dir: fullDir, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore
        }
      }

      if (aged.length > 4) {
        aged.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const old of aged.slice(0, aged.length - 4)) {
          fs.rmSync(old.dir, { recursive: true, force: true });
        }
      }
    } catch {
      // ignore cache prune error
    }
  };

  const readCachedMedia = (cacheDir: string): CachedMediaResult | null => {
    const metaPath = path.join(cacheDir, 'meta.json');
    if (!fs.existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        filename: string;
        actualExt: string;
        size: number;
        etag: string;
      };
      const filePath = path.resolve(cacheDir, meta.filename);
      if (!filePath.startsWith(cacheDir + path.sep) || !fs.existsSync(filePath)) {
        return null;
      }
      const stat = fs.statSync(filePath);
      if (stat.size <= 0) return null;
      return {
        cacheDir,
        filePath,
        actualExt: meta.actualExt,
        size: stat.size,
        etag: meta.etag,
      };
    } catch {
      return null;
    }
  };

  const parseByteRange = (
    rangeHeader: string | undefined,
    totalSize: number
  ): { start: number; end: number } | null => {
    if (!rangeHeader || totalSize <= 0) return null;
    const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return null;
    }
    return { start, end };
  };

  app.get('/api/download', async (req: Request, res: Response) => {
    try {
      const { url, platform } = validateAndClassifyUrl(req.query.url);
      const mode = req.query.mode === 'audio' ? 'audio' : 'video';
      const rawSelector = typeof req.query.selector === 'string' ? req.query.selector.trim() : '';
      const rawExt = req.query.ext === 'mp3' || req.query.ext === 'm4a' ? req.query.ext : 'mp4';
      const rawBitrate =
        req.query.bitrate === '320' || req.query.bitrate === '192' || req.query.bitrate === '128'
          ? req.query.bitrate
          : '192';
      const title = typeof req.query.title === 'string' ? req.query.title : 'AdrTube_Video';

      const safeSelector =
        /^[a-zA-Z0-9_+\[\]<>=/.-]{1,80}$/.test(rawSelector) && !rawSelector.startsWith('-')
          ? rawSelector
          : mode === 'audio'
            ? 'bestaudio/best'
            : canProvideFfmpeg()
              ? 'bestvideo+bestaudio/best'
              : 'best[ext=mp4]/best';

      const cacheKey = crypto
        .createHash('sha256')
        .update(`${url}|${mode}|${safeSelector}|${rawExt}|${rawBitrate}`)
        .digest('hex')
        .slice(0, 24);

      fs.mkdirSync(DOWNLOAD_CACHE_DIR, { recursive: true });
      pruneDownloadCache();

      const cacheDir = path.resolve(DOWNLOAD_CACHE_DIR, cacheKey);
      if (!cacheDir.startsWith(DOWNLOAD_CACHE_DIR + path.sep)) {
        res.status(500).json({ error: 'Erro interno ao alocar diretório de cache.' });
        return;
      }

      let prepared = readCachedMedia(cacheDir);

      if (!prepared) {
        let inflight = pendingExtractions.get(cacheKey);
        if (!inflight) {
          inflight = (async (): Promise<CachedMediaResult> => {
            let jobWorkDir: string | null = null;
            let jobCleanupCookies: (() => void) | null = null;

            try {
              const needsFfmpeg =
                mode === 'audio' ||
                (mode === 'video' && (safeSelector.includes('+') || safeSelector.includes('bestvideo')));

              const [binary, ffmpegPath] = await Promise.all([
                ensureYtDlpBinary(),
                needsFfmpeg ? ensureFfmpegBinary() : Promise.resolve(detectFfmpegPath()),
              ]);

              const tmpBase = path.resolve(os.tmpdir());
              const jobDir = path.resolve(tmpBase, `adrtube-${crypto.randomUUID()}`);
              if (!jobDir.startsWith(tmpBase + path.sep)) {
                throw new Error('Erro interno ao alocar diretório temporário.');
              }
              fs.mkdirSync(jobDir, { recursive: true });
              jobWorkDir = jobDir;

              const outputTemplate = path.join(jobDir, 'media.%(ext)s');
              const envCtx = getExtractorEnvArgs();
              jobCleanupCookies = envCtx.cleanup;
              const { args: envArgs, hasCookies } = envCtx;
            const args: string[] = [
              '--no-playlist',
              '--no-warnings',
              '--no-check-certificates',
              '--js-runtimes',
              `node:${process.execPath}`,
              ...envArgs,
            ];

            if (ffmpegPath) {
              args.push('--ffmpeg-location', ffmpegPath);
            }

            if (mode === 'audio') {
              if (rawExt === 'm4a' || !ffmpegPath) {
                args.push('-f', safeSelector);
                if (ffmpegPath) {
                  args.push('--write-thumbnail', '--convert-thumbnails', 'jpg', '--add-metadata');
                }
              } else {
                const qualityArg = rawBitrate === '320' ? '0' : rawBitrate === '192' ? '2' : '5';
                args.push(
                  '-f',
                  safeSelector,
                  '-x',
                  '--audio-format',
                  'mp3',
                  '--audio-quality',
                  qualityArg,
                  '--embed-thumbnail',
                  '--add-metadata'
                );
              }
            } else if (ffmpegPath) {
              args.push('-f', safeSelector, '--merge-output-format', 'mp4', '-S', 'ext:mp4:m4a');
            } else {
              args.push('-f', safeSelector, '-S', 'ext:mp4:m4a');
            }

            args.push('-o', outputTemplate, '--', url);

            const child = spawn(binary, args, { shell: false });
            let stderrLog = '';
            child.stderr.on('data', (chunk: Buffer) => {
              if (stderrLog.length < 4000) {
                stderrLog += chunk.toString();
              }
            });

            try {
              await new Promise<void>((resolve, reject) => {
                child.on('error', reject);
                child.on('close', (code) => {
                  if (code === 0) {
                    resolve();
                  } else {
                    reject(new Error(stderrLog || `yt-dlp encerrou com código ${code}`));
                  }
                });
              });
            } catch (ytDlpErr) {
              if (platform === 'youtube') {
                if (/Sign in to confirm|not a bot|LOGIN_REQUIRED|cookies/i.test(stderrLog)) {
                  throw new Error(
                    hasCookies
                      ? 'Os cookies configurados em YT_DLP_COOKIES expiraram ou exigem renovação para baixar do YouTube.'
                      : 'Configure a variável YT_DLP_COOKIES no servidor para autorizar o download no YouTube.'
                  );
                }
                throw ytDlpErr;
              }

              // Fallback stream proxy for TikTok/Instagram when yt-dlp fails
              let fallbackStreamUrl: string | null = null;
              if (platform === 'tiktok') {
                const tikwm = await fetchTikTokViaTikwm(url);
                const match =
                  mode === 'audio' ? tikwm?.audioFormats[0] : tikwm?.videoFormats[0];
                fallbackStreamUrl = match?.directUrl ?? null;
              } else if (platform === 'instagram') {
                const ig = await fetchInstagramEmbedFallback(url);
                fallbackStreamUrl = ig?.videoFormats[0]?.directUrl ?? null;
              }

              if (!fallbackStreamUrl) {
                throw ytDlpErr;
              }

              const safeUrl = isSafeDirectCdnUrl(fallbackStreamUrl);
              if (!safeUrl) {
                throw ytDlpErr;
              }

              const upstream = await fetch(safeUrl, { signal: AbortSignal.timeout(25000) });
              if (!upstream.ok || !upstream.body) {
                throw ytDlpErr;
              }

              const ext = mode === 'audio' ? 'mp3' : 'mp4';
              const fallbackPath = path.join(jobDir, `media.${ext}`);
              const bodyStream = Readable.fromWeb(
                upstream.body as unknown as import('node:stream/web').ReadableStream
              );
              await pipeline(bodyStream, fs.createWriteStream(fallbackPath));
            }

            const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
            const allFiles = fs
              .readdirSync(jobDir)
              .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
            const mediaFiles = allFiles.filter(
              (f) => !imageExts.has(path.extname(f).toLowerCase())
            );
            const coverFile = allFiles.find((f) =>
              imageExts.has(path.extname(f).toLowerCase())
            );

            if (mediaFiles.length === 0) {
              throw new Error('Nenhum arquivo de mídia foi gerado após a extração.');
            }

            let targetFile = path.resolve(jobDir, mediaFiles[0]);
            if (!targetFile.startsWith(jobDir + path.sep)) {
              throw new Error('Caminho de arquivo inválido.');
            }

            // Embed cover art manually for M4A (or non-MP3 audio) using FFmpeg when thumbnail was downloaded
            if (mode === 'audio' && ffmpegPath && coverFile) {
              const extLower = path.extname(targetFile).toLowerCase();
              const coverPath = path.resolve(jobDir, coverFile);
              if (extLower === '.m4a' || extLower === '.mp4') {
                const muxedPath = path.resolve(jobDir, `covered${extLower}`);
                try {
                  await execFileAsync(
                    ffmpegPath,
                    [
                      '-y',
                      '-i',
                      targetFile,
                      '-i',
                      coverPath,
                      '-map',
                      '0:a',
                      '-map',
                      '1:v',
                      '-c:a',
                      'copy',
                      '-c:v',
                      'mjpeg',
                      '-disposition:v:0',
                      'attached_pic',
                      muxedPath,
                    ],
                    { timeout: 15000 }
                  );
                  if (fs.existsSync(muxedPath) && fs.statSync(muxedPath).size > 0) {
                    fs.rmSync(targetFile, { force: true });
                    targetFile = muxedPath;
                  }
                } catch {
                  // Keep audio file cleanly even if cover attachment fails
                }
              }
            }

            const stat = fs.statSync(targetFile);
            const actualExt = path.extname(targetFile).replace('.', '') || rawExt;
            const cachedFilename = `media.${actualExt}`;

            if (fs.existsSync(cacheDir)) {
              fs.rmSync(cacheDir, { recursive: true, force: true });
            }
            fs.mkdirSync(cacheDir, { recursive: true });
            const cachedFilePath = path.join(cacheDir, cachedFilename);
            fs.renameSync(targetFile, cachedFilePath);

            const etag = `${cacheKey}-${stat.size}-${Math.floor(stat.mtimeMs)}`;
            fs.writeFileSync(
              path.join(cacheDir, 'meta.json'),
              JSON.stringify({
                filename: cachedFilename,
                actualExt,
                size: stat.size,
                etag,
              })
            );

              return {
                cacheDir,
                filePath: cachedFilePath,
                actualExt,
                size: stat.size,
                etag,
              };
            } finally {
              if (jobWorkDir && fs.existsSync(jobWorkDir)) {
                fs.rmSync(jobWorkDir, { recursive: true, force: true });
              }
              jobCleanupCookies?.();
            }
          })().finally(() => {
            pendingExtractions.delete(cacheKey);
          });

          pendingExtractions.set(cacheKey, inflight);
        }

        prepared = await inflight;
      }

      const downloadName = sanitizeFilename(title, prepared.actualExt);
      const contentType =
        prepared.actualExt === 'mp3'
          ? 'audio/mpeg'
          : prepared.actualExt === 'm4a'
            ? 'audio/mp4'
            : prepared.actualExt === 'webm'
              ? 'video/webm'
              : 'video/mp4';

      const ifRange = typeof req.headers['if-range'] === 'string'
        ? req.headers['if-range'].replace(/"/g, '').trim()
        : null;
      const canUseRange = !ifRange || ifRange === prepared.etag;
      const byteRange = canUseRange
        ? parseByteRange(req.headers.range, prepared.size)
        : null;

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', `"${prepared.etag}"`);
      res.setHeader('X-Media-Size', String(prepared.size));
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, ETag, X-Media-Size'
      );

      if (byteRange) {
        const chunkLen = byteRange.end - byteRange.start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${byteRange.start}-${byteRange.end}/${prepared.size}`);
        res.setHeader('Content-Length', String(chunkLen));
        const stream = fs.createReadStream(prepared.filePath, {
          start: byteRange.start,
          end: byteRange.end,
        });
        stream.pipe(res);
        return;
      }

      res.setHeader('Content-Length', String(prepared.size));
      const stream = fs.createReadStream(prepared.filePath);
      stream.pipe(res);
    } catch (err: unknown) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Erro ao processar o download.';
        res.status(400).json({ error: message });
      }
    }
  });

  return app;
}
