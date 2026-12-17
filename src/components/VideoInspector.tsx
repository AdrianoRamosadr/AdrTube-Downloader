import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  Film,
  Loader2,
  Music,
  X,
} from 'lucide-react';
import type { AnalyzedVideo, FormatMode, Platform, VideoFormatOption } from '../types';

interface VideoInspectorProps {
  video: AnalyzedVideo;
  onDownloadComplete: (video: AnalyzedVideo, format: VideoFormatOption) => void;
  onTrySample?: (platform: 'tiktok' | 'facebook') => void;
}

const PLATFORM_LABELS: Record<Platform, string> = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  instagram: 'Instagram',
};

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return 'Automático';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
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
  onDownloadComplete,
  onTrySample,
}: VideoInspectorProps) {
  const [mode, setMode] = useState<FormatMode>('video');
  const [thumbFailed, setThumbFailed] = useState(false);
  const [activeDownloadId, setActiveDownloadId] = useState<string | null>(null);
  const [progressInfo, setProgressInfo] = useState<{
    loadedBytes: number;
    totalBytes: number | null;
    phase: 'preparing' | 'streaming' | 'done';
  } | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [abortController, setAbortController] = useState<AbortController | null>(null);

  const hasAudioOptions = video.audioFormats.length > 0;
  const effectiveMode: FormatMode = mode === 'audio' && hasAudioOptions ? 'audio' : 'video';
  const formats = effectiveMode === 'video' ? video.videoFormats : video.audioFormats;
  const viewsText = formatViews(video.viewCount);
  const proxiedThumb = video.thumbnailUrl
    ? `/api/thumbnail?url=${encodeURIComponent(video.thumbnailUrl)}`
    : null;

  async function handleStartDownload(format: VideoFormatOption) {
    if (activeDownloadId) return;

    const controller = new AbortController();
    setAbortController(controller);
    setActiveDownloadId(format.id);
    setDownloadError(null);
    setProgressInfo({ loadedBytes: 0, totalBytes: format.filesizeBytes, phase: 'preparing' });

    try {
      let response: Response | null = null;

      if (format.directUrl) {
        try {
          const directResp = await fetch(format.directUrl, {
            signal: controller.signal,
          });
          if (directResp.ok && directResp.body) {
            response = directResp;
          }
        } catch (directErr) {
          if (directErr instanceof DOMException && directErr.name === 'AbortError') {
            throw directErr;
          }
          // Fall back to /api/download proxy if direct CDN CORS blocks browser fetch
        }
      }

      if (!response) {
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

        response = await fetch(`/api/download?${params.toString()}`, {
          signal: controller.signal,
        });
      }

      if (!response.ok) {
        let errMessage = 'Não foi possível concluir o download deste formato.';
        try {
          const data = (await response.json()) as { error?: string };
          if (data.error) errMessage = data.error;
        } catch {
          // keep default
        }
        throw new Error(errMessage);
      }

      const headerLength = response.headers.get('Content-Length');
      const totalBytes = headerLength ? Number(headerLength) : format.filesizeBytes;

      if (!response.body) {
        throw new Error('O navegador não recebeu o fluxo de mídia do servidor.');
      }

      const reader = response.body.getReader();
      const chunks: BlobPart[] = [];
      let loadedBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loadedBytes += value.byteLength;
          setProgressInfo({
            loadedBytes,
            totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null,
            phase: 'streaming',
          });
        }
      }

      const mimeType =
        format.ext === 'mp3'
          ? 'audio/mpeg'
          : format.ext === 'm4a'
            ? 'audio/mp4'
            : 'video/mp4';
      const blob = new Blob(chunks, { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);

      const safeBase =
        video.title
          .replace(/[\\/:*?"<>|]/g, '')
          .trim()
          .slice(0, 72) || 'AdrTube_Video';
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `${safeBase}.${format.ext}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);

      setProgressInfo({
        loadedBytes,
        totalBytes: loadedBytes,
        phase: 'done',
      });
      onDownloadComplete(video, format);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setDownloadError('Download cancelado.');
      } else {
        setDownloadError(
          err instanceof Error ? err.message : 'Erro inesperado durante o download.'
        );
      }
      setProgressInfo(null);
    } finally {
      setActiveDownloadId(null);
      setAbortController(null);
    }
  }

  function handleCancelDownload() {
    abortController?.abort();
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
                  {hasAudioOptions
                    ? 'Escolha a resolução em MP4 ou extraia apenas a faixa de áudio.'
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
                const pct =
                  isDownloading && progressInfo?.totalBytes
                    ? Math.min(
                        99,
                        Math.round((progressInfo.loadedBytes / progressInfo.totalBytes) * 100)
                      )
                    : null;

                return (
                  <div
                    key={format.id}
                    className="flex flex-col xs:flex-row sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 py-3.5 px-2 -mx-2 rounded-lg hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="min-w-0">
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
                        {format.needsMerge && format.mode === 'video' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Áudio integrado</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-2 shrink-0">
                      {isDownloading ? (
                        <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                          <span className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#1F2430] px-3.5 py-2.5 sm:py-2 font-mono text-xs text-white tabular-nums whitespace-nowrap flex-1 sm:flex-initial">
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E11D48]" />
                            {progressInfo?.phase === 'preparing'
                              ? 'Preparando...'
                              : pct !== null
                                ? `${pct}%`
                                : formatBytes(progressInfo?.loadedBytes ?? 0)}
                          </span>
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

          {(downloadError || progressInfo?.phase === 'done') && (
            <div className="mt-4 pt-3 border-t border-white/10">
              {downloadError && (
                <div className="flex items-center gap-2 text-xs text-rose-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                  <span>{downloadError}</span>
                </div>
              )}
              {!downloadError && progressInfo?.phase === 'done' && (
                <div className="flex items-center gap-2 text-xs text-emerald-300">
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    Download concluído ({formatBytes(progressInfo.loadedBytes)}). Arquivo salvo no seu dispositivo.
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
