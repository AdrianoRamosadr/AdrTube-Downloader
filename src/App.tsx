import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertCircle,
  ClipboardPaste,
  Clock,
  Download,
  Film,
  Loader2,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { VideoInspector } from './components/VideoInspector';
import type {
  AnalyzedVideo,
  DownloadHistoryItem,
  PlatformFilter,
  VideoFormatOption,
} from './types';

const HISTORY_STORAGE_KEY = 'adrtube_download_history_v1';

const SAMPLE_URLS = {
  facebook: 'https://www.facebook.com/facebook/videos/10153231379946729/',
  youtube: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
};

function formatHistoryDate(ts: number): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

export default function App() {
  const [urlInput, setUrlInput] = useState('');
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>('auto');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [analyzedVideo, setAnalyzedVideo] = useState<AnalyzedVideo | null>(null);
  const [history, setHistory] = useState<DownloadHistoryItem[]>(() => {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as DownloadHistoryItem[];
      return Array.isArray(parsed) ? parsed.slice(0, 12) : [];
    } catch {
      return [];
    }
  });
  const [studioImgError, setStudioImgError] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history));
    } catch {
      // ignore storage quota failures
    }
  }, [history]);

  async function analyzeUrl(targetUrl: string, filterOverride?: PlatformFilter) {
    const trimmed = targetUrl.trim();
    if (!trimmed) {
      setErrorMsg('Cole um link público do YouTube ou Facebook para iniciar a análise.');
      inputRef.current?.focus();
      return;
    }

    setIsAnalyzing(true);
    setErrorMsg(null);
    setAnalyzedVideo(null);

    try {
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: trimmed,
          preferredPlatform: filterOverride ?? platformFilter,
        }),
      });

      const data = (await response.json()) as AnalyzedVideo & { error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Não foi possível analisar o link informado.');
      }

      setAnalyzedVideo(data);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Falha de conexão ao analisar o vídeo.'
      );
    } finally {
      setIsAnalyzing(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void analyzeUrl(urlInput);
  }

  async function handlePasteFromClipboard() {
    setErrorMsg(null);
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          setUrlInput(text.trim());
          void analyzeUrl(text.trim());
          return;
        }
      }
    } catch {
      // Clipboard read permission denied; focus input so user can paste manually
    }
    inputRef.current?.focus();
  }

  function handleSampleClick(url: string, platform: PlatformFilter) {
    setPlatformFilter(platform);
    setUrlInput(url);
    void analyzeUrl(url, platform);
  }

  function handleDownloadComplete(video: AnalyzedVideo, format: VideoFormatOption) {
    const newItem: DownloadHistoryItem = {
      id: `${video.id}-${Date.now()}`,
      platform: video.platform,
      title: video.title,
      uploader: video.uploader,
      webpageUrl: video.webpageUrl,
      thumbnailUrl: video.thumbnailUrl,
      formatLabel: `${format.label} (${format.ext.toUpperCase()})`,
      mode: format.mode,
      timestamp: Date.now(),
    };

    setHistory((prev) => [newItem, ...prev.filter((i) => i.webpageUrl !== video.webpageUrl)].slice(0, 12));
  }

  function handleReanalyzeHistory(item: DownloadHistoryItem) {
    setPlatformFilter(item.platform);
    setUrlInput(item.webpageUrl);
    document.getElementById('baixar')?.scrollIntoView({ behavior: 'smooth' });
    void analyzeUrl(item.webpageUrl, item.platform);
  }

  function handleClearHistory() {
    setHistory([]);
  }

  return (
    <div className="min-h-screen bg-[#0B0C10] text-[#F4F5F7]">
      {/* Top Bar Contract: Exactly 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0B0C10]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-8 px-6 py-4">
          <a
            href="#baixar"
            className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            AdrTube Downloader
          </a>

          <nav
            aria-label="Navegação principal"
            className="hidden md:flex items-center gap-7 text-sm font-medium text-[#94A3B8]"
          >
            <a
              href="#baixar"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Baixar Vídeo
            </a>
            <a
              href="#historico"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Histórico
            </a>
            <a
              href="#formatos"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Formatos
            </a>
            <a
              href="#como-usar"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Como Usar
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => {
                document.getElementById('baixar')?.scrollIntoView({ behavior: 'smooth' });
                void handlePasteFromClipboard();
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE123C] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>Colar Link</span>
            </button>
          </div>
        </div>
      </header>

      <main>
        {/* Hero & Active Downloader Workspace */}
        <section id="baixar" className="mx-auto max-w-[1200px] px-6 pt-14 pb-16 md:pt-20 md:pb-24">
          <div className="max-w-3xl">
            <h1 className="font-display text-[clamp(2.25rem,4vw,3.5rem)] font-bold leading-[1.1] tracking-tight text-white [text-wrap:balance]">
              Baixe vídeos do YouTube e Facebook em segundos.
            </h1>
            <p className="mt-4 max-w-2xl text-base leading-relaxed text-[#94A3B8]">
              Cole o link de qualquer vídeo público para extrair arquivos MP4 em alta definição ou faixas de áudio MP3 diretamente no seu dispositivo.
            </p>
          </div>

          {/* Interactive Platform Filter + URL Input */}
          <div className="mt-10">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-4">
              <div
                role="tablist"
                aria-label="Filtrar plataforma"
                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#14161D] p-1"
              >
                {(
                  [
                    { id: 'auto', label: 'Automático' },
                    { id: 'youtube', label: 'YouTube' },
                    { id: 'facebook', label: 'Facebook' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    role="tab"
                    aria-selected={platformFilter === tab.id}
                    type="button"
                    onClick={() => setPlatformFilter(tab.id)}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      platformFilter === tab.id
                        ? 'bg-[#1F2430] text-white'
                        : 'text-[#94A3B8] hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-[#94A3B8]">
                <span>Testar rápido:</span>
                <button
                  type="button"
                  onClick={() => handleSampleClick(SAMPLE_URLS.facebook, 'facebook')}
                  className="text-white/80 underline decoration-white/25 underline-offset-4 hover:text-white hover:decoration-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Vídeo do Facebook
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => handleSampleClick(SAMPLE_URLS.youtube, 'youtube')}
                  className="text-white/80 underline decoration-white/25 underline-offset-4 hover:text-white hover:decoration-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Vídeo do YouTube
                </button>
              </div>
            </div>

            <form
              onSubmit={handleSubmit}
              className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 rounded-xl border border-white/10 bg-[#14161D] p-2.5 focus-within:border-[#E11D48] transition-colors"
            >
              <div className="flex flex-1 items-center gap-3 px-2">
                <Search className="h-4 w-4 text-[#94A3B8] shrink-0" />
                <input
                  ref={inputRef}
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=... ou https://www.facebook.com/watch/?v=..."
                  aria-label="Link do vídeo do YouTube ou Facebook"
                  className="w-full bg-transparent py-2.5 text-sm text-white placeholder-[#64748B] focus:outline-none"
                />
                {urlInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlInput('');
                      setErrorMsg(null);
                      inputRef.current?.focus();
                    }}
                    aria-label="Limpar campo"
                    className="rounded-md p-1.5 text-[#94A3B8] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handlePasteFromClipboard}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-4 py-2.5 text-xs font-medium text-[#CBD5E1] hover:text-white hover:border-white/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  <span>Colar</span>
                </button>

                <button
                  type="submit"
                  disabled={isAnalyzing}
                  className="inline-flex flex-1 sm:flex-initial items-center justify-center gap-2 rounded-lg bg-[#E11D48] px-6 py-2.5 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-60 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {isAnalyzing ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Analisando...</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" />
                      <span>Analisar Vídeo</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>

          {/* Error Feedback */}
          {errorMsg && (
            <div
              role="alert"
              className="mt-6 flex items-start justify-between gap-4 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200"
            >
              <div className="flex items-start gap-3">
                <AlertCircle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
                <p className="leading-relaxed">{errorMsg}</p>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                aria-label="Fechar aviso"
                className="text-rose-300 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* Loading Skeleton matching VideoInspector geometry */}
          {isAnalyzing && (
            <div className="mt-8 rounded-xl border border-white/10 bg-[#14161D] p-6 md:p-8 animate-pulse">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                <div className="lg:col-span-5 space-y-4">
                  <div className="aspect-video w-full rounded-lg bg-white/5" />
                  <div className="h-3 w-40 rounded bg-white/5" />
                  <div className="h-5 w-4/5 rounded bg-white/5" />
                </div>
                <div className="lg:col-span-7 space-y-4">
                  <div className="flex items-center justify-between border-b border-white/10 pb-4">
                    <div className="h-5 w-40 rounded bg-white/5" />
                    <div className="h-8 w-44 rounded-lg bg-white/5" />
                  </div>
                  {[1, 2, 3, 4].map((row) => (
                    <div key={row} className="flex items-center justify-between py-3">
                      <div className="space-y-2">
                        <div className="h-4 w-36 rounded bg-white/5" />
                        <div className="h-3 w-24 rounded bg-white/5" />
                      </div>
                      <div className="h-9 w-24 rounded-lg bg-white/5" />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Active Analyzed Result */}
          {analyzedVideo && !isAnalyzing && (
            <div className="mt-8">
              <VideoInspector
                video={analyzedVideo}
                onDownloadComplete={handleDownloadComplete}
                onTryFacebookSample={() => handleSampleClick(SAMPLE_URLS.facebook, 'facebook')}
              />
            </div>
          )}
        </section>

        {/* Download History Section */}
        <section id="historico" className="border-t border-white/10 py-16">
          <div className="mx-auto max-w-[1200px] px-6">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 className="font-display text-2xl font-bold tracking-tight text-white">
                  Histórico recente
                </h2>
                <p className="mt-1 text-sm text-[#94A3B8]">
                  Seus downloads recentes salvos localmente neste navegador para acesso rápido.
                </p>
              </div>

              {history.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearHistory}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-[#94A3B8] hover:text-white hover:border-white/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Limpar histórico</span>
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <div className="mt-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#14161D] p-6">
                <div className="flex items-center gap-3.5">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#0B0C10] border border-white/10 text-[#94A3B8] shrink-0">
                    <Clock className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-sm font-medium text-white">
                      Nenhum download registrado ainda
                    </p>
                    <p className="text-xs text-[#94A3B8]">
                      Quando você baixar um vídeo ou áudio acima, ele aparecerá aqui para reanálise rápida.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => inputRef.current?.focus()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-4 py-2 text-xs font-medium text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>Analisar primeiro link</span>
                </button>
              </div>
            ) : (
              <div className="mt-6 overflow-hidden rounded-xl border border-white/10 bg-[#14161D] divide-y divide-white/10">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 px-5 py-4 hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="min-w-0 flex items-center gap-4">
                      <div className="flex h-10 w-14 items-center justify-center overflow-hidden rounded bg-[#0B0C10] border border-white/10 shrink-0">
                        <Film className="h-4 w-4 text-[#94A3B8]" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white truncate">
                          {item.title}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#94A3B8] tabular-nums">
                          <span className="text-white/80">
                            {item.platform === 'youtube' ? 'YouTube' : 'Facebook'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{item.formatLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatHistoryDate(item.timestamp)}</span>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleReanalyzeHistory(item)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-3.5 py-2 text-xs font-medium text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Reanalisar</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Capabilities Bento Grid */}
        <section id="formatos" className="border-t border-white/10 py-16">
          <div className="mx-auto max-w-[1200px] px-6">
            <div className="max-w-2xl">
              <h2 className="font-display text-2xl font-bold tracking-tight text-white">
                Recursos e formatos suportados
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                Extração direta com processamento de áudio e vídeo integrado no servidor para gerar arquivos compatíveis com qualquer reprodutor.
              </p>
            </div>

            <div className="mt-8 grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-7 rounded-xl border border-white/10 bg-[#14161D] p-7">
                <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                  01. Vídeo em Alta Definição
                </span>
                <h3 className="mt-2 font-display text-xl font-semibold text-white">
                  YouTube Watch, Shorts e Streams MP4
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                  Suporte a links <span className="font-mono text-white/80">youtube.com</span>, <span className="font-mono text-white/80">youtu.be</span> e Shorts com seleção por resolução (360p, 480p, 720p HD, 1080p Full HD até 4K) e união automática das faixas de vídeo e áudio em MP4.
                </p>
              </div>

              <div className="lg:col-span-5 rounded-xl border border-white/10 bg-[#14161D] p-7">
                <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                  02. Redes Sociais
                </span>
                <h3 className="mt-2 font-display text-xl font-semibold text-white">
                  Facebook Watch, Reels e Links Curtos
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                  Compatível com vídeos públicos de páginas, Reels e links <span className="font-mono text-white/80">fb.watch</span>, oferecendo download direto nas qualidades HD e SD originais.
                </p>
              </div>

              <div className="lg:col-span-12 rounded-xl border border-white/10 bg-[#14161D] p-7 flex flex-col md:flex-row md:items-center justify-between gap-6">
                <div className="max-w-2xl">
                  <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                    03. Conversão de Áudio
                  </span>
                  <h3 className="mt-2 font-display text-xl font-semibold text-white">
                    Extração limpa em MP3 (320 kbps / 192 kbps) e M4A
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                    Converta palestras, podcasts ou trilhas sonoras de vídeos públicos diretamente para MP3 em alta taxa de bits ou baixe o fluxo original AAC/M4A sem perdas adicionais.
                  </p>
                </div>

                <div className="flex items-center gap-6 border-t md:border-t-0 md:border-l border-white/10 pt-4 md:pt-0 md:pl-8 shrink-0 font-mono text-xs tabular-nums text-[#94A3B8]">
                  <div>
                    <div className="text-lg font-semibold text-white">MP4</div>
                    <div>Vídeo + Áudio</div>
                  </div>
                  <div>
                    <div className="text-lg font-semibold text-white">320k</div>
                    <div>MP3 Estéreo</div>
                  </div>
                  <div>
                    <div className="text-lg font-semibold text-white">M4A</div>
                    <div>AAC Original</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* How To Use Split Section with Generated Studio Image */}
        <section id="como-usar" className="border-t border-white/10 py-16">
          <div className="mx-auto max-w-[1200px] px-6">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
              <div className="lg:col-span-6 flex flex-col justify-center">
                <h2 className="font-display text-2xl font-bold tracking-tight text-white">
                  Como baixar em três passos
                </h2>
                <p className="mt-2 text-sm text-[#94A3B8]">
                  Sem cadastros, sem extensões externas e sem etapas desnecessárias.
                </p>

                <div className="mt-8 space-y-6">
                  <div className="border-b border-white/10 pb-5">
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      01. Copie o link do vídeo
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      Acesse o vídeo público no YouTube ou Facebook, copie o endereço da barra do navegador ou use o botão Compartilhar.
                    </p>
                  </div>

                  <div className="border-b border-white/10 pb-5">
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      02. Analise os formatos disponíveis
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      Cole o endereço no AdrTube Downloader e clique em Analisar Vídeo para visualizar a miniatura, duração e qualidades reais.
                    </p>
                  </div>

                  <div>
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      03. Salve o arquivo no seu dispositivo
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      Clique em Baixar na resolução MP4 desejada ou na aba de áudio MP3 e acompanhe a transferência em tempo real.
                    </p>
                  </div>
                </div>
              </div>

              <div className="lg:col-span-6">
                <div className="relative h-full min-h-[280px] overflow-hidden rounded-xl border border-white/10 bg-[#14161D]">
                  {!studioImgError ? (
                    <img
                      src="/src/assets/images/studio_media_desk_1797514281874.jpg"
                      alt="Estação de edição e mídia do AdrTube Downloader"
                      referrerPolicy="no-referrer"
                      onError={() => setStudioImgError(true)}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full min-h-[280px] w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#1A1D26] to-[#0B0C10] p-8 text-center">
                      <Film className="h-10 w-10 text-[#E11D48]" />
                      <span className="font-display text-base font-semibold text-white">
                        AdrTube Downloader Studio
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-white/10 py-10">
        <div className="mx-auto flex max-w-[1200px] flex-col sm:flex-row items-start sm:items-center justify-between gap-6 px-6 text-xs text-[#94A3B8]">
          <div>
            <span className="font-display text-sm font-semibold text-white">
              AdrTube Downloader
            </span>
            <p className="mt-1">
              Ferramenta para download pessoal de vídeos e áudios públicos do YouTube e Facebook.
            </p>
          </div>

          <div className="flex items-center gap-6">
            <a href="#baixar" className="hover:text-white transition-colors whitespace-nowrap">
              Baixar Vídeo
            </a>
            <a href="#historico" className="hover:text-white transition-colors whitespace-nowrap">
              Histórico
            </a>
            <a href="#formatos" className="hover:text-white transition-colors whitespace-nowrap">
              Formatos
            </a>
            <a href="#como-usar" className="hover:text-white transition-colors whitespace-nowrap">
              Como Usar
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
