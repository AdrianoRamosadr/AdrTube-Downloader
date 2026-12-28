import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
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
const IS_VERCEL = Boolean(process.env.VERCEL);
const DOWNLOAD_CACHE_DIR = path.resolve(os.tmpdir(), 'adrtube-dl-cache');
const DOWNLOAD_CACHE_TTL_MS = IS_VERCEL ? 5 * 60 * 1000 : 15 * 60 * 1000;
const DOWNLOAD_CACHE_MAX_FILES = IS_VERCEL ? 1 : 2;
const DOWNLOAD_CACHE_MAX_TOTAL_BYTES = (IS_VERCEL ? 90 : 160) * 1024 * 1024;
const DOWNLOAD_CACHE_MAX_SINGLE_FILE_BYTES = (IS_VERCEL ? 75 : 120) * 1024 * 1024;
const MIN_FREE_TMP_BYTES_FOR_DOWNLOAD = (IS_VERCEL ? 220 : 250) * 1024 * 1024;
const ORPHAN_TMP_AGE_MS = 3 * 60 * 1000;

interface CachedMediaResult {
  cacheDir: string;
  filePath: string;
  actualExt: string;
  size: number;
  etag: string;
  ephemeral?: boolean;
  cleanupDir?: string;
}

const pendingExtractions = new Map<string, Promise<CachedMediaResult>>();
const activeJobDirs = new Set<string>();
let ffmpegInstallPromise: Promise<string | undefined> | null = null;

function isNoSpaceError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string; stderr?: string }).code ?? ''} ${(err as { stderr?: string }).stderr ?? ''}` : String(err);
  return /ENOSPC|No space left on device|unable to write data/i.test(msg);
}

function getTmpFreeBytes(): number | null {
  try {
    const statfs = (fs as unknown as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
    if (typeof statfs !== 'function') return null;
    const info = statfs(os.tmpdir());
    if (typeof info.bavail === 'number' && typeof info.bsize === 'number') {
      return info.bavail * info.bsize;
    }
    return null;
  } catch {
    return null;
  }
}

function getDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += getDirectorySizeBytes(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // ignore entry stat failure
      }
    }
  } catch {
    // ignore dir read failure
  }
  return total;
}

function cleanupOrphanTmpFiles(aggressive = false): void {
  try {
    const tmpBase = path.resolve(os.tmpdir());
    const now = Date.now();
    const entries = fs.readdirSync(tmpBase, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      const isAdrJobDir = entry.isDirectory() && name.startsWith('adrtube-') && name !== 'adrtube-dl-cache';
      const isAdrCookieFile = entry.isFile() && name.startsWith('adrtube-cookies-') && name.endsWith('.txt');
      const isPartialBinary =
        entry.isFile() &&
        ((name.startsWith(`${YTDLP_FILENAME}.`) && name.length > YTDLP_FILENAME.length + 1) ||
          (name.startsWith('ffmpeg.') && name.length > 7) ||
          (name.startsWith('ffmpeg.exe.') && name.length > 11));

      if (!isAdrJobDir && !isAdrCookieFile && !isPartialBinary) continue;

      const fullPath = path.resolve(tmpBase, name);
      if (!fullPath.startsWith(tmpBase + path.sep)) continue;
      if (isAdrJobDir && activeJobDirs.has(fullPath)) continue;

      try {
        const st = fs.statSync(fullPath);
        if (aggressive || now - st.mtimeMs > ORPHAN_TMP_AGE_MS) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup error
      }
    }
  } catch {
    // ignore tmp cleanup failure
  }
}

function clearDownloadCache(preserveCacheKey?: string): void {
  try {
    if (!fs.existsSync(DOWNLOAD_CACHE_DIR)) return;
    const entries = fs.readdirSync(DOWNLOAD_CACHE_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (preserveCacheKey && entry.name === preserveCacheKey) continue;
      if (pendingExtractions.has(entry.name)) continue;
      const fullDir = path.join(DOWNLOAD_CACHE_DIR, entry.name);
      try {
        fs.rmSync(fullDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function detectFfmpegPath(): string | undefined {
  if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
  if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  if (fs.existsSync(FFMPEG_TMP_PATH)) {
    try {
      if (fs.statSync(FFMPEG_TMP_PATH).size > 1_000_000) {
        return FFMPEG_TMP_PATH;
      }
      fs.rmSync(FFMPEG_TMP_PATH, { force: true });
    } catch {
      return undefined;
    }
  }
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
      cleanupOrphanTmpFiles(true);
      const freeBytes = getTmpFreeBytes();
      if (freeBytes !== null && freeBytes < 140 * 1024 * 1024) {
        clearDownloadCache();
      }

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
      } catch (err) {
        if (fs.existsSync(tmpDownload)) {
          fs.rmSync(tmpDownload, { force: true });
        }
        if (isNoSpaceError(err)) {
          clearDownloadCache();
          cleanupOrphanTmpFiles(true);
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
  if (!useStandaloneLinux) {
    for (const sysPath of ['/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp']) {
      if (fs.existsSync(sysPath)) {
        try {
          if (fs.statSync(sysPath).size >= 100_000) {
            return sysPath;
          }
        } catch {
          // ignore
        }
      }
    }
  }
  const bundledPath = path.resolve(
    process.cwd(),
    `node_modules/youtube-dl-exec/bin/${YTDLP_FILENAME}`
  );
  if (!useStandaloneLinux && fs.existsSync(bundledPath)) {
    return bundledPath;
  }

  if (fs.existsSync(YTDLP_TMP_PATH)) {
    try {
      if (fs.statSync(YTDLP_TMP_PATH).size < 100_000) {
        fs.rmSync(YTDLP_TMP_PATH, { force: true });
      } else {
        if (!isWindows) {
          try {
            fs.accessSync(YTDLP_TMP_PATH, fs.constants.X_OK);
          } catch {
            fs.chmodSync(YTDLP_TMP_PATH, 0o755);
          }
        }
        return YTDLP_TMP_PATH;
      }
    } catch {
      // fall through to reinstall
    }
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

      const response = await fetch(downloadUrl, {
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok || !response.body) {
        throw new Error(`Falha ao preparar o motor de extração (${response.status}).`);
      }
      const tmpDownload = `${YTDLP_TMP_PATH}.${crypto.randomUUID()}`;
      try {
        const bodyStream = Readable.fromWeb(
          response.body as unknown as import('node:stream/web').ReadableStream
        );
        await pipeline(bodyStream, fs.createWriteStream(tmpDownload, { mode: 0o755 }));
        fs.renameSync(tmpDownload, YTDLP_TMP_PATH);
        if (!isWindows) {
          fs.chmodSync(YTDLP_TMP_PATH, 0o755);
        }
        return YTDLP_TMP_PATH;
      } catch (err) {
        if (fs.existsSync(tmpDownload)) {
          fs.rmSync(tmpDownload, { force: true });
        }
        if (isNoSpaceError(err)) {
          clearDownloadCache();
          cleanupOrphanTmpFiles(true);
        }
        throw err;
      }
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

function normalizeCookiesContent(raw: string): { content: string; validRowCount: number } {
  let text = raw.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }

  if (!text.includes('\n') && text.includes('\\n')) {
    text = text.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
  }
  if (text.includes('\\t')) {
    text = text.replace(/\\t/g, '\t');
  }
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const outLines: string[] = [];
  let hasHeader = false;
  let validRowCount = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (/^#\s*Netscape HTTP Cookie File/i.test(line)) {
        hasHeader = true;
        outLines.push('# Netscape HTTP Cookie File');
        continue;
      }
      if (line.startsWith('#HttpOnly_')) {
        const stripped = line.slice('#HttpOnly_'.length);
        if ((stripped.match(/\t/g) || []).length >= 6) {
          outLines.push(line);
          validRowCount++;
          continue;
        }
        const parts = stripped.split(/\s+/);
        if (
          parts.length >= 7 &&
          /^(TRUE|FALSE)$/i.test(parts[1]) &&
          /^(TRUE|FALSE)$/i.test(parts[3]) &&
          /^\d+$/.test(parts[4])
        ) {
          outLines.push(`#HttpOnly_${parts.slice(0, 6).join('\t')}\t${parts.slice(6).join(' ')}`);
          validRowCount++;
          continue;
        }
      }
      outLines.push(line);
      continue;
    }

    if ((line.match(/\t/g) || []).length >= 6) {
      outLines.push(line);
      validRowCount++;
      continue;
    }

    // Repair cookie rows where a web form collapsed tab separators into spaces
    const parts = line.split(/\s+/);
    if (
      parts.length >= 7 &&
      /^(TRUE|FALSE)$/i.test(parts[1]) &&
      /^(TRUE|FALSE)$/i.test(parts[3]) &&
      /^\d+$/.test(parts[4])
    ) {
      outLines.push(`${parts.slice(0, 6).join('\t')}\t${parts.slice(6).join(' ')}`);
      validRowCount++;
    }
  }

  if (!hasHeader) {
    outLines.unshift('# Netscape HTTP Cookie File');
  }

  return {
    content: `${outLines.join('\n')}\n`,
    validRowCount,
  };
}

