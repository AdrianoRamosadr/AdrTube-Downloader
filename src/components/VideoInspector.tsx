import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  Film,
  Loader2,
  Music,
  Pause,
  Play,
  X,
} from 'lucide-react';
import type { AnalyzedVideo, FormatMode, Platform, VideoFormatOption } from '../types';

interface VideoInspectorProps {
  video: AnalyzedVideo;
  initialMode?: FormatMode;
  onDownloadComplete: (video: AnalyzedVideo, format: VideoFormatOption) => void;
  onTrySample?: (platform: 'tiktok' | 'facebook') => void;
}

interface ResumableDownloadState {
  format: VideoFormatOption;
  chunks: Uint8Array[];
  loadedBytes: number;
  totalBytes: number | null;
  etag: string | null;
  usedDirectUrl: boolean;
  reason: 'paused' | 'interrupted';
}

const PLATFORM_LABELS: Record<Platform, string> = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  instagram: 'Instagram',
};

// Above 180 MB, avoid buffering the whole video in JS RAM (chunks[] + Blob = ~2x RAM)
// so 1 GB+ long videos never crash browser tabs on mobile or desktop.
const LARGE_FILE_STREAM_THRESHOLD_BYTES = 180 * 1024 * 1024;

interface FileSystemWritableLike {
  write: (data: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable: () => Promise<FileSystemWritableLike>;
}

function getSaveFilePicker():
  | ((opts: {
      suggestedName: string;
      types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<FileSystemFileHandleLike>)
  | null {
  if (typeof window === 'undefined') return null;
  const picker = (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  return typeof picker === 'function'
    ? (picker as (opts: {
        suggestedName: string;
        types?: Array<{ description: string; accept: Record<string, string[]> }>;
      }) => Promise<FileSystemFileHandleLike>)
    : null;
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return 'Automático';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bytesPerSec: number | null): string | null {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return null;
  }
  if (bytesPerSec < 1024) {
    return `${Math.round(bytesPerSec)} B/s`;
  }
  const kb = bytesPerSec / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)} KB/s`;
  }
  return `${(kb / 1024).toFixed(1)} MB/s`;
}

function formatViews(views: number | null): string | null {
  if (!views || views <= 0) return null;
  if (views >= 1_000_000) {
    return `${(views / 1_000_000).toFixed(1)} mi visualizações`;
  }
  if (views >= 1_000) {
    return `${Math.round(views / 1_000)} mil visualizações`;
  }
  return `${views} visualizações`;
}

export function VideoInspector({
  video,
  initialMode = 'video',
  onDownloadComplete,
  onTrySample,
}: VideoInspectorProps) {
  const [mode, setMode] = useState<FormatMode>(initialMode);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [activeDownloadId, setActiveDownloadId] = useState<string | null>(null);
  const [progressInfo, setProgressInfo] = useState<{
    loadedBytes: number;
    totalBytes: number | null;
    speedBps: number | null;
    phase: 'preparing' | 'streaming' | 'done' | 'native';
  } | null>(null);
  const [resumableState, setResumableState] = useState<ResumableDownloadState | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [abortController, setAbortController] = useState<AbortController | null>(null);
  const abortReasonRef = useRef<'pause' | 'cancel' | null>(null);

  useEffect(() => {
    setMode(initialMode);
    setThumbFailed(false);
    setResumableState(null);
    setProgressInfo(null);
    setDownloadError(null);
  }, [video.id, video.webpageUrl, initialMode]);

  const hasAudioOptions = video.audioFormats.length > 0;
  const effectiveMode: FormatMode = mode === 'audio' && hasAudioOptions ? 'audio' : 'video';
  const formats = effectiveMode === 'video' ? video.videoFormats : video.audioFormats;
  const viewsText = formatViews(video.viewCount);
  const proxiedThumb = video.thumbnailUrl
    ? `/api/thumbnail?url=${encodeURIComponent(video.thumbnailUrl)}`
    : null;

  function buildProxyUrl(format: VideoFormatOption): string {
    const params = new URLSearchParams({
      url: video.webpageUrl,
      mode: format.mode,
      selector: format.qualitySelector,
      ext: format.ext,
      title: video.title,
    });
    if (format.bitrate) {
      params.set('bitrate', format.bitrate);
    }
    const heightMatch = /^(\d{3,4})p$/i.exec(format.resolution.trim());
    if (format.mode === 'video' && heightMatch) {
      params.set('height', heightMatch[1]);
    }
    return `/api/download?${params.toString()}`;
  }

  async function handleStartDownload(
    format: VideoFormatOption,
    resume?: ResumableDownloadState
  ) {
    if (activeDownloadId) return;

    const isLargeFile =
      !resume &&
      format.filesizeBytes !== null &&
      format.filesizeBytes >= LARGE_FILE_STREAM_THRESHOLD_BYTES;

    const safeBaseName =
      video.title
        .replace(/[\\/:*?"<>|]/g, '')
        .trim()
        .slice(0, 72) || 'AdrTube_Video';

    let fileWritable: FileSystemWritableLike | null = null;
    if (isLargeFile) {
      const savePicker = getSaveFilePicker();
      if (savePicker) {
        try {
          const suggestedExt = format.ext === 'webm' ? 'webm' : format.ext === 'm4a' ? 'm4a' : format.ext === 'mp3' ? 'mp3' : 'mp4';
          const acceptMime =
            suggestedExt === 'mp3'
              ? 'audio/mpeg'
              : suggestedExt === 'm4a'
                ? 'audio/mp4'
                : suggestedExt === 'webm'
                  ? 'video/webm'
                  : 'video/mp4';
          const handle = await savePicker({
            suggestedName: `${safeBaseName}.${suggestedExt}`,
            types: [
              {
                description: 'Arquivo de mídia',
                accept: { [acceptMime]: [`.${suggestedExt}`] },
              },
            ],
          });
          fileWritable = await handle.createWritable();
        } catch (pickerErr) {
          if (pickerErr instanceof DOMException && pickerErr.name === 'AbortError') {
            return;
          }
          // Fall through to native browser download if File System Access API fails
          fileWritable = null;
        }
      }

      if (!fileWritable) {
        // Mobile / Safari / Firefox: hand off straight to the browser's native download manager
        // so 1 GB+ videos stream directly to storage with 0 MB JS RAM.
        setDownloadError(null);
        setResumableState(null);
        const targetUrl = format.directUrl || buildProxyUrl(format);
        const anchor = document.createElement('a');
        anchor.href = targetUrl;
        anchor.download = `${safeBaseName}.${format.ext}`;
        anchor.rel = 'noopener noreferrer';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setProgressInfo({
          loadedBytes: format.filesizeBytes ?? 0,
          totalBytes: format.filesizeBytes,
          speedBps: null,
          phase: 'native',
        });
        onDownloadComplete(video, format);
        return;
      }
    }

    const controller = new AbortController();
    abortReasonRef.current = null;
    setAbortController(controller);
    setActiveDownloadId(format.id);
    setDownloadError(null);
    setResumableState(null);

    let chunks: Uint8Array[] = resume ? [...resume.chunks] : [];
    let loadedBytes = resume ? resume.loadedBytes : 0;
    let totalBytes: number | null = resume?.totalBytes ?? format.filesizeBytes;
    let currentEtag: string | null = resume?.etag ?? null;
    let usedDirectUrl = resume?.usedDirectUrl ?? false;

    setProgressInfo({
      loadedBytes,
      totalBytes,
      speedBps: null,
      phase: loadedBytes > 0 ? 'streaming' : 'preparing',
    });

    try {
      let response: Response | null = null;

      if (resume && resume.usedDirectUrl && format.directUrl) {
        try {
          const directResumeResp = await fetch(format.directUrl, {
            headers: { Range: `bytes=${loadedBytes}-` },
            signal: controller.signal,
          });
          if (directResumeResp.ok && directResumeResp.body) {
            response = directResumeResp;
            usedDirectUrl = true;
          }
        } catch (directErr) {
          if (directErr instanceof DOMException && directErr.name === 'AbortError') {
            throw directErr;
          }
          // CORS blocked Range preflight on CDN; reset and restart cleanly below
          chunks = [];
          loadedBytes = 0;
          currentEtag = null;
        }
      } else if (!resume && format.directUrl) {
        try {
          const directResp = await fetch(format.directUrl, {
            signal: controller.signal,
          });
          if (directResp.ok && directResp.body) {
            response = directResp;
            usedDirectUrl = true;
          }
        } catch (directErr) {
          if (directErr instanceof DOMException && directErr.name === 'AbortError') {
            throw directErr;
          }
          // Fall back to /api/download proxy if direct CDN CORS blocks browser fetch
        }
      }

      if (!response) {
        usedDirectUrl = false;
        const headers: Record<string, string> = {};
        if (loadedBytes > 0) {
          headers.Range = `bytes=${loadedBytes}-`;
          if (currentEtag) {
            headers['If-Range'] = `"${currentEtag}"`;
          }
        }

        response = await fetch(buildProxyUrl(format), {
          headers,
          signal: controller.signal,
        });
      }

      if (!response.ok) {
        let errMessage = '';
        const vercelError = response.headers.get('x-vercel-error')?.trim() || '';
        try {
          const rawBody = (await response.text()).trim();
          if (rawBody) {
            try {
              const data = JSON.parse(rawBody) as { error?: string; message?: string };
              if (data.error) {
                errMessage = data.error;
              } else if (data.message) {
                errMessage = data.message;
              }
            } catch {
              const knownCode = /FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE|FUNCTION_INVOCATION_TIMEOUT|FUNCTION_INVOCATION_FAILED|PAYLOAD_TOO_LARGE|GATEWAY_TIMEOUT/i.exec(
                rawBody
              );
              if (knownCode) {
                const code = knownCode[0].toUpperCase();
                if (code.includes('TIMEOUT')) {
                  errMessage =
                    'O servidor demorou mais que o limite da hospedagem para processar este vídeo. Tente uma qualidade menor (como 720p/480p) ou baixe em áudio.';
                } else if (code.includes('PAYLOAD_TOO_LARGE')) {
                  errMessage =
                    'O arquivo excedeu o limite de resposta da hospedagem. Tente uma qualidade menor ou baixe em áudio.';
                } else {
                  errMessage = `Falha no servidor da hospedagem (${code}). Tente novamente ou escolha uma qualidade menor.`;
                }
              } else if (rawBody.length <= 240 && !rawBody.startsWith('<')) {
                errMessage = rawBody;
              }
            }
          }
        } catch {
          // ignore body read error
        }

        if (!errMessage && vercelError) {
          if (/TIMEOUT/i.test(vercelError)) {
            errMessage =
              'O tempo limite do servidor foi atingido para este formato. Tente uma qualidade menor (720p/480p) ou áudio.';
          } else if (/PAYLOAD_TOO_LARGE/i.test(vercelError)) {
            errMessage =
              'O arquivo excedeu o limite de resposta da hospedagem. Tente uma qualidade menor ou áudio.';
          } else {
            errMessage = `Falha no servidor da hospedagem (${vercelError}). Tente novamente ou escolha uma qualidade menor.`;
          }
        }

        if (!errMessage) {
          errMessage = `Não foi possível concluir o download deste formato (HTTP ${response.status}). Tente novamente ou escolha uma qualidade menor.`;
        }
        throw new Error(errMessage);
      }

      if (loadedBytes > 0 && response.status !== 206) {
        // Server returned full 200 stream instead of 206 Partial Content; restart cleanly from 0
        chunks = [];
        loadedBytes = 0;
      }

      const respEtag = response.headers.get('ETag')?.replace(/"/g, '').trim() || null;
      if (respEtag) {
        currentEtag = respEtag;
      }

      const contentRange = response.headers.get('Content-Range');
      const rangeTotalMatch = contentRange?.match(/\/(\d+)$/);
      const headerLength = response.headers.get('Content-Length');
      const mediaSizeHeader = response.headers.get('X-Media-Size');

      let exactExpectedBytes: number | null = null;
      if (rangeTotalMatch) {
        const total = Number(rangeTotalMatch[1]);
        totalBytes = total;
        exactExpectedBytes = total;
      } else if (headerLength && Number(headerLength) > 0) {
        const exact = loadedBytes + Number(headerLength);
        totalBytes = exact;
        exactExpectedBytes = exact;
      } else if (mediaSizeHeader && Number(mediaSizeHeader) > 0) {
        // X-Media-Size on chunked zero-disk streams is an estimate for progress UI only
        totalBytes = Number(mediaSizeHeader);
      }

      if (!response.body) {
        throw new Error('O navegador não recebeu o fluxo de mídia do servidor.');
      }

      const reader = response.body.getReader();
      let sampleBytes = 0;
      let lastSampleAt = performance.now();
      let smoothedSpeed: number | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          if (fileWritable) {
            await fileWritable.write(value);
          } else {
            chunks.push(value);
          }
          loadedBytes += value.byteLength;
          sampleBytes += value.byteLength;

          const now = performance.now();
          const elapsed = now - lastSampleAt;
          if (elapsed >= 300 || smoothedSpeed === null) {
            const safeElapsed = Math.max(elapsed, 40);
            const instantBps = (sampleBytes * 1000) / safeElapsed;
            smoothedSpeed =
              smoothedSpeed === null
                ? instantBps
                : smoothedSpeed * 0.45 + instantBps * 0.55;
            sampleBytes = 0;
            lastSampleAt = now;
          }

          setProgressInfo({
            loadedBytes,
            totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null,
            speedBps: smoothedSpeed,
            phase: 'streaming',
          });
        }
      }

      if (loadedBytes <= 0) {
        throw new Error(
          'O servidor retornou um arquivo vazio. Tente novamente ou escolha outra qualidade.'
        );
      }

      if (exactExpectedBytes !== null && loadedBytes < exactExpectedBytes) {
        throw new Error(
          `Transferência incompleta (${formatBytes(loadedBytes)} de ${formatBytes(exactExpectedBytes)}).`
        );
      }

      if (fileWritable) {
        await fileWritable.close();
        fileWritable = null;
      } else {
        const respContentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() || '';
        const respOutputExt = response.headers.get('X-Output-Ext')?.trim().toLowerCase() || '';
        const disposition = response.headers.get('Content-Disposition') || '';
        const dispExtMatch = /filename="[^"]*\.([a-z0-9]{2,5})"/i.exec(disposition);

        const resolvedExt =
          respOutputExt === 'webm' || respOutputExt === 'mp4' || respOutputExt === 'mp3' || respOutputExt === 'm4a'
            ? respOutputExt
            : dispExtMatch
              ? dispExtMatch[1].toLowerCase()
              : respContentType === 'video/webm'
                ? 'webm'
                : format.ext;

        const mimeType =
          resolvedExt === 'mp3'
            ? 'audio/mpeg'
            : resolvedExt === 'm4a'
              ? 'audio/mp4'
              : resolvedExt === 'webm'
                ? 'video/webm'
                : 'video/mp4';
        const blob = new Blob(chunks as BlobPart[], { type: mimeType });
        chunks.length = 0;
        const blobUrl = URL.createObjectURL(blob);

        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = `${safeBaseName}.${resolvedExt}`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }

      setResumableState(null);
      setProgressInfo({
        loadedBytes,
        totalBytes: loadedBytes,
        speedBps: null,
        phase: 'done',
      });
      onDownloadComplete(video, format);
    } catch (err: unknown) {
      if (fileWritable) {
        try {
          if (typeof fileWritable.abort === 'function') {
            await fileWritable.abort();
          } else {
            await fileWritable.close();
          }
        } catch {
          // ignore writable cleanup failure
        }
        fileWritable = null;
      }

      const isAbort = err instanceof DOMException && err.name === 'AbortError';

      if (isAbort && abortReasonRef.current === 'cancel') {
        setResumableState(null);
        setProgressInfo(null);
        setDownloadError('Download cancelado.');
      } else if (!isLargeFile && isAbort && abortReasonRef.current === 'pause' && loadedBytes > 0) {
        setResumableState({
          format,
          chunks,
          loadedBytes,
          totalBytes,
          etag: currentEtag,
          usedDirectUrl,
          reason: 'paused',
        });
        setProgressInfo(null);
      } else if (!isLargeFile && loadedBytes > 0) {
        setResumableState({
          format,
          chunks,
          loadedBytes,
          totalBytes,
          etag: currentEtag,
          usedDirectUrl,
          reason: 'interrupted',
        });
        setProgressInfo(null);
        setDownloadError(
          `Conexão interrompida em ${formatBytes(loadedBytes)}. Clique em Retomar para continuar de onde parou.`
        );
      } else {
        setProgressInfo(null);
        setDownloadError(
          err instanceof Error ? err.message : 'Erro inesperado durante o download.'
        );
      }
    } finally {
      abortReasonRef.current = null;
      setActiveDownloadId(null);
      setAbortController(null);
    }
  }

  function handlePauseDownload() {
    abortReasonRef.current = 'pause';
    abortController?.abort();
  }

  function handleCancelDownload() {
    abortReasonRef.current = 'cancel';
    abortController?.abort();
  }

  function handleDiscardResumable() {
    setResumableState(null);
    setDownloadError(null);
  }

  return (
    <div className="rounded-xl border border-white/10 bg-[#14161D] p-4 sm:p-6 md:p-8">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-stretch">
        {/* Left Column: Media Preview & Unboxed Metadata */}
        <div className="lg:col-span-5 flex flex-col justify-between gap-4 sm:gap-5">
          <div>
            <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-white/10 bg-[#0B0C10]">
              {proxiedThumb && !thumbFailed ? (
                <img
                  src={proxiedThumb}
                  alt={video.title}
                  referrerPolicy="no-referrer"
                  onError={() => setThumbFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#181B24] to-[#0B0C10] px-4 text-center">
                  <Film className="h-8 w-8 text-[#94A3B8]" />
                  <span className="text-xs text-[#94A3B8] line-clamp-2">{video.title}</span>
                </div>
              )}

              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 via-black/40 to-transparent" />
              <div className="absolute bottom-3 right-3 rounded bg-black/85 px-2 py-0.5 font-mono text-xs font-medium text-white tabular-nums">
                {video.durationFormatted}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-[#94A3B8]">
              <span className="font-medium text-white">{PLATFORM_LABELS[video.platform]}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate max-w-[180px] sm:max-w-[220px]">{video.uploader}</span>
              {viewsText && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{viewsText}</span>
                </>
              )}
            </div>

            <h3 className="mt-2 font-display text-base sm:text-lg font-semibold leading-snug text-white [text-wrap:balance] break-words">
              {video.title}
            </h3>
          </div>

          <div className="flex items-center justify-between border-t border-white/10 pt-4 text-xs text-[#94A3B8]">
            <span>Fonte pública verificada</span>
            <a
              href={video.webpageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-white/80 hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              <span>Abrir original</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>

        {/* Right Column: Formats Matrix */}
        <div className="lg:col-span-7 flex flex-col justify-between">
          <div>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 border-b border-white/10 pb-4">
              <div>
                <h4 className="font-display text-base font-semibold text-white">
                  Formatos disponíveis
                </h4>
                <p className="mt-0.5 text-xs text-[#94A3B8]">
                  {effectiveMode === 'audio'
                    ? 'O áudio inclui a capa do vídeo incorporada automaticamente no arquivo.'
                    : hasAudioOptions
                      ? 'Escolha a resolução em MP4 ou extraia o áudio com a capa do vídeo.'
                      : 'Escolha a qualidade em MP4 disponível para download direto.'}
                </p>
              </div>

              {hasAudioOptions && !video.streamBlockedByPlatform && (
                <div className="grid grid-cols-2 sm:inline-flex items-center gap-1 rounded-lg bg-[#0B0C10] p-1 border border-white/10 w-full sm:w-auto">
                  <button
                    type="button"
                    onClick={() => setMode('video')}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 sm:py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      effectiveMode === 'video'
                        ? 'bg-[#1F2430] text-white'
                        : 'text-[#94A3B8] hover:text-white'
                    }`}
                  >
                    <Film className="h-3.5 w-3.5" />
                    <span>Vídeo MP4</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('audio')}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 sm:py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      effectiveMode === 'audio'
                        ? 'bg-[#1F2430] text-white'
                        : 'text-[#94A3B8] hover:text-white'
                    }`}
                  >
                    <Music className="h-3.5 w-3.5" />
                    <span>Áudio MP3 / M4A</span>
                  </button>
                </div>
              )}
            </div>

            {video.streamBlockedByPlatform ? (
              <div className="mt-5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 sm:p-5 text-sm text-amber-100">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-2.5 min-w-0">
                    <p className="font-semibold text-white">
                      Autenticação do YouTube necessária neste servidor
                    </p>
                    <p className="text-xs leading-relaxed text-amber-100/90">
                      {video.blockReason}
                    </p>
                    <p className="text-xs leading-relaxed text-[#CBD5E1]">
                      Na Vercel, acesse{' '}
                      <span className="font-mono text-white">Settings → Environment Variables</span>,
                      crie a variável <span className="font-mono text-white">YT_DLP_COOKIES</span>{' '}
                      colando o conteúdo do seu arquivo <span className="font-mono text-white">cookies.txt</span>{' '}
                      e clique em <span className="font-semibold text-white">Redeploy</span>.
                    </p>
                    {onTrySample && (
                      <div className="pt-1 flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => onTrySample('tiktok')}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[#E11D48] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#BE123C] transition-colors whitespace-nowrap cursor-pointer"
                        >
                          Testar com TikTok
                        </button>
                        <button
                          type="button"
                          onClick={() => onTrySample('facebook')}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0B0C10] px-3.5 py-2 text-xs font-medium text-white hover:border-white/30 transition-colors whitespace-nowrap cursor-pointer"
                        >
                          Testar com Facebook
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
            <div className="mt-3 sm:mt-4 divide-y divide-white/10">
              {formats.map((format) => {
                const isDownloading = activeDownloadId === format.id;
                const isResumable = !isDownloading && resumableState?.format.id === format.id;
                const pct =
                  isDownloading && progressInfo?.totalBytes
                    ? Math.min(
                        99,
                        Math.round((progressInfo.loadedBytes / progressInfo.totalBytes) * 100)
                      )
                    : null;
                const speedText = isDownloading ? formatSpeed(progressInfo?.speedBps ?? null) : null;

                return (
                  <div
                    key={format.id}
                    className="flex flex-col xs:flex-row sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 py-3.5 px-2 -mx-2 rounded-lg hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2.5">
                        <span className="font-medium text-sm text-white truncate">
                          {format.label}
                        </span>
                        <span className="font-mono text-xs text-[#94A3B8] uppercase tabular-nums shrink-0">
                          {format.ext}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#94A3B8] tabular-nums">
                        <span>{format.resolution}</span>
                        {format.fps && format.fps > 30 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{format.fps} fps</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>{formatBytes(format.filesizeBytes)}</span>
                        {format.mode === 'audio' ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Capa incluída</span>
                          </>
                        ) : (
                          <>
                            {format.needsMerge && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>Áudio integrado</span>
                              </>
                            )}
                            {format.filesizeBytes !== null &&
                              format.filesizeBytes >= LARGE_FILE_STREAM_THRESHOLD_BYTES && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>Direto no disco</span>
                                </>
                              )}
                          </>
                        )}
                      </div>

                      {isDownloading && progressInfo?.phase === 'streaming' && pct !== null && (
                        <div className="mt-2 h-1 w-full max-w-[260px] overflow-hidden rounded-full bg-white/10">
                          <div
                            className="h-full bg-[#E11D48] transition-[width] duration-200"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-end gap-2 shrink-0">
                      {isDownloading ? (
                        <div className="flex items-center gap-1.5 w-full sm:w-auto justify-end">
                          <span className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#1F2430] px-3 py-2.5 sm:py-2 font-mono text-xs text-white tabular-nums whitespace-nowrap flex-1 sm:flex-initial">
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E11D48] shrink-0" />
                            {progressInfo?.phase === 'preparing' ? (
                              <span>Preparando...</span>
                            ) : (
                              <span>
                                {pct !== null
                                  ? `${pct}%`
                                  : formatBytes(progressInfo?.loadedBytes ?? 0)}
                                {speedText ? ` · ${speedText}` : ''}
                              </span>
                            )}
                          </span>
                          {progressInfo?.phase === 'streaming' &&
                            (format.filesizeBytes === null ||
                              format.filesizeBytes < LARGE_FILE_STREAM_THRESHOLD_BYTES) && (
                            <button
                              type="button"
                              onClick={handlePauseDownload}
                              title="Pausar download"
                              aria-label="Pausar download"
                              className="inline-flex h-10 w-10 sm:h-9 sm:w-9 items-center justify-center rounded-lg border border-white/10 text-[#CBD5E1] hover:text-white hover:bg-white/5 transition-colors cursor-pointer shrink-0"
                            >
                              <Pause className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleCancelDownload}
                            title="Cancelar download"
                            aria-label="Cancelar download"
                            className="inline-flex h-10 w-10 sm:h-9 sm:w-9 items-center justify-center rounded-lg border border-white/10 text-[#94A3B8] hover:text-white hover:bg-white/5 transition-colors cursor-pointer shrink-0"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      ) : isResumable && resumableState ? (
                        <div className="flex items-center gap-1.5 w-full sm:w-auto justify-end">
                          <button
                            type="button"
                            disabled={Boolean(activeDownloadId)}
                            onClick={() => handleStartDownload(format, resumableState)}
                            className="inline-flex flex-1 sm:flex-initial items-center justify-center gap-2 rounded-lg bg-[#E11D48] px-3.5 py-2.5 sm:py-2 text-xs font-semibold text-white hover:bg-[#BE123C] disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[42px] sm:min-h-[36px] tabular-nums"
                          >
                            <Play className="h-3.5 w-3.5" />
                            <span>Retomar ({formatBytes(resumableState.loadedBytes)})</span>
                          </button>
                          <button
                            type="button"
                            onClick={handleDiscardResumable}
                            title="Descartar progresso salvo"
                            aria-label="Descartar progresso salvo"
                            className="inline-flex h-10 w-10 sm:h-9 sm:w-9 items-center justify-center rounded-lg border border-white/10 text-[#94A3B8] hover:text-white hover:bg-white/5 transition-colors cursor-pointer shrink-0"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={Boolean(activeDownloadId)}
                          onClick={() => handleStartDownload(format)}
                          className="inline-flex w-full sm:w-auto items-center justify-center gap-2 rounded-lg bg-[#E11D48] px-4 py-2.5 sm:py-2 text-xs font-semibold text-white hover:bg-[#BE123C] disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[42px] sm:min-h-[36px]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>Baixar</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            )}
          </div>

          {(downloadError ||
            resumableState?.reason === 'paused' ||
            progressInfo?.phase === 'done' ||
            progressInfo?.phase === 'native') && (
            <div className="mt-4 pt-3 border-t border-white/10">
              {downloadError && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-rose-300">
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                    <span>{downloadError}</span>
                  </div>
                  {resumableState && !activeDownloadId && (
                    <button
                      type="button"
                      onClick={() => handleStartDownload(resumableState.format, resumableState)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/15 transition-colors cursor-pointer shrink-0"
                    >
                      <Play className="h-3 w-3" />
                      <span>Retomar agora</span>
                    </button>
                  )}
                </div>
              )}
              {!downloadError && resumableState?.reason === 'paused' && (
                <div className="flex items-center gap-2 text-xs text-amber-200 tabular-nums">
                  <Pause className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    Download pausado em {formatBytes(resumableState.loadedBytes)}. Clique em Retomar para continuar de onde parou.
                  </span>
                </div>
              )}
              {!downloadError && progressInfo?.phase === 'done' && (
                <div className="flex items-center gap-2 text-xs text-emerald-300 tabular-nums">
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    Download concluído ({formatBytes(progressInfo.loadedBytes)}). Arquivo salvo no seu dispositivo.
                  </span>
                </div>
              )}
              {!downloadError && progressInfo?.phase === 'native' && (
                <div className="flex items-center gap-2 text-xs text-emerald-300 tabular-nums">
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    Download direto iniciado no gerenciador do seu navegador (ideal para arquivos grandes de 1 GB+). Acompanhe na barra de downloads.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
