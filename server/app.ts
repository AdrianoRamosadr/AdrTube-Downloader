import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import type { Express, Request, Response } from 'express';
import type { AnalyzedVideo, Platform, VideoFormatOption } from '../src/types.ts';

const execFileAsync = promisify(execFile);

const YTDLP_FILENAME = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const YTDLP_TMP_PATH = path.resolve(os.tmpdir(), YTDLP_FILENAME);

function detectFfmpegPath(): string | undefined {
  if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
  if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  return undefined;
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
    throw new Error('Informe uma URL válida do YouTube ou Facebook.');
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
      'Domínio não suportado. Utilize links públicos do YouTube (youtube.com, youtu.be) ou Facebook (facebook.com, fb.watch).'
    );
  }

  return { url: parsed.toString(), platform };
}

function getExtractorEnvArgs(): string[] {
  const args: string[] = [];

  const cookiesRaw = process.env.YT_DLP_COOKIES?.trim();
  const cookiesPath = process.env.YT_DLP_COOKIES_PATH?.trim();

  if (cookiesRaw) {
    const tmpCookiesPath = path.resolve(os.tmpdir(), 'adrtube-cookies.txt');
    try {
      const existing = fs.existsSync(tmpCookiesPath)
        ? fs.readFileSync(tmpCookiesPath, 'utf8')
        : null;
      if (existing !== cookiesRaw) {
        fs.writeFileSync(tmpCookiesPath, cookiesRaw, { mode: 0o600 });
      }
      args.push('--cookies', tmpCookiesPath);
    } catch {
      // ignore temp write failure
    }
  } else if (cookiesPath) {
    const resolved = path.resolve(cookiesPath);
    if (fs.existsSync(resolved)) {
      args.push('--cookies', resolved);
    }
  }

  const proxyRaw = process.env.YT_DLP_PROXY?.trim();
  if (proxyRaw) {
    try {
      const parsedProxy = new URL(proxyRaw);
      if (
        parsedProxy.protocol === 'http:' ||
        parsedProxy.protocol === 'https:' ||
        parsedProxy.protocol === 'socks5:' ||
        parsedProxy.protocol === 'socks4:'
      ) {
        args.push('--proxy', parsedProxy.toString());
      }
    } catch {
      // ignore invalid proxy URL
    }
  }

  return args;
}

function isSafeDirectCdnUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const h = parsed.hostname.toLowerCase();
    if (h.endsWith('.fbcdn.net') || h.endsWith('.fbsbx.com')) {
      return parsed.toString();
    }
    return null;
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

function isAllowedThumbnailHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'i.ytimg.com' ||
    h === 'i9.ytimg.com' ||
    h === 'img.youtube.com' ||
    h === 'lookaside.fbsbx.com' ||
    h.endsWith('.fbcdn.net') ||
    h.endsWith('.ytimg.com')
  );
}

function extractYouTubeId(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    if (u.hostname.includes('youtu.be')) {
      return u.pathname.split('/').filter(Boolean)[0] || null;
    }
    if (u.searchParams.get('v')) {
      return u.searchParams.get('v');
    }
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') {
      return parts[1] || null;
    }
    return null;
  } catch {
    return null;
  }
}

interface RawYtDlpFormat {
  format_id?: string;
  ext?: string;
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
  const seenHeights = new Set<number>();

  // Filter usable video streams (Facebook combined mp4 streams omit vcodec/acodec fields)
  const videoCandidates = rawFormats
    .filter((f) => {
      if (!f.format_id) return false;
      if (f.vcodec === 'none') return false;
      if (!hasFfmpeg && f.acodec === 'none') return false;
      if (f.vcodec) return true;
      return f.ext === 'mp4' || f.format_id === 'hd' || f.format_id === 'sd';
    })
    .sort((a, b) => {
      const hDiff = (b.height ?? 0) - (a.height ?? 0);
      if (hDiff !== 0) return hDiff;
      const aIsHd = a.format_id === 'hd' ? 1 : 0;
      const bIsHd = b.format_id === 'hd' ? 1 : 0;
      if (bIsHd !== aIsHd) return bIsHd - aIsHd;
      const aHasAudio = a.acodec !== 'none' ? 1 : 0;
      const bHasAudio = b.acodec !== 'none' ? 1 : 0;
      if (bHasAudio !== aHasAudio) return bHasAudio - aHasAudio;
      return (b.tbr ?? 0) - (a.tbr ?? 0);
    });