function getExtractorEnvArgs(): {
  args: string[];
  hasCookies: boolean;
  cookieFormatInvalid: boolean;
  cleanup: () => void;
} {
  const args: string[] = [];
  let hasCookies = false;
  let cookieFormatInvalid = false;
  let tmpCookiesPath: string | null = null;

  const cookiesPath = process.env.YT_DLP_COOKIES_PATH?.trim();
  const rawCookies = process.env.YT_DLP_COOKIES?.trim();

  try {
    if (cookiesPath && fs.existsSync(cookiesPath)) {
      const normalized = normalizeCookiesContent(fs.readFileSync(cookiesPath, 'utf8'));
      if (normalized.validRowCount > 0) {
        tmpCookiesPath = path.resolve(os.tmpdir(), `adrtube-cookies-${crypto.randomUUID()}.txt`);
        fs.writeFileSync(tmpCookiesPath, normalized.content, { mode: 0o600 });
        args.push('--cookies', tmpCookiesPath);
        hasCookies = true;
      } else {
        cookieFormatInvalid = true;
      }
    } else if (rawCookies) {
      const normalized = normalizeCookiesContent(rawCookies);
      if (normalized.validRowCount > 0) {
        tmpCookiesPath = path.resolve(os.tmpdir(), `adrtube-cookies-${crypto.randomUUID()}.txt`);
        fs.writeFileSync(tmpCookiesPath, normalized.content, { mode: 0o600 });
        args.push('--cookies', tmpCookiesPath);
        hasCookies = true;
      } else {
        cookieFormatInvalid = true;
      }
    }
  } catch {
    cookieFormatInvalid = true;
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

  return { args, hasCookies, cookieFormatInvalid, cleanup };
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

function isAllowedUpstreamStreamHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    isAllowedMediaCdnHost(h) ||
    h.endsWith('.googlevideo.com') ||
    h === 'googlevideo.com'
  );
}

function isSafeUpstreamStreamUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 8192) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return isAllowedUpstreamStreamHost(parsed.hostname) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function buildChildEnvWithTmp(dirPath: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: dirPath,
    TEMP: dirPath,
    TMP: dirPath,
  };
}

function sanitizeUpstreamHeaders(rawHeaders: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  if (!rawHeaders) return out;
  const allowed = new Set(['user-agent', 'referer', 'origin', 'accept', 'accept-language']);
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (allowed.has(lower) && typeof v === 'string' && v.length <= 1024 && !/[\r\n]/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

async function fetchUpstreamFollowingSafeRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxRedirects = 5
): Promise<globalThis.Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = isSafeUpstreamStreamUrl(currentUrl);
    if (!safeUrl) {
      throw new Error('Host de mídia não permitido.');
    }
    const resp = await fetch(safeUrl, {
      headers,
      redirect: 'manual',
      signal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) {
        throw new Error(`Redirecionamento inválido (${resp.status}).`);
      }
      const resolved = new URL(loc, safeUrl).toString();
      await resp.body?.cancel().catch(() => undefined);
      currentUrl = resolved;
      continue;
    }
    return resp;
  }
  throw new Error('Muitos redirecionamentos ao acessar a mídia.');
}

function buildGooglevideoRangeUrl(rawUrl: string, start: number, end: number): string {
  const u = new URL(rawUrl);
  u.searchParams.set('range', `${start}-${end}`);
  return u.toString();
}

function createUpstreamMediaStream(
  rawUrl: string,
  rawHeaders: Record<string, unknown> | undefined,
  expectedBytes: number | null,
  signal: AbortSignal
): { stream: Readable; cancel: () => void } {
  const headers = sanitizeUpstreamHeaders(rawHeaders);
  const parsed = new URL(rawUrl);
  const isGoogleVideo = parsed.hostname.toLowerCase().endsWith('.googlevideo.com');
  // Benchmarked on googlevideo.com: 4 MB x 4 prefetch hits ~56 MB/s (nearly 2x faster than 2 MB x 3)
  // while keeping peak buffer memory around ~16 MB per track (safe for 1 GB+ videos on serverless/VPS).
  const CHUNK_SIZE = 4 * 1024 * 1024;
  const PREFETCH_WINDOW = 4;
  const CHUNK_TIMEOUT_MS = 25_000;

  const localAbort = new AbortController();
  const onParentAbort = () => localAbort.abort();
  if (signal.aborted) {
    localAbort.abort();
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const cleanupListeners = () => {
    signal.removeEventListener('abort', onParentAbort);
  };

  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    localAbort.abort();
    cleanupListeners();
  };

  const makeAttemptSignal = (): AbortSignal => {
    const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    if (typeof anyFn === 'function') {
      return anyFn([localAbort.signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]);
    }
    return localAbort.signal;
  };

  const gen = async function* (): AsyncGenerator<Buffer> {
    const queue: Array<{
      start: number;
      promise: Promise<{ buf: Buffer; isLast: boolean }>;
    }> = [];

    try {
      // For YouTube googlevideo.com, use 4 MB x 4 &range= query-param prefetch window
      // (HTTP Range header returns 403 on googlevideo.com; unchunked single fetch is throttled to ~30 KB/s
      // even for small <4 MB audio tracks, turning a 0.4s fetch into 130s+)
      if (isGoogleVideo) {
        const clParamInitial = Number(parsed.searchParams.get('clen'));
        let totalBytes =
          expectedBytes && expectedBytes > 0
            ? expectedBytes
            : Number.isFinite(clParamInitial) && clParamInitial > 0
              ? clParamInitial
              : null;
        let nextStart = 0;
        let eofReached = false;
        let chunkedFailed = false;
        let emittedAny = false;

        const fetchChunk = async (start: number): Promise<{ buf: Buffer; isLast: boolean }> => {
          const end = totalBytes ? Math.min(start + CHUNK_SIZE - 1, totalBytes - 1) : start + CHUNK_SIZE - 1;
          const chunkUrl = buildGooglevideoRangeUrl(rawUrl, start, end);
          let lastErr: unknown = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (cancelled || localAbort.signal.aborted) {
              throw localAbort.signal.reason ?? new Error('Download abortado.');
            }
            try {
              const resp = await fetchUpstreamFollowingSafeRedirects(
                chunkUrl,
                headers,
                makeAttemptSignal()
              );
              if (!resp.ok || !resp.body) {
                await resp.body?.cancel().catch(() => undefined);
                throw new Error(`HTTP ${resp.status} ao ler bloco de vídeo`);
              }
              const arrayBuf = await resp.arrayBuffer();
              const buf = Buffer.from(arrayBuf);
              const expectedLen = end - start + 1;
              const isLast =
                buf.byteLength === 0 ||
                (totalBytes !== null && start + buf.byteLength >= totalBytes) ||
                buf.byteLength < expectedLen;
              return { buf, isLast };
            } catch (err) {
              lastErr = err;
              if (cancelled || localAbort.signal.aborted) throw err;
              if (attempt < 2) {
                await new Promise((r) => setTimeout(r, attempt === 0 ? 300 : 800));
              }
            }
          }
          throw lastErr;
        };

        const fillQueue = () => {
          while (!eofReached && !cancelled && queue.length < PREFETCH_WINDOW) {
            if (totalBytes !== null && nextStart >= totalBytes) {
              eofReached = true;
              break;
            }
            const start = nextStart;
            nextStart += CHUNK_SIZE;
            const promise = fetchChunk(start);
            // Critical: prevent Node 22 unhandledRejection crash when aborting/EOF clears queued promises
            promise.catch(() => undefined);
            queue.push({ start, promise });
          }
        };

        fillQueue();
        while (queue.length > 0 && !cancelled) {
          const item = queue.shift()!;
          try {
            const { buf, isLast } = await item.promise;
            if (buf.byteLength > 0) {
              emittedAny = true;
              yield buf;
            }
            if (isLast) {
              eofReached = true;
              break;
            }
            fillQueue();
          } catch (chunkErr) {
            if (cancelled || localAbort.signal.aborted) throw chunkErr;
            if (!emittedAny) {
              chunkedFailed = true;
              break;
            }
            throw chunkErr;
          }
        }

        if (!chunkedFailed) {
          return;
        }
        // Drain any remaining prefetched promises safely before single-stream fallback
        queue.length = 0;
      }

      // Single-stream fallback (non-googlevideo or small files or chunk probe fallback)
      const resp = await fetchUpstreamFollowingSafeRedirects(rawUrl, headers, localAbort.signal);
      if (!resp.ok || !resp.body) {
        throw new Error(`Servidor de mídia retornou HTTP ${resp.status}`);
      }
      const reader = resp.body.getReader();
      try {
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } finally {
      queue.length = 0;
      cleanupListeners();
    }
  };

  const stream = Readable.from(gen());
  stream.on('close', cancel);
  return { stream, cancel };
}

function chooseMuxContainer(
  videoFmt: RawYtDlpFormat,
  audioFmt: RawYtDlpFormat
): { format: 'mp4' | 'webm'; ext: 'mp4' | 'webm'; contentType: string; strictExperimental: boolean } {
  const vCodec = (videoFmt.vcodec || '').toLowerCase();
  const aCodec = (audioFmt.acodec || '').toLowerCase();
  const vIsMp4Compat = vCodec.startsWith('avc') || vCodec.includes('h264') || vCodec.startsWith('hev') || vCodec.startsWith('hvc');
  const aIsMp4Compat = aCodec.startsWith('mp4a') || aCodec.includes('aac') || audioFmt.ext === 'm4a';
  const vIsWebmCompat = vCodec.startsWith('vp') || vCodec.startsWith('av01') || videoFmt.ext === 'webm';
  const aIsWebmCompat = aCodec.includes('opus') || aCodec.includes('vorbis') || audioFmt.ext === 'webm';

  if (vIsWebmCompat && aIsWebmCompat && !aIsMp4Compat) {
    return { format: 'webm', ext: 'webm', contentType: 'video/webm', strictExperimental: false };
  }
  return {
    format: 'mp4',
    ext: 'mp4',
    contentType: 'video/mp4',
    strictExperimental: !vIsMp4Compat || !aIsMp4Compat,
  };
}

function extractRequestedHeight(rawHeight: unknown, selector: string): number | null {
  if (typeof rawHeight === 'string' || typeof rawHeight === 'number') {
    const parsed = Number(rawHeight);
    if (Number.isInteger(parsed) && parsed >= 144 && parsed <= 4320) {
      return parsed;
    }
  }
  const hMatch = /height\s*<=\s*(\d{3,4})/.exec(selector);
  if (hMatch) {
    const parsed = Number(hMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 144 && parsed <= 4320) {
      return parsed;
    }
  }
  return null;
}