  for (const f of videoCandidates) {
    const height = f.height ?? 0;
    const formatId = String(f.format_id);

    if (platform === 'facebook' && (formatId === 'hd' || formatId === 'sd' || height === 0)) {
      const key = height > 0 ? height : formatId === 'hd' ? 720 : 360;
      if (seenHeights.has(key)) continue;
      seenHeights.add(key);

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

    if (height < 144 || seenHeights.has(height)) continue;
    if (videoFormats.length >= 6) break;
    seenHeights.add(height);

    const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
    const qualityTag =
      height >= 2160
        ? '4K Ultra HD'
        : height >= 1440
          ? '2K Quad HD'
          : height >= 1080
            ? 'Full HD'
            : height >= 720
              ? 'HD'
              : 'SD';

    const videoTrackBytes =
      f.filesize ?? f.filesize_approx ?? (f.tbr ? estimateSize(f.tbr) : null);
    const totalEstimatedBytes =
      videoTrackBytes !== null
        ? videoTrackBytes + (!hasAudio ? bestAudioBytes : 0)
        : null;

    videoFormats.push({
      id: `mp4-${height}`,
      label: `${height}p ${qualityTag}`,
      resolution: `${height}p`,
      ext: 'mp4',
      mode: 'video',
      filesizeBytes: totalEstimatedBytes,
      fps: f.fps ? Math.round(f.fps) : null,
      vcodec: f.vcodec ?? null,
      acodec: f.acodec ?? null,
      hasAudio,
      needsMerge: !hasAudio,
      qualitySelector: hasFfmpeg
        ? `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`
        : `best[height<=${height}][ext=mp4]/best[height<=${height}]/best`,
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

async function fetchYouTubeOEmbedFallback(
  url: string,
  reason: string
): Promise<AnalyzedVideo | null> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
    const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      title?: string;
      author_name?: string;
      author_url?: string;
      thumbnail_url?: string;
    };
    const videoId = extractYouTubeId(url) || 'youtube';
    return {
      id: videoId,
      platform: 'youtube',
      title: data.title || 'Vídeo do YouTube',
      uploader: data.author_name || 'Canal do YouTube',
      uploaderUrl: data.author_url || null,
      durationSeconds: null,
      durationFormatted: '--:--',
      viewCount: null,
      thumbnailUrl: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      webpageUrl: url,
      videoFormats: [],
      audioFormats: [],
      streamBlockedByPlatform: true,
      blockReason: reason,
    };
  } catch {
    return null;
  }
}

export function createApiApp(): Express {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.post('/api/analyze', async (req: Request, res: Response) => {
    try {
      const { url: rawUrl, preferredPlatform } = req.body ?? {};
      const { url, platform } = validateAndClassifyUrl(rawUrl);

      if (
        (preferredPlatform === 'youtube' || preferredPlatform === 'facebook') &&
        preferredPlatform !== platform
      ) {
        const expectedName = preferredPlatform === 'youtube' ? 'YouTube' : 'Facebook';
        const actualName = platform === 'youtube' ? 'YouTube' : 'Facebook';
        res.status(400).json({
          error: `Você selecionou o modo ${expectedName}, mas o link informado é do ${actualName}. Altere o filtro para Automático ou ${actualName}.`,
        });
        return;
      }

      const binary = await ensureYtDlpBinary();
      const ffmpegPath = detectFfmpegPath();
      const baseArgs = [
        '--dump-json',
        '--no-playlist',
        '--no-warnings',
        '--no-check-certificates',
        '--js-runtimes',
        `node:${process.execPath}`,
        ...getExtractorEnvArgs(),
      ];

      const runYtDlpInfo = async (extraArgs: string[] = []): Promise<RawYtDlpInfo> => {
        const { stdout } = await execFileAsync(
          binary,
          [...baseArgs, ...extraArgs, '--', url],
          {
            timeout: 30000,
            maxBuffer: 15 * 1024 * 1024,
          }
        );
        return JSON.parse(stdout) as RawYtDlpInfo;
      };

      const buildAnalyzedPayload = async (info: RawYtDlpInfo): Promise<AnalyzedVideo> => {
        const { videoFormats, audioFormats } = buildCuratedFormats(
          info,
          platform,
          Boolean(ffmpegPath)
        );

        await Promise.all(
          videoFormats.map(async (fmt) => {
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
                // Keep null fallback if HEAD fails
              }
            }
          })
        );

        return {
          id: info.id || crypto.randomUUID(),
          platform,
          title: info.title || 'Vídeo sem título',
          uploader: info.uploader || info.channel || (platform === 'youtube' ? 'YouTube' : 'Facebook'),
          uploaderUrl: info.uploader_url || info.channel_url || null,
          durationSeconds: typeof info.duration === 'number' ? info.duration : null,
          durationFormatted: formatDuration(info.duration),
          viewCount: typeof info.view_count === 'number' ? info.view_count : null,
          thumbnailUrl: info.thumbnail || null,
          webpageUrl: info.webpage_url || url,
          videoFormats,
          audioFormats,
        };
      };

      try {
        const info = await runYtDlpInfo();
        res.json(await buildAnalyzedPayload(info));
        return;
      } catch (execErr: unknown) {
        let errMsg =
          execErr instanceof Error
            ? `${execErr.message} ${(execErr as { stderr?: string }).stderr || ''}`
            : String(execErr);

        if (platform === 'youtube' && /Sign in to confirm|bot/i.test(errMsg)) {
          // Retry once using mobile/alternate Innertube player clients
          try {
            const retryInfo = await runYtDlpInfo([
              '--extractor-args',
              'youtube:player_client=ios,android_vr,mweb',
            ]);
            res.json(await buildAnalyzedPayload(retryInfo));
            return;
          } catch (retryErr: unknown) {
            errMsg =
              retryErr instanceof Error
                ? `${retryErr.message} ${(retryErr as { stderr?: string }).stderr || ''}`
                : errMsg;
          }

          // Optional external Cobalt API fallback if configured on server
          const cobaltUrl = process.env.COBALT_API_URL?.trim();
          if (cobaltUrl) {
            try {
              const parsedCobalt = new URL(cobaltUrl);
              if (parsedCobalt.protocol === 'https:') {
                const cobaltHeaders: Record<string, string> = {
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                };
                if (process.env.COBALT_API_KEY?.trim()) {
                  cobaltHeaders.Authorization = `Api-Key ${process.env.COBALT_API_KEY.trim()}`;
                }

                const [oembed, videoRes, audioRes] = await Promise.all([
                  fetchYouTubeOEmbedFallback(url, ''),
                  fetch(parsedCobalt.toString(), {
                    method: 'POST',
                    headers: cobaltHeaders,
                    body: JSON.stringify({ url, videoQuality: '1080' }),
                    signal: AbortSignal.timeout(15000),
                  }),
                  fetch(parsedCobalt.toString(), {
                    method: 'POST',
                    headers: cobaltHeaders,
                    body: JSON.stringify({ url, downloadMode: 'audio', audioFormat: 'mp3' }),
                    signal: AbortSignal.timeout(15000),
                  }),
                ]);

                const videoJson = (await videoRes.json().catch(() => null)) as {
                  status?: string;
                  url?: string;
                } | null;
                const audioJson = (await audioRes.json().catch(() => null)) as {
                  status?: string;
                  url?: string;
                } | null;

                if (videoJson?.url || audioJson?.url) {
                  res.json({
                    id: oembed?.id || extractYouTubeId(url) || 'youtube',
                    platform: 'youtube',
                    title: oembed?.title || 'Vídeo do YouTube',
                    uploader: oembed?.uploader || 'YouTube',
                    uploaderUrl: oembed?.uploaderUrl || null,
                    durationSeconds: null,
                    durationFormatted: '--:--',
                    viewCount: null,
                    thumbnailUrl: oembed?.thumbnailUrl || null,
                    webpageUrl: url,
                    videoFormats: videoJson?.url
                      ? [
                          {
                            id: 'cobalt-1080p',
                            label: '1080p Full HD',
                            resolution: '1080p',
                            ext: 'mp4',
                            mode: 'video',
                            filesizeBytes: null,
                            fps: null,
                            vcodec: 'h264',
                            acodec: 'aac',
                            hasAudio: true,
                            needsMerge: false,
                            qualitySelector: 'best',
                            directUrl: videoJson.url,
                          },
                        ]
                      : [],
                    audioFormats: audioJson?.url
                      ? [
                          {
                            id: 'cobalt-mp3',
                            label: 'MP3 Alta Qualidade',
                            resolution: '320 kbps',
                            ext: 'mp3',
                            mode: 'audio',
                            filesizeBytes: null,
                            fps: null,
                            vcodec: null,
                            acodec: 'mp3',
                            hasAudio: true,
                            needsMerge: false,
                            qualitySelector: 'bestaudio',
                            bitrate: '320',
                            directUrl: audioJson.url,
                          },
                        ]
                      : [],
                  } satisfies AnalyzedVideo);
                  return;
                }
              }
            } catch {
              // Fall through to oEmbed fallback notice
            }
          }

          const fallback = await fetchYouTubeOEmbedFallback(
            url,
            'O YouTube bloqueou temporariamente a extração direta a partir deste servidor em nuvem (verificação anti-robô).'
          );
          if (fallback) {
            res.json(fallback);
            return;
          }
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

  app.get('/api/thumbnail', async (req: Request, res: Response) => {
    try {
      const rawUrl = req.query.url;
      if (typeof rawUrl !== 'string' || rawUrl.length > 2048) {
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

  app.get('/api/download', async (req: Request, res: Response) => {
    let workDir: string | null = null;

    try {
      const { url } = validateAndClassifyUrl(req.query.url);
      const mode = req.query.mode === 'audio' ? 'audio' : 'video';
      const rawSelector = typeof req.query.selector === 'string' ? req.query.selector.trim() : '';
      const rawExt = req.query.ext === 'mp3' || req.query.ext === 'm4a' ? req.query.ext : 'mp4';
      const rawBitrate =
        req.query.bitrate === '320' || req.query.bitrate === '192' || req.query.bitrate === '128'
          ? req.query.bitrate
          : '192';
      const title = typeof req.query.title === 'string' ? req.query.title : 'AdrTube_Video';

      const ffmpegPath = detectFfmpegPath();
      const safeSelector =
        /^[a-zA-Z0-9_+\[\]<>=/.-]{1,80}$/.test(rawSelector) && !rawSelector.startsWith('-')
          ? rawSelector
          : mode === 'audio'
            ? 'bestaudio/best'
            : ffmpegPath
              ? 'bestvideo+bestaudio/best'
              : 'best[ext=mp4]/best';

      const binary = await ensureYtDlpBinary();

      const tmpBase = path.resolve(os.tmpdir());
      const jobDir = path.resolve(tmpBase, `adrtube-${crypto.randomUUID()}`);
      if (!jobDir.startsWith(tmpBase + path.sep)) {
        res.status(500).json({ error: 'Erro interno ao alocar diretório temporário.' });
        return;
      }
      fs.mkdirSync(jobDir, { recursive: true });
      workDir = jobDir;

      const outputTemplate = path.join(jobDir, 'media.%(ext)s');
      const args: string[] = [
        '--no-playlist',
        '--no-warnings',
        '--no-check-certificates',
        '--js-runtimes',
        `node:${process.execPath}`,
        ...getExtractorEnvArgs(),
      ];

      if (ffmpegPath) {
        args.push('--ffmpeg-location', ffmpegPath);
      }

      if (mode === 'audio') {
        if (rawExt === 'm4a' || !ffmpegPath) {
          args.push('-f', safeSelector);
        } else {
          const qualityArg = rawBitrate === '320' ? '0' : rawBitrate === '192' ? '2' : '5';
          args.push('-f', safeSelector, '-x', '--audio-format', 'mp3', '--audio-quality', qualityArg);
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

      req.on('close', () => {
        if (!child.killed) {
          child.kill('SIGTERM');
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

      const files = fs
        .readdirSync(jobDir)
        .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
      if (files.length === 0) {
        throw new Error('Nenhum arquivo de mídia foi gerado após a extração.');
      }

      const targetFile = path.resolve(jobDir, files[0]);
      if (!targetFile.startsWith(jobDir + path.sep)) {
        throw new Error('Caminho de arquivo inválido.');
      }

      const stat = fs.statSync(targetFile);
      const actualExt = path.extname(targetFile).replace('.', '') || rawExt;
      const downloadName = sanitizeFilename(title, actualExt);
      const contentType =
        actualExt === 'mp3'
          ? 'audio/mpeg'
          : actualExt === 'm4a'
            ? 'audio/mp4'
            : actualExt === 'webm'
              ? 'video/webm'
              : 'video/mp4';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);

      const cleanup = () => {
        if (workDir && fs.existsSync(workDir)) {
          fs.rmSync(workDir, { recursive: true, force: true });
          workDir = null;
        }
      };

      const stream = fs.createReadStream(targetFile);
      stream.on('end', cleanup);
      stream.on('error', cleanup);
      res.on('close', cleanup);
      stream.pipe(res);
    } catch (err: unknown) {
      if (workDir && fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Erro ao processar o download.';
        res.status(400).json({ error: message });
      }
    }
  });

  return app;
}