function buildCombinedSelector(
  safeSelector: string,
  mode: 'video' | 'audio',
  requestedHeight: number | null,
  hasFfmpeg: boolean
): string {
  const parts: string[] = [];
  const pushUnique = (s: string) => {
    const trimmed = s.trim();
    if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
  };

  if (mode === 'audio') {
    pushUnique(safeSelector);
    pushUnique('bestaudio[ext=m4a]');
    pushUnique('bestaudio[acodec^=mp4a]');
    pushUnique('bestaudio[acodec^=opus]');
    pushUnique('bestaudio/best');
    return parts.join('/');
  }

  // Strip trailing generic "/best" only when we want to insert smarter same-resolution fallbacks before it
  const stripped = safeSelector.replace(/\/best$/i, '');
  if (stripped && stripped !== safeSelector) {
    pushUnique(stripped);
  } else {
    pushUnique(safeSelector);
  }

  if (hasFfmpeg) {
    if (requestedHeight) {
      pushUnique(`bestvideo[height<=${requestedHeight}][vcodec^=avc1]+bestaudio[ext=m4a]`);
      pushUnique(`bestvideo[height<=${requestedHeight}]+bestaudio[ext=m4a]`);
      pushUnique(`bestvideo[height<=${requestedHeight}]+bestaudio[acodec^=mp4a]`);
      pushUnique(`bestvideo[height<=${requestedHeight}]+bestaudio[acodec^=opus]`);
      pushUnique(`bestvideo[height<=${requestedHeight}]+bestaudio`);
      pushUnique(`best[height<=${requestedHeight}]`);
    }
    pushUnique('bestvideo+bestaudio[ext=m4a]');
    pushUnique('bestvideo+bestaudio[acodec^=mp4a]');
    pushUnique('bestvideo+bestaudio[acodec^=opus]');
    pushUnique('bestvideo+bestaudio');
  }
  pushUnique('best[ext=mp4]');
  pushUnique('best');
  return parts.join('/');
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
  http_headers?: Record<string, unknown>;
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
  url?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  filesize?: number;
  filesize_approx?: number;
  http_headers?: Record<string, unknown>;
  formats?: RawYtDlpFormat[];
  requested_formats?: RawYtDlpFormat[];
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
    .filter(
      (f) =>
        f.acodec &&
        f.acodec !== 'none' &&
        !f.acodec.toLowerCase().includes('iamf') &&
        (!f.vcodec || f.vcodec === 'none')
    )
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
          ? `${formatId}+bestaudio[ext=m4a]/${formatId}+bestaudio[acodec^=mp4a]/${formatId}+bestaudio/best`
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

function describeYouTubeError(
  errMsg: string,
  hasCookies: boolean,
  cookieFormatInvalid: boolean
): string {
  if (/ENOSPC|No space left on device|unable to write data/i.test(errMsg)) {
    return 'O servidor ficou sem espaço temporário para processar este vídeo. Tente novamente em instantes ou escolha áudio / uma qualidade menor (480p ou 720p).';
  }
  if (cookieFormatInvalid) {
    return 'A variável YT_DLP_COOKIES está preenchida, mas o conteúdo não foi reconhecido no formato Netscape (cookies.txt). Cole novamente o arquivo completo exportado pelo navegador.';
  }
  if (/Video unavailable|Private video|This video has been removed|not available in your country/i.test(errMsg)) {
    return 'Este vídeo está indisponível, privado ou restrito para reprodução externa no YouTube.';
  }
  if (/Sign in to confirm|not a bot|LOGIN_REQUIRED/i.test(errMsg)) {
    return hasCookies
      ? 'O YouTube pediu verificação adicional para o IP deste servidor em nuvem mesmo com cookies ativos. Tente exportar novos cookies em uma janela anônima ou configurar YT_DLP_PROXY.'
      : 'Este servidor em nuvem ainda não possui cookies autenticados configurados para o YouTube. Configure YT_DLP_COOKIES (na Vercel ou .env) para liberar os downloads.';
  }
  if (/Unable to download API page:\s*HTTP Error 403/i.test(errMsg)) {
    return 'O YouTube bloqueou temporariamente a requisição deste servidor (erro 403). Tente novamente em instantes ou use um proxy em YT_DLP_PROXY.';
  }
  if (/Requested format is not available/i.test(errMsg)) {
    return 'O YouTube não liberou formatos de vídeo/áudio compatíveis para este servidor no momento.';
  }
  return hasCookies
    ? 'Não foi possível extrair os formatos deste vídeo do YouTube agora. Tente novamente em alguns segundos.'
    : 'Este servidor em nuvem ainda não possui cookies autenticados configurados para o YouTube. Configure YT_DLP_COOKIES (na Vercel ou .env) para liberar os downloads.';
}

async function fetchYouTubeOEmbedFallback(
  url: string,
  hasCookies: boolean,
  customBlockReason?: string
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

    const blockReason =
      customBlockReason ||
      (hasCookies
        ? 'O YouTube pediu verificação adicional para o IP deste servidor em nuvem mesmo com cookies ativos. Tente exportar novos cookies em uma janela anônima ou configurar YT_DLP_PROXY.'
        : 'Este servidor em nuvem ainda não possui cookies autenticados configurados para o YouTube. Cole o conteúdo do seu cookies.txt na variável de ambiente YT_DLP_COOKIES (na Vercel ou .env) para liberar os downloads de vídeo e áudio do YouTube.');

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

  app.get('/api/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ status: 'ok' });
  });

  app.get('/sitemap.xml', (req: Request, res: Response) => {
    let baseUrl = '';
    const configuredUrl = process.env.APP_URL?.trim();
    if (configuredUrl) {
      try {
        const parsed = new URL(configuredUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          baseUrl = parsed.origin;
        }
      } catch {
        // ignore invalid APP_URL
      }
    }
    if (!baseUrl) {
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const proto = forwardedProto === 'http' || forwardedProto === 'https' ? forwardedProto : req.protocol || 'https';
      const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
        baseUrl = `${proto}://${rawHost}`;
      }
    }
    if (!baseUrl) {
      res.status(404).type('text/plain').send('Site URL unavailable');
      return;
    }

    const lastmod = new Date().toISOString().slice(0, 10);
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      '  <url>',
      `    <loc>${baseUrl}/</loc>`,
      `    <lastmod>${lastmod}</lastmod>`,
      '    <changefreq>weekly</changefreq>',
      '    <priority>1.0</priority>',
      '  </url>',
      '</urlset>',
      '',
    ].join('\n');

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(xml);
  });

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

      let lastCookieFormatInvalid = false;
      let lastHasCookies = false;

      const runAnalyze = async (extraArgs: string[] = []) => {
        const envCtx = getExtractorEnvArgs();
        lastCookieFormatInvalid = envCtx.cookieFormatInvalid;
        lastHasCookies = envCtx.hasCookies;
        const tmpBase = path.resolve(os.tmpdir());
        const analyzeDir = path.resolve(tmpBase, `adrtube-an-${crypto.randomUUID()}`);
        try {
          fs.mkdirSync(analyzeDir, { recursive: true });
          activeJobDirs.add(analyzeDir);
          const baseArgs = [
            '--dump-json',
            '--no-playlist',
            '--no-warnings',
            '--no-cache-dir',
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
            maxBuffer: 25 * 1024 * 1024,
            env: buildChildEnvWithTmp(analyzeDir),
          });
          return { info: JSON.parse(stdout) as RawYtDlpInfo, hasCookies: envCtx.hasCookies };
        } finally {
          activeJobDirs.delete(analyzeDir);
          try {
            if (fs.existsSync(analyzeDir)) {
              fs.rmSync(analyzeDir, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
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
          if (isNoSpaceError(firstErr)) {
            clearDownloadCache();
            cleanupOrphanTmpFiles(true);
          }
          if (platform === 'youtube') {
            analyzed = await runAnalyze([
              '--extractor-args',
              lastHasCookies
                ? 'youtube:player_client=web,mweb,tv'
                : 'youtube:player_client=ios,android_vr,mweb',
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

        if (isNoSpaceError(execErr)) {
          clearDownloadCache();
          cleanupOrphanTmpFiles(true);
        }

        if (platform === 'youtube') {
          const reason = describeYouTubeError(errMsg, lastHasCookies || hasCookies, lastCookieFormatInvalid);
          const ytFallback = await fetchYouTubeOEmbedFallback(
            url,
            lastHasCookies || hasCookies,
            reason
          );
          if (ytFallback) {
            res.json(ytFallback);
            return;
          }
          res.status(422).json({ error: reason });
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

  const pruneDownloadCache = (preserveCacheKey?: string) => {
    try {
      if (!fs.existsSync(DOWNLOAD_CACHE_DIR)) return;
      const now = Date.now();
      const entries = fs.readdirSync(DOWNLOAD_CACHE_DIR, { withFileTypes: true });
      const aged: Array<{ key: string; dir: string; mtimeMs: number; size: number }> = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullDir = path.join(DOWNLOAD_CACHE_DIR, entry.name);
        if (pendingExtractions.has(entry.name)) continue;
        try {
          const st = fs.statSync(fullDir);
          if (entry.name !== preserveCacheKey && now - st.mtimeMs > DOWNLOAD_CACHE_TTL_MS) {
            fs.rmSync(fullDir, { recursive: true, force: true });
          } else {
            aged.push({
              key: entry.name,
              dir: fullDir,
              mtimeMs: st.mtimeMs,
              size: getDirectorySizeBytes(fullDir),
            });
          }
        } catch {
          // ignore
        }
      }

      // Evict oldest entries until both count and total byte budgets are respected
      aged.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let totalBytes = aged.reduce((sum, item) => sum + item.size, 0);
      let count = aged.length;

      for (const item of aged) {
        if (count <= DOWNLOAD_CACHE_MAX_FILES && totalBytes <= DOWNLOAD_CACHE_MAX_TOTAL_BYTES) {
          break;
        }
        if (item.key === preserveCacheKey) continue;
        try {
          fs.rmSync(item.dir, { recursive: true, force: true });
          totalBytes -= item.size;
          count -= 1;
        } catch {
          // ignore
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

  const tryZeroDiskStream = async (opts: {
    url: string;
    platform: Platform;
    mode: 'video' | 'audio';
    safeSelector: string;
    requestedHeight: number | null;
    title: string;
    rawExt?: 'mp4' | 'mp3' | 'm4a';
    req: Request;
    res: Response;
  }): Promise<{ status: 'streamed' | 'fallback' | 'error'; error?: string }> => {
    const { url, platform, mode, safeSelector, requestedHeight, title, rawExt, res } = opts;
    if (mode === 'audio' && rawExt !== 'm4a') return { status: 'fallback' };

    let tmpWorkDir: string | null = null;
    let cleanupCookies: (() => void) | null = null;
    const abortCtrl = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortCtrl.abort();
      }
    };
    res.once('close', onClientClose);

    try {
      const needsFfmpeg =
        safeSelector.includes('+') ||
        safeSelector.includes('bestvideo') ||
        (requestedHeight !== null && requestedHeight > 720);

      const [binary, ffmpegPath] = await Promise.all([
        ensureYtDlpBinary(),
        needsFfmpeg ? ensureFfmpegBinary() : Promise.resolve(detectFfmpegPath()),
      ]);

      const tmpBase = path.resolve(os.tmpdir());
      tmpWorkDir = path.resolve(tmpBase, `adrtube-zd-${crypto.randomUUID()}`);
      if (!tmpWorkDir.startsWith(tmpBase + path.sep)) return { status: 'fallback' };
      fs.mkdirSync(tmpWorkDir, { recursive: true });
      activeJobDirs.add(tmpWorkDir);

      const envCtx = getExtractorEnvArgs();
      cleanupCookies = envCtx.cleanup;
      const { args: envArgs, hasCookies, cookieFormatInvalid } = envCtx;
      const childEnv = buildChildEnvWithTmp(tmpWorkDir);

      const combinedSelector = buildCombinedSelector(
        safeSelector,
        mode,
        requestedHeight,
        Boolean(ffmpegPath)
      );

      const clientAttempts: string[][] =
        platform === 'youtube'
          ? [
              [],
              [
                '--extractor-args',
                hasCookies
                  ? 'youtube:player_client=web,mweb,tv'
                  : 'youtube:player_client=ios,android_vr,mweb',
              ],
            ]
          : [[]];

      let resolvedInfo: RawYtDlpInfo | null = null;
      let lastProbeErr = '';
      for (const clientExtra of clientAttempts) {
        if (abortCtrl.signal.aborted) break;
        try {
          const args = [
            '--dump-single-json',
            '--no-playlist',
            '--no-warnings',
            '--no-cache-dir',
            '--no-check-certificates',
            '--js-runtimes',
            `node:${process.execPath}`,
            ...envArgs,
            ...clientExtra,
            '-f',
            combinedSelector,
            '-S',
            'vcodec:h264,acodec:aac,ext:mp4:m4a',
            '--',
            url,
          ];
          const { stdout } = await execFileAsync(binary, args, {
            timeout: 25000,
            maxBuffer: 25 * 1024 * 1024,
            env: childEnv,
            signal: abortCtrl.signal,
          });
          const parsed = JSON.parse(stdout) as RawYtDlpInfo;
          if (
            (Array.isArray(parsed.requested_formats) && parsed.requested_formats.length >= 2) ||
            typeof parsed.url === 'string'
          ) {
            resolvedInfo = parsed;
            break;
          }
        } catch (probeErr) {
          lastProbeErr =
            probeErr instanceof Error
              ? `${probeErr.message} ${(probeErr as { stderr?: string }).stderr || ''}`
              : String(probeErr);
          if (abortCtrl.signal.aborted) break;
          // Try next player_client fallback
        }
      }

      // yt-dlp metadata extraction is done — free cookies and _MEI* temp dir immediately!
      cleanupCookies();
      cleanupCookies = null;
      if (tmpWorkDir) {
        activeJobDirs.delete(tmpWorkDir);
        fs.rmSync(tmpWorkDir, { recursive: true, force: true });
        tmpWorkDir = null;
      }

      if (abortCtrl.signal.aborted) {
        return { status: 'streamed' };
      }

      if (!resolvedInfo) {
        if (
          platform === 'youtube' &&
          (cookieFormatInvalid ||
            /Sign in to confirm|not a bot|LOGIN_REQUIRED|Unable to download API page:\s*HTTP Error 403|Requested format is not available|Video unavailable/i.test(
              lastProbeErr
            ))
        ) {
          return {
            status: 'error',
            error: describeYouTubeError(lastProbeErr, hasCookies, cookieFormatInvalid),
          };
        }
        return { status: 'fallback' };
      }

      const sendChunkedHeaders = (
        outExt: string,
        contentType: string,
        estimatedBytes: number | null
      ) => {
        if (res.headersSent) return;
        const downloadName = sanitizeFilename(title, outExt);
        res.status(200);
        res.setHeader('Content-Type', contentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('X-Output-Ext', outExt);
        if (estimatedBytes && Number.isFinite(estimatedBytes) && estimatedBytes > 0) {
          res.setHeader('X-Media-Size', String(Math.round(estimatedBytes)));
        }
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
        res.setHeader(
          'Access-Control-Expose-Headers',
          'Content-Length, Content-Range, Accept-Ranges, ETag, X-Media-Size, X-Output-Ext'
        );
        res.flushHeaders();
      };

      // Case A: Split adaptive video + audio tracks (YouTube 1080p / 1440p 2K / 2160p 4K)
      if (Array.isArray(resolvedInfo.requested_formats) && resolvedInfo.requested_formats.length >= 2) {
        if (!ffmpegPath) return { status: 'fallback' };
        const videoFmt =
          resolvedInfo.requested_formats.find((f) => f.vcodec && f.vcodec !== 'none') ??
          resolvedInfo.requested_formats[0];
        const audioFmt =
          resolvedInfo.requested_formats.find(
            (f) => f !== videoFmt && f.acodec && f.acodec !== 'none'
          ) ?? resolvedInfo.requested_formats[1];

        const safeVideoUrl = isSafeUpstreamStreamUrl(videoFmt?.url);
        const safeAudioUrl = isSafeUpstreamStreamUrl(audioFmt?.url);
        if (!safeVideoUrl || !safeAudioUrl) return { status: 'fallback' };

        const mux = chooseMuxContainer(videoFmt, audioFmt);
        const vSize =
          videoFmt.filesize ?? videoFmt.filesize_approx ?? null;
        const aSize =
          audioFmt.filesize ?? audioFmt.filesize_approx ?? null;
        const estimatedBytes =
          vSize !== null || aSize !== null ? (vSize ?? 0) + (aSize ?? 0) : null;

        const vPump = createUpstreamMediaStream(
          safeVideoUrl,
          videoFmt.http_headers ?? resolvedInfo.http_headers,
          vSize,
          abortCtrl.signal
        );
        const aPump = createUpstreamMediaStream(
          safeAudioUrl,
          audioFmt.http_headers ?? resolvedInfo.http_headers,
          aSize,
          abortCtrl.signal
        );

        const ffmpegArgs: string[] = [
          '-loglevel',
          'error',
          '-y',
          '-i',
          'pipe:3',
          '-i',
          'pipe:4',
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
        ];
        if (mux.strictExperimental) {
          ffmpegArgs.push('-strict', '-2');
        }
        if (mux.format === 'mp4') {
          ffmpegArgs.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof');
        }
        ffmpegArgs.push('-f', mux.format, 'pipe:1');

        const ffmpeg = spawn(ffmpegPath, ffmpegArgs, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        });

        let ffmpegStderr = '';
        ffmpeg.stderr?.on('data', (chunk: Buffer) => {
          if (ffmpegStderr.length < 4000) ffmpegStderr += chunk.toString();
        });

        const pipe3 = ffmpeg.stdio[3] as Writable | null;
        const pipe4 = ffmpeg.stdio[4] as Writable | null;
        if (!pipe3 || !pipe4 || !ffmpeg.stdout) {
          vPump.cancel();
          aPump.cancel();
          ffmpeg.kill('SIGKILL');
          return { status: 'fallback' };
        }

        const swallowPipeErr = () => undefined;
        pipe3.on('error', swallowPipeErr);
        pipe4.on('error', swallowPipeErr);

        let upstreamFailed = false;
        let sentAnyByte = false;
        const onAbortKill = () => {
          vPump.cancel();
          aPump.cancel();
          if (ffmpeg.exitCode === null && !ffmpeg.killed) {
            ffmpeg.kill('SIGKILL');
          }
        };
        abortCtrl.signal.addEventListener('abort', onAbortKill, { once: true });

        const failUpstream = (label: string, err: unknown) => {
          if (abortCtrl.signal.aborted || res.writableEnded) return;
          upstreamFailed = true;
          console.error(`[zero-disk] ${label} pipe error:`, err instanceof Error ? err.message : err);
          vPump.cancel();
          aPump.cancel();
          if (ffmpeg.exitCode === null && !ffmpeg.killed) {
            ffmpeg.kill('SIGKILL');
          }
          pipe3.destroy();
          pipe4.destroy();
        };

        pipeline(vPump.stream, pipe3).catch((err) => failUpstream('video', err));
        pipeline(aPump.stream, pipe4).catch((err) => failUpstream('audio', err));

        const stdout = ffmpeg.stdout;
        let drainHandler: (() => void) | null = null;
        const clearDrain = () => {
          if (drainHandler) {
            res.removeListener('drain', drainHandler);
            drainHandler = null;
          }
        };

        await new Promise<void>((resolve, reject) => {
          const onData = (chunk: Buffer) => {
            if (upstreamFailed || abortCtrl.signal.aborted || res.destroyed) return;
            if (!sentAnyByte && chunk.byteLength > 0) {
              sentAnyByte = true;
              sendChunkedHeaders(mux.ext, mux.contentType, estimatedBytes);
            }
            if (!res.writableEnded && !res.destroyed) {
              if (!res.write(chunk)) {
                stdout.pause();
                clearDrain();
                drainHandler = () => {
                  drainHandler = null;
                  if (!upstreamFailed && !abortCtrl.signal.aborted) {
                    stdout.resume();
                  }
                };
                res.once('drain', drainHandler);
              }
            }
          };

          stdout.on('data', onData);
          ffmpeg.once('error', (err) => {
            clearDrain();
            reject(err);
          });
          ffmpeg.once('close', (code) => {
            clearDrain();
            abortCtrl.signal.removeEventListener('abort', onAbortKill);
            vPump.cancel();
            aPump.cancel();
            if (code === 0 && sentAnyByte && !upstreamFailed) {
              if (!res.writableEnded && !res.destroyed) res.end();
              resolve();
            } else if (abortCtrl.signal.aborted) {
              if (!res.writableEnded && !res.destroyed) res.destroy();
              resolve();
            } else {
              reject(
                new Error(
                  upstreamFailed
                    ? 'A conexão com a origem da mídia caiu durante a transferência.'
                    : ffmpegStderr.trim() || `FFmpeg encerrou com código ${code} sem dados.`
                )
              );
            }
          });
        }).catch((err) => {
          console.error('[zero-disk] ffmpeg mux failed:', err instanceof Error ? err.message : err);
          if (sentAnyByte) {
            if (!res.writableEnded && !res.destroyed) res.destroy();
            return;
          }
          throw err;
        });

        return { status: sentAnyByte || res.headersSent ? 'streamed' : 'fallback' };
      }

      // Case B: Single pre-muxed direct stream (e.g. progressive 360p/720p MP4, M4A audio, TikTok, Facebook, Instagram)
      const safeDirectUrl = isSafeUpstreamStreamUrl(resolvedInfo.url);
      if (!safeDirectUrl) return { status: 'fallback' };

      const directSize = resolvedInfo.filesize ?? resolvedInfo.filesize_approx ?? null;
      const directExt =
        mode === 'audio'
          ? 'm4a'
          : resolvedInfo.ext === 'webm'
            ? 'webm'
            : 'mp4';
      const directContentType =
        directExt === 'm4a'
          ? 'audio/mp4'
          : directExt === 'webm'
            ? 'video/webm'
            : 'video/mp4';

      const pump = createUpstreamMediaStream(
        safeDirectUrl,
        resolvedInfo.http_headers,
        directSize,
        abortCtrl.signal
      );

      let sentAnyByte = false;
      try {
        for await (const chunk of pump.stream) {
          if (abortCtrl.signal.aborted || res.destroyed) break;
          if (!sentAnyByte && chunk.byteLength > 0) {
            sentAnyByte = true;
            sendChunkedHeaders(directExt, directContentType, directSize);
          }
          if (!res.writableEnded && !res.destroyed) {
            if (!res.write(chunk)) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  res.removeListener('drain', done);
                  res.removeListener('close', done);
                  resolve();
                };
                res.once('drain', done);
                res.once('close', done);
              });
            }
          }
        }
        if (sentAnyByte && !res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch (err) {
        pump.cancel();
        console.error('[zero-disk] direct stream failed:', err instanceof Error ? err.message : err);
        if (!sentAnyByte) return { status: 'fallback' };
        if (!res.writableEnded && !res.destroyed) res.destroy();
      }
      return { status: sentAnyByte || res.headersSent ? 'streamed' : 'fallback' };
    } catch (err) {
      console.error('[zero-disk] fallback triggered:', err instanceof Error ? err.message : err);
      return { status: 'fallback' };
    } finally {
      res.removeListener('close', onClientClose);
      cleanupCookies?.();
      if (tmpWorkDir) {
        activeJobDirs.delete(tmpWorkDir);
        try {
          if (fs.existsSync(tmpWorkDir)) {
            fs.rmSync(tmpWorkDir, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    }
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
        /^[a-zA-Z0-9_+\[\]<>=/^.-]{1,180}$/.test(rawSelector) && !rawSelector.startsWith('-')
          ? rawSelector
          : mode === 'audio'
            ? 'bestaudio/best'
            : canProvideFfmpeg()
              ? 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best'
              : 'best[ext=mp4]/best';

      const requestedHeight = extractRequestedHeight(req.query.height, safeSelector);
      const isAdaptiveHighRes =
        mode === 'video' &&
        (safeSelector.includes('+') ||
          safeSelector.includes('bestvideo') ||
          (requestedHeight !== null && requestedHeight > 720));

      const cacheKey = crypto
        .createHash('sha256')
        .update(`${url}|${mode}|${safeSelector}|${rawExt}|${rawBitrate}`)
        .digest('hex')
        .slice(0, 24);

      cleanupOrphanTmpFiles(false);
      fs.mkdirSync(DOWNLOAD_CACHE_DIR, { recursive: true });
      pruneDownloadCache(cacheKey);

      const cacheDir = path.resolve(DOWNLOAD_CACHE_DIR, cacheKey);
      if (!cacheDir.startsWith(DOWNLOAD_CACHE_DIR + path.sep)) {
        res.status(500).json({ error: 'Erro interno ao alocar diretório de cache.' });
        return;
      }

      let prepared = readCachedMedia(cacheDir);
      let attemptedZeroDisk = false;

      if (!prepared) {
        // Free maximum /tmp space on Vercel before starting a fresh extraction
        const freeBytesBefore = getTmpFreeBytes();
        const tightTmp =
          IS_VERCEL ||
          (freeBytesBefore !== null && freeBytesBefore < MIN_FREE_TMP_BYTES_FOR_DOWNLOAD);

        if (tightTmp) {
          cleanupOrphanTmpFiles(true);
          clearDownloadCache(cacheKey);
        }

        // Prefer zero-disk single-process streaming for video on Vercel, tight /tmp,
        // or split adaptive high-resolution YouTube streams (1080p / 1440p 2K / 2160p 4K)
        if (mode === 'video' && (tightTmp || isAdaptiveHighRes)) {
          attemptedZeroDisk = true;
          const zdResult = await tryZeroDiskStream({
            url,
            platform,
            mode,
            safeSelector,
            requestedHeight,
            title,
            req,
            res,
          });
          if (zdResult.status === 'streamed' || res.headersSent) {
            return;
          }
          if (zdResult.status === 'error') {
            res.status(422).json({ error: zdResult.error || 'Falha ao extrair este formato do YouTube.' });
            return;
          }
        }

        let inflight = pendingExtractions.get(cacheKey);
        if (!inflight) {
          inflight = (async (): Promise<CachedMediaResult> => {
            let jobWorkDir: string | null = null;
            let jobCleanupCookies: (() => void) | null = null;
            let keepJobDirForStream = false;

            try {
              const needsFfmpeg = mode === 'audio' || isAdaptiveHighRes;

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
              activeJobDirs.add(jobDir);

              const childEnv = buildChildEnvWithTmp(jobDir);
              const outputTemplate = path.join(jobDir, 'media.%(ext)s');
              const envCtx = getExtractorEnvArgs();
              jobCleanupCookies = envCtx.cleanup;
              const { args: envArgs, hasCookies, cookieFormatInvalid } = envCtx;

              const runYtDlpToDisk = async (
                selectorToUse: string,
                extraClientArgs: string[]
              ): Promise<string> => {
                const args: string[] = [
                  '--no-playlist',
                  '--no-warnings',
                  '--no-cache-dir',
                  '--no-check-certificates',
                  '--js-runtimes',
                  `node:${process.execPath}`,
                  ...envArgs,
                  ...extraClientArgs,
                ];

                if (ffmpegPath) {
                  args.push('--ffmpeg-location', ffmpegPath);
                }

                if (mode === 'audio') {
                  if (rawExt === 'm4a' || !ffmpegPath) {
                    args.push('-f', selectorToUse);
                    if (ffmpegPath) {
                      args.push('--write-thumbnail', '--convert-thumbnails', 'jpg', '--add-metadata');
                    }
                  } else {
                    const qualityArg = rawBitrate === '320' ? '0' : rawBitrate === '192' ? '2' : '5';
                    args.push(
                      '-f',
                      selectorToUse,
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
                  args.push(
                    '-f',
                    selectorToUse,
                    '--merge-output-format',
                    'mp4',
                    '-S',
                    'vcodec:h264,acodec:aac,ext:mp4:m4a'
                  );
                } else {
                  args.push('-f', selectorToUse, '-S', 'ext:mp4:m4a');
                }

                args.push('-o', outputTemplate, '--', url);

                const child = spawn(binary, args, { shell: false, env: childEnv });
                let stderrLog = '';
                child.stderr.on('data', (chunk: Buffer) => {
                  if (stderrLog.length < 4000) {
                    stderrLog += chunk.toString();
                  }
                });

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
                return stderrLog;
              };

              const combinedSelector = buildCombinedSelector(
                safeSelector,
                mode,
                requestedHeight,
                Boolean(ffmpegPath)
              );
              const clientAttempts: string[][] =
                platform === 'youtube'
                  ? [
                      [],
                      [
                        '--extractor-args',
                        hasCookies
                          ? 'youtube:player_client=web,mweb,tv'
                          : 'youtube:player_client=ios,android_vr,mweb',
                      ],
                    ]
                  : [[]];

              let succeeded = false;
              let lastErr: unknown = null;
              let lastStderr = '';

              for (const clientExtra of clientAttempts) {
                try {
                  await runYtDlpToDisk(combinedSelector, clientExtra);
                  succeeded = true;
                  break;
                } catch (attemptErr) {
                  lastErr = attemptErr;
                  lastStderr = attemptErr instanceof Error ? attemptErr.message : String(attemptErr);
                  if (isNoSpaceError(lastStderr) || isNoSpaceError(attemptErr)) {
                    break;
                  }
                }
              }

              if (!succeeded) {
                if (isNoSpaceError(lastStderr) || isNoSpaceError(lastErr)) {
                  clearDownloadCache();
                  cleanupOrphanTmpFiles(true);
                  const noSpaceErr = new Error(
                    'O servidor ficou sem espaço temporário para concluir este download (limite da hospedagem). Tente uma qualidade menor (como 480p ou 720p) ou baixe em áudio.'
                  ) as Error & { code?: string };
                  noSpaceErr.code = 'ENOSPC';
                  throw noSpaceErr;
                }

                if (platform === 'youtube') {
                  if (
                    cookieFormatInvalid ||
                    /Sign in to confirm|not a bot|LOGIN_REQUIRED|Unable to download API page:\s*HTTP Error 403/i.test(
                      lastStderr
                    )
                  ) {
                    throw new Error(
                      describeYouTubeError(lastStderr, hasCookies, cookieFormatInvalid)
                    );
                  }
                  throw lastErr instanceof Error
                    ? lastErr
                    : new Error('Falha ao extrair este formato do YouTube.');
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
                  throw lastErr instanceof Error
                    ? lastErr
                    : new Error('Falha ao extrair este formato.');
                }

                const safeUrl = isSafeDirectCdnUrl(fallbackStreamUrl);
                if (!safeUrl) {
                  throw lastErr instanceof Error
                    ? lastErr
                    : new Error('URL de mídia não permitida.');
                }

                const upstream = await fetch(safeUrl, { signal: AbortSignal.timeout(25000) });
                if (!upstream.ok || !upstream.body) {
                  throw lastErr instanceof Error
                    ? lastErr
                    : new Error('Não foi possível acessar o arquivo de mídia.');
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
                  } finally {
                    fs.rmSync(coverPath, { force: true });
                  }
                } else {
                  fs.rmSync(coverPath, { force: true });
                }
              }

              const stat = fs.statSync(targetFile);
              const actualExt = path.extname(targetFile).replace('.', '') || rawExt;
              const etag = `${cacheKey}-${stat.size}-${Math.floor(stat.mtimeMs)}`;

              // Stream large files directly and delete right after response to avoid filling Vercel /tmp
              const freeAfter = getTmpFreeBytes();
              const shouldCache =
                stat.size <= DOWNLOAD_CACHE_MAX_SINGLE_FILE_BYTES &&
                (freeAfter === null || freeAfter > 40 * 1024 * 1024);

              if (!shouldCache) {
                keepJobDirForStream = true;
                return {
                  cacheDir,
                  filePath: targetFile,
                  actualExt,
                  size: stat.size,
                  etag,
                  ephemeral: true,
                  cleanupDir: jobDir,
                };
              }

              const cachedFilename = `media.${actualExt}`;
              if (fs.existsSync(cacheDir)) {
                fs.rmSync(cacheDir, { recursive: true, force: true });
              }
              fs.mkdirSync(cacheDir, { recursive: true });
              const cachedFilePath = path.join(cacheDir, cachedFilename);
              fs.renameSync(targetFile, cachedFilePath);

              fs.writeFileSync(
                path.join(cacheDir, 'meta.json'),
                JSON.stringify({
                  filename: cachedFilename,
                  actualExt,
                  size: stat.size,
                  etag,
                })
              );

              pruneDownloadCache(cacheKey);

              return {
                cacheDir,
                filePath: cachedFilePath,
                actualExt,
                size: stat.size,
                etag,
              };
            } finally {
              if (!keepJobDirForStream && jobWorkDir) {
                activeJobDirs.delete(jobWorkDir);
                if (fs.existsSync(jobWorkDir)) {
                  fs.rmSync(jobWorkDir, { recursive: true, force: true });
                }
              }
              jobCleanupCookies?.();
            }
          })().finally(() => {
            pendingExtractions.delete(cacheKey);
          });

          pendingExtractions.set(cacheKey, inflight);
        }

        try {
          prepared = await inflight;
        } catch (inflightErr) {
          if (
            isNoSpaceError(inflightErr) &&
            (mode === 'video' || (mode === 'audio' && rawExt === 'm4a')) &&
            !attemptedZeroDisk
          ) {
            clearDownloadCache();
            cleanupOrphanTmpFiles(true);
            const zdRetry = await tryZeroDiskStream({
              url,
              platform,
              mode,
              safeSelector,
              requestedHeight,
              title,
              rawExt,
              req,
              res,
            });
            if (zdRetry.status === 'streamed' || res.headersSent) {
              return;
            }
            if (zdRetry.status === 'error') {
              res.status(422).json({ error: zdRetry.error || 'Falha ao extrair este formato do YouTube.' });
              return;
            }
          }
          throw inflightErr;
        }
      }

      const cleanupEphemeral = () => {
        if (prepared?.ephemeral && prepared.cleanupDir) {
          activeJobDirs.delete(prepared.cleanupDir);
          try {
            if (fs.existsSync(prepared.cleanupDir)) {
              fs.rmSync(prepared.cleanupDir, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
        }
      };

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
      const canUseRange = !prepared.ephemeral && (!ifRange || ifRange === prepared.etag);
      const byteRange = canUseRange
        ? parseByteRange(req.headers.range, prepared.size)
        : null;

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Accept-Ranges', prepared.ephemeral ? 'none' : 'bytes');
      res.setHeader('ETag', `"${prepared.etag}"`);
      res.setHeader('X-Media-Size', String(prepared.size));
      res.setHeader('X-Output-Ext', prepared.actualExt);
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, ETag, X-Media-Size, X-Output-Ext'
      );

      if (prepared.ephemeral) {
        res.once('close', cleanupEphemeral);
        res.once('finish', cleanupEphemeral);
      }

      if (byteRange) {
        const chunkLen = byteRange.end - byteRange.start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${byteRange.start}-${byteRange.end}/${prepared.size}`);
        res.setHeader('Content-Length', String(chunkLen));
        res.flushHeaders();
        const stream = fs.createReadStream(prepared.filePath, {
          start: byteRange.start,
          end: byteRange.end,
        });
        try {
          await pipeline(stream, res);
        } catch {
          cleanupEphemeral();
        }
        return;
      }

      res.setHeader('Content-Length', String(prepared.size));
      res.flushHeaders();
      const stream = fs.createReadStream(prepared.filePath);
      try {
        await pipeline(stream, res);
      } catch {
        cleanupEphemeral();
      }
    } catch (err: unknown) {
      if (isNoSpaceError(err)) {
        clearDownloadCache();
        cleanupOrphanTmpFiles(true);
      }
      console.error('[/api/download] error:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        const noSpace = isNoSpaceError(err);
        const message = noSpace
          ? 'O servidor ficou sem espaço temporário para concluir este download (limite da hospedagem). Tente uma qualidade menor (como 480p ou 720p) ou baixe em áudio.'
          : err instanceof Error
            ? err.message
            : 'Erro ao processar o download.';
        res.status(noSpace ? 507 : 400).json({ error: message });
      }
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[express] unhandled error:', err instanceof Error ? err.message : err);
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
    const noSpace = isNoSpaceError(err);
    const message = noSpace
      ? 'O servidor ficou sem espaço temporário para concluir este download (limite da hospedagem). Tente uma qualidade menor (como 480p ou 720p) ou baixe em áudio.'
      : err instanceof Error
        ? err.message
        : 'Erro interno no servidor.';
    res.status(noSpace ? 507 : 500).json({ error: message });
  });

  return app;
}
