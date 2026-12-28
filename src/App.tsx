import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertCircle,
  ClipboardPaste,
  Clock,
  Download,
  Film,
  Loader2,
  Menu,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { IdleSearchHint } from './components/IdleSearchHint';
import { SearchBarBuddies } from './components/SearchBarBuddies';
import { SearchResultsGrid } from './components/SearchResultsGrid';
import { VideoInspector } from './components/VideoInspector';
import type {
  AnalyzedVideo,
  DownloadHistoryItem,
  FormatMode,
  Platform,
  PlatformFilter,
  VideoFormatOption,
  YouTubeSearchResult,
} from './types';

const HISTORY_STORAGE_KEY = 'adrtube_download_history_v2';

const SAMPLE_URLS = {
  youtube: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
  tiktok: 'https://www.tiktok.com/@tiktok/video/7106594312292453675',
  facebook: 'https://www.facebook.com/facebook/videos/10153231379946729/',
};

const PLATFORM_LABELS: Record<Platform, string> = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  instagram: 'Instagram',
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

function looksLikeUrl(value: string): boolean {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  return /^(?:www\.|m\.|vm\.|vt\.|music\.)?(?:youtube\.com|youtu\.be|facebook\.com|fb\.watch|fb\.com|tiktok\.com|instagram\.com|instagr\.am)\//i.test(
    trimmed
  );
}

function normalizeUrlInput(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export default function App() {
  const [urlInput, setUrlInput] = useState('');
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>('auto');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [analyzedVideo, setAnalyzedVideo] = useState<AnalyzedVideo | null>(null);
  const [inspectorInitialMode, setInspectorInitialMode] = useState<FormatMode>('video');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<YouTubeSearchResult[] | null>(null);
  const [selectingResult, setSelectingResult] = useState<{
    id: string;
    mode: FormatMode;
  } | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [history, setHistory] = useState<DownloadHistoryItem[]>(() => {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as DownloadHistoryItem[];
      return Array.isArray(parsed)
        ? parsed
            .filter(
              (item) =>
                item.platform === 'youtube' ||
                item.platform === 'facebook' ||
                item.platform === 'tiktok' ||
                item.platform === 'instagram'
            )
            .slice(0, 12)
        : [];
    } catch {
      return [];
    }
  });
  const [studioImgError, setStudioImgError] = useState(false);

  const [isInputFocused, setIsInputFocused] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);
  const isUrlMode = looksLikeUrl(urlInput);
  const showIdleSearchAnimation = !urlInput && !isAnalyzing && !isSearching;

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history));
    } catch {
      // ignore storage quota failures
    }
  }, [history]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const origin = window.location.origin;
    const canonicalUrl = `${origin}${window.location.pathname}`;
    const absoluteOgImage = `${origin}/og-image.jpg`;

    let canonicalLink = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!canonicalLink) {
      canonicalLink = document.createElement('link');
      canonicalLink.rel = 'canonical';
      document.head.appendChild(canonicalLink);
    }
    canonicalLink.href = canonicalUrl;

    const setMeta = (selector: string, attr: 'property' | 'name', key: string, content: string) => {
      let meta = document.querySelector<HTMLMetaElement>(selector);
      if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute(attr, key);
        document.head.appendChild(meta);
      }
      meta.content = content;
    };

    setMeta('meta[property="og:url"]', 'property', 'og:url', canonicalUrl);
    setMeta('meta[property="og:image"]', 'property', 'og:image', absoluteOgImage);
    setMeta('meta[name="twitter:image"]', 'name', 'twitter:image', absoluteOgImage);
  }, []);

  async function analyzeUrl(
    targetUrl: string,
    filterOverride?: PlatformFilter,
    options?: {
      initialMode?: FormatMode;
      keepSearchResults?: boolean;
      scrollToInspector?: boolean;
    }
  ) {
    const trimmed = normalizeUrlInput(targetUrl);
    if (!targetUrl.trim()) {
      setErrorMsg(
        'Digite o nome de uma música ou vídeo, ou cole um link público do YouTube, Facebook, TikTok ou Instagram.'
      );
      inputRef.current?.focus();
      return;
    }

    setIsAnalyzing(true);
    setErrorMsg(null);
    setAnalyzedVideo(null);
    setInspectorInitialMode(options?.initialMode ?? 'video');
    if (!options?.keepSearchResults) {
      setSearchResults(null);
      setSearchQuery('');
    }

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
      if (options?.scrollToInspector) {
        setTimeout(() => {
          inspectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 60);
      }
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Falha de conexão ao analisar o vídeo.'
      );
    } finally {
      setIsAnalyzing(false);
    }
  }

  async function searchYouTube(rawQuery: string) {
    const query = rawQuery.trim();
    if (query.length < 2) {
      setErrorMsg(
        'Digite pelo menos 2 letras para pesquisar no YouTube ou cole um link público.'
      );
      inputRef.current?.focus();
      return;
    }

    setIsSearching(true);
    setErrorMsg(null);
    setAnalyzedVideo(null);
    setSearchQuery(query);
    setSearchResults(null);

    try {
      const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
      const data = (await response.json()) as {
        query?: string;
        results?: YouTubeSearchResult[];
        error?: string;
      };
      if (!response.ok) {
        throw new Error(data.error || 'Não foi possível pesquisar no YouTube agora.');
      }

      setSearchResults(Array.isArray(data.results) ? data.results : []);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Falha de conexão ao pesquisar no YouTube.'
      );
    } finally {
      setIsSearching(false);
    }
  }

  async function handleSelectSearchResult(result: YouTubeSearchResult, mode: FormatMode) {
    if (selectingResult || isAnalyzing) return;
    setSelectingResult({ id: result.id, mode });
    try {
      await analyzeUrl(result.webpageUrl, 'youtube', {
        initialMode: mode,
        keepSearchResults: true,
        scrollToInspector: true,
      });
    } finally {
      setSelectingResult(null);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setErrorMsg(
        'Digite o nome de uma música ou vídeo para pesquisar no YouTube, ou cole um link público.'
      );
      inputRef.current?.focus();
      return;
    }

    if (looksLikeUrl(trimmed)) {
      void analyzeUrl(trimmed);
    } else {
      void searchYouTube(trimmed);
    }
  }

  async function handlePasteFromClipboard() {
    setErrorMsg(null);
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          const pasted = text.trim();
          setUrlInput(pasted);
          if (looksLikeUrl(pasted)) {
            void analyzeUrl(pasted);
          } else {
            void searchYouTube(pasted);
          }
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

    setHistory((prev) =>
      [newItem, ...prev.filter((i) => i.webpageUrl !== video.webpageUrl)].slice(0, 12)
    );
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

  function handleNavClick() {
    setMobileMenuOpen(false);
  }

  return (
    <div className="min-h-screen bg-[#0B0C10] text-[#F4F5F7]">
      {/* Top Bar Contract: 3 zones on desktop, compact responsive drawer on mobile */}
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0B0C10]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-4 sm:gap-8 px-4 sm:px-6 py-3.5 sm:py-4">
          <a
            href="#baixar"
            className="font-display text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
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

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setMobileMenuOpen(false);
                document.getElementById('baixar')?.scrollIntoView({ behavior: 'smooth' });
                void handlePasteFromClipboard();
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-3.5 sm:px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE123C] transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[38px]"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>Colar Link</span>
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-label={mobileMenuOpen ? 'Fechar menu' : 'Abrir menu'}
              aria-expanded={mobileMenuOpen}
              className="inline-flex md:hidden h-10 w-10 items-center justify-center rounded-lg border border-white/10 text-[#CBD5E1] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Mobile Drawer Navigation */}
        {mobileMenuOpen && (
          <nav
            aria-label="Menu mobile"
            className="md:hidden border-t border-white/10 bg-[#0B0C10] px-4 py-3 flex flex-col gap-1"
          >
            <a
              href="#baixar"
              onClick={handleNavClick}
              className="rounded-lg px-3 py-2.5 text-sm font-medium text-[#CBD5E1] hover:bg-white/5 hover:text-white"
            >
              Baixar Vídeo
            </a>
            <a
              href="#historico"
              onClick={handleNavClick}
              className="rounded-lg px-3 py-2.5 text-sm font-medium text-[#CBD5E1] hover:bg-white/5 hover:text-white"
            >
              Histórico
            </a>
            <a
              href="#formatos"
              onClick={handleNavClick}
              className="rounded-lg px-3 py-2.5 text-sm font-medium text-[#CBD5E1] hover:bg-white/5 hover:text-white"
            >
              Formatos
            </a>
            <a
              href="#como-usar"
              onClick={handleNavClick}
              className="rounded-lg px-3 py-2.5 text-sm font-medium text-[#CBD5E1] hover:bg-white/5 hover:text-white"
            >
              Como Usar
            </a>
          </nav>
        )}
      </header>

      <main>
        {/* Hero & Active Downloader Workspace */}
        <section
          id="baixar"
          className="mx-auto max-w-[1200px] px-4 sm:px-6 pt-10 pb-14 sm:pt-14 sm:pb-16 md:pt-20 md:pb-24"
        >
          <div className="max-w-3xl">
            <h1 className="font-display text-[clamp(1.85rem,4.2vw,3.5rem)] font-bold leading-[1.12] tracking-tight text-white [text-wrap:balance]">
              Baixe vídeos do YouTube, Facebook, TikTok e Instagram em segundos.
            </h1>
            <p className="mt-3.5 sm:mt-4 max-w-2xl text-sm sm:text-base leading-relaxed text-[#94A3B8]">
              Pesquise músicas e vídeos do YouTube pelo nome ou cole um link público para baixar em MP4, remover marca d&apos;água no TikTok ou extrair áudio MP3 e M4A com capa.
            </p>
          </div>

          {/* Interactive Platform Filter + Responsive URL Input */}
          <div className="mt-8 sm:mt-10">
            <div className="mb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="overflow-x-auto pb-1 sm:pb-0">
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
                      { id: 'tiktok', label: 'TikTok' },
                      { id: 'instagram', label: 'Instagram' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      role="tab"
                      aria-selected={platformFilter === tab.id}
                      type="button"
                      onClick={() => setPlatformFilter(tab.id)}
                      className={`rounded-md px-3 sm:px-3.5 py-2 sm:py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        platformFilter === tab.id
                          ? 'bg-[#1F2430] text-white'
                          : 'text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 text-xs text-[#94A3B8]">
                <span>Testar rápido:</span>
                <button
                  type="button"
                  onClick={() => handleSampleClick(SAMPLE_URLS.youtube, 'youtube')}
                  className="text-white/85 underline decoration-white/25 underline-offset-4 hover:text-white hover:decoration-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  YouTube
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => handleSampleClick(SAMPLE_URLS.tiktok, 'tiktok')}
                  className="text-white/85 underline decoration-white/25 underline-offset-4 hover:text-white hover:decoration-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  TikTok
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => handleSampleClick(SAMPLE_URLS.facebook, 'facebook')}
                  className="text-white/85 underline decoration-white/25 underline-offset-4 hover:text-white hover:decoration-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Facebook
                </button>
              </div>
            </div>

            <div className="relative">
              <SearchBarBuddies active={showIdleSearchAnimation} />
              <form
                onSubmit={handleSubmit}
                className="relative overflow-hidden flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 sm:gap-3 rounded-xl border border-white/10 bg-[#14161D] p-2.5 focus-within:border-[#E11D48] transition-colors"
              >
              {showIdleSearchAnimation && (
                <span
                  aria-hidden="true"
                  className="idle-bar-glint pointer-events-none absolute inset-x-0 bottom-0 h-px"
                />
              )}

              <div className="flex flex-1 items-center gap-2.5 sm:gap-3 px-2 min-w-0">
                <Search
                  className={`h-4 w-4 shrink-0 transition-colors duration-200 ${
                    showIdleSearchAnimation
                      ? 'idle-search-peek text-[#E11D48]/85'
                      : 'text-[#94A3B8]'
                  }`}
                />
                <div className="relative flex-1 min-w-0">
                  <IdleSearchHint
                    active={showIdleSearchAnimation}
                    dimmed={isInputFocused}
                  />
                  <input
                    ref={inputRef}
                    type="text"
                    inputMode="search"
                    autoComplete="off"
                    value={urlInput}
                    onFocus={() => setIsInputFocused(true)}
                    onBlur={() => setIsInputFocused(false)}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder={
                      showIdleSearchAnimation
                        ? ''
                        : 'Pesquise uma música ou vídeo no YouTube ou cole um link...'
                    }
                    aria-label="Pesquisar no YouTube ou colar link do YouTube, Facebook, TikTok ou Instagram"
                    className="relative z-10 w-full min-w-0 bg-transparent py-2.5 text-sm text-white placeholder-[#64748B] focus:outline-none"
                  />
                </div>
                {urlInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlInput('');
                      setErrorMsg(null);
                      inputRef.current?.focus();
                    }}
                    aria-label="Limpar campo"
                    className="rounded-md p-2 text-[#94A3B8] hover:text-white hover:bg-white/5 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handlePasteFromClipboard}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-4 py-3 sm:py-2.5 text-xs font-medium text-[#CBD5E1] hover:text-white hover:border-white/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[44px]"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  <span>Colar</span>
                </button>

                <button
                  type="submit"
                  disabled={isAnalyzing || isSearching}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#E11D48] px-5 sm:px-6 py-3 sm:py-2.5 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-60 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[44px]"
                >
                  {isAnalyzing ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Analisando...</span>
                    </>
                  ) : isSearching ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Buscando...</span>
                    </>
                  ) : isUrlMode ? (
                    <>
                      <Download className="h-4 w-4" />
                      <span>Analisar Vídeo</span>
                    </>
                  ) : (
                    <>
                      <Search className="h-4 w-4" />
                      <span>Pesquisar</span>
                    </>
                  )}
                </button>
              </div>
              </form>
            </div>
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
                className="text-rose-300 hover:text-white cursor-pointer p-1"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* Loading Skeleton matching VideoInspector geometry */}
          {isAnalyzing && (
            <div className="mt-8 rounded-xl border border-white/10 bg-[#14161D] p-4 sm:p-6 md:p-8 animate-pulse">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">
                <div className="lg:col-span-5 space-y-4">
                  <div className="aspect-video w-full rounded-lg bg-white/5" />
                  <div className="h-3 w-40 rounded bg-white/5" />
                  <div className="h-5 w-4/5 rounded bg-white/5" />
                </div>
                <div className="lg:col-span-7 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
                    <div className="h-5 w-40 rounded bg-white/5" />
                    <div className="h-8 w-full sm:w-44 rounded-lg bg-white/5" />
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

          {/* Search Loading Skeleton */}
          {isSearching && (
            <div className="mt-8">
              <div className="mb-4 space-y-2">
                <div className="h-5 w-56 rounded bg-white/5 animate-pulse" />
                <div className="h-3 w-72 rounded bg-white/5 animate-pulse" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
                {[1, 2, 3, 4, 5, 6].map((idx) => (
                  <div
                    key={idx}
                    className="overflow-hidden rounded-xl border border-white/10 bg-[#14161D] animate-pulse"
                  >
                    <div className="aspect-video w-full bg-white/5" />
                    <div className="p-4 space-y-3">
                      <div className="h-3 w-36 rounded bg-white/5" />
                      <div className="h-4 w-5/6 rounded bg-white/5" />
                      <div className="grid grid-cols-2 gap-2 pt-2 border-t border-white/10">
                        <div className="h-9 rounded-lg bg-white/5" />
                        <div className="h-9 rounded-lg bg-white/5" />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active Analyzed Result */}
          {analyzedVideo && !isAnalyzing && (
            <div ref={inspectorRef} className="mt-8 scroll-mt-24">
              <VideoInspector
                video={analyzedVideo}
                initialMode={inspectorInitialMode}
                onDownloadComplete={handleDownloadComplete}
                onTrySample={(platform) =>
                  handleSampleClick(SAMPLE_URLS[platform], platform)
                }
              />
            </div>
          )}

          {/* YouTube Search Results Grid */}
          {searchResults !== null && !isSearching && (
            <SearchResultsGrid
              query={searchQuery}
              results={searchResults}
              activeSelection={selectingResult}
              onSelect={handleSelectSearchResult}
              onClear={() => {
                setSearchResults(null);
                setSearchQuery('');
              }}
            />
          )}
        </section>

        {/* Download History Section */}
        <section id="historico" className="border-t border-white/10 py-12 sm:py-16">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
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
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-[#94A3B8] hover:text-white hover:border-white/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[40px]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Limpar histórico</span>
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <div className="mt-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-6">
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
                  className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-4 py-2.5 sm:py-2 text-xs font-medium text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[40px]"
                >
                  <span>Analisar primeiro link</span>
                </button>
              </div>
            ) : (
              <div className="mt-6 overflow-hidden rounded-xl border border-white/10 bg-[#14161D] divide-y divide-white/10">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 px-4 sm:px-5 py-4 hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="min-w-0 flex items-center gap-3.5 sm:gap-4">
                      <div className="flex h-10 w-12 sm:w-14 items-center justify-center overflow-hidden rounded bg-[#0B0C10] border border-white/10 shrink-0">
                        <Film className="h-4 w-4 text-[#94A3B8]" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white truncate">
                          {item.title}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#94A3B8] tabular-nums">
                          <span className="text-white/80">
                            {PLATFORM_LABELS[item.platform]}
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
                      className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-3.5 py-2.5 sm:py-2 text-xs font-medium text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[40px]"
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
        <section id="formatos" className="border-t border-white/10 py-12 sm:py-16">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <div className="max-w-2xl">
              <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
                Plataformas e formatos suportados
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                Extração direta em nuvem ou local com seleção de qualidade e transferência otimizada para celular e computador.
              </p>
            </div>

            <div className="mt-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-5 sm:gap-6">
              <div className="lg:col-span-6 rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-7">
                <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                  01. YouTube &amp; Shorts
                </span>
                <h3 className="mt-2 font-display text-lg sm:text-xl font-semibold text-white">
                  Vídeos em MP4, Full HD e Áudio MP3 / M4A
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                  Suporte a links <span className="font-mono text-white/80">youtube.com</span> e <span className="font-mono text-white/80">youtu.be</span> e pesquisa integrada pelo nome para baixar vídeos em HD ou extrair apenas o áudio com capa.
                </p>
              </div>

              <div className="lg:col-span-6 rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-7">
                <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                  02. TikTok Sem Marca d&apos;Água
                </span>
                <h3 className="mt-2 font-display text-lg sm:text-xl font-semibold text-white">
                  Vídeos em HD, Full HD e Áudio Original
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                  Cole links <span className="font-mono text-white/80">tiktok.com</span> ou <span className="font-mono text-white/80">vm.tiktok.com</span> para baixar arquivos MP4 limpos sem marca d&apos;água em H.264/HEVC ou extrair apenas a música em MP3.
                </p>
              </div>

              <div className="lg:col-span-6 rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-7">
                <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                  03. Facebook Watch &amp; Reels
                </span>
                <h3 className="mt-2 font-display text-lg sm:text-xl font-semibold text-white">
                  Qualidades HD e SD Direto em MP4
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                  Compatível com vídeos públicos de páginas, Reels e links curtos <span className="font-mono text-white/80">fb.watch</span>, exibindo o tamanho real em MB antes de baixar.
                </p>
              </div>

              <div className="lg:col-span-6 rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-7 flex flex-col justify-between gap-5">
                <div>
                  <span className="text-xs font-medium text-[#E11D48] font-mono tabular-nums">
                    04. Instagram Reels &amp; Publicações
                  </span>
                  <h3 className="mt-2 font-display text-lg sm:text-xl font-semibold text-white">
                    Reels, IGTV e Vídeos Públicos do Feed
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                    Suporte a links <span className="font-mono text-white/80">instagram.com/reel/</span> e <span className="font-mono text-white/80">instagram.com/p/</span> de perfis públicos para salvar vídeos em MP4 no celular ou computador.
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-4 border-t border-white/10 pt-4 font-mono text-xs tabular-nums text-[#94A3B8]">
                  <div>
                    <div className="text-base sm:text-lg font-semibold text-white">MP4</div>
                    <div>Vídeo HD</div>
                  </div>
                  <div>
                    <div className="text-base sm:text-lg font-semibold text-white">320k</div>
                    <div>MP3 Áudio</div>
                  </div>
                  <div>
                    <div className="text-base sm:text-lg font-semibold text-white">Limpo</div>
                    <div>Sem logo</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* How To Use Split Section */}
        <section id="como-usar" className="border-t border-white/10 py-12 sm:py-16">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
              <div className="lg:col-span-6 flex flex-col justify-center">
                <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
                  Como baixar em três passos
                </h2>
                <p className="mt-2 text-sm text-[#94A3B8]">
                  Sem cadastros, sem aplicativos adicionais e compatível com celular ou desktop.
                </p>

                <div className="mt-6 sm:mt-8 space-y-5 sm:space-y-6">
                  <div className="border-b border-white/10 pb-5">
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      01. Copie o link do vídeo
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      No YouTube, Facebook, TikTok ou Instagram, toque em Compartilhar e escolha Copiar link na publicação pública desejada.
                    </p>
                  </div>

                  <div className="border-b border-white/10 pb-5">
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      02. Analise os formatos disponíveis
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      Cole o endereço no AdrTube Downloader e toque em Analisar Vídeo para ver miniatura, duração e tamanho em MB.
                    </p>
                  </div>

                  <div>
                    <div className="font-mono text-xs text-[#E11D48] tabular-nums">
                      03. Salve no seu dispositivo
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                      Toque em Baixar na qualidade MP4 escolhida ou na aba de áudio e acompanhe o progresso em tempo real.
                    </p>
                  </div>
                </div>
              </div>

              <div className="lg:col-span-6">
                <div className="relative h-full min-h-[220px] sm:min-h-[280px] overflow-hidden rounded-xl border border-white/10 bg-[#14161D]">
                  {!studioImgError ? (
                    <img
                      src="/src/assets/images/studio_media_desk_1797514281874.jpg"
                      alt="Estação de edição e reprodução de vídeo usada para ilustrar o AdrTube Downloader"
                      width={1376}
                      height={768}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={() => setStudioImgError(true)}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full min-h-[240px] w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#1A1D26] to-[#0B0C10] p-8 text-center">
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
        {/* FAQ Section matching JSON-LD FAQPage */}
        <section id="perguntas-frequentes" className="border-t border-white/10 py-12 sm:py-16">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <div className="max-w-2xl">
              <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
                Perguntas frequentes
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                Respostas rápidas sobre formatos, uso gratuito e privacidade no AdrTube Downloader.
              </p>
            </div>

            <div className="mt-6 grid grid-cols-1 md:grid-cols-2 gap-4">
              <details className="group rounded-xl border border-white/10 bg-[#14161D] p-5 open:border-white/20">
                <summary className="cursor-pointer list-none font-display text-sm sm:text-base font-semibold text-white flex items-center justify-between gap-4">
                  <span>O AdrTube Downloader é gratuito?</span>
                  <span aria-hidden="true" className="text-[#E11D48] font-mono text-base transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-[#94A3B8]">
                  Sim. O AdrTube Downloader é gratuito, não exige cadastro e funciona diretamente no navegador do celular ou do computador.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#14161D] p-5 open:border-white/20">
                <summary className="cursor-pointer list-none font-display text-sm sm:text-base font-semibold text-white flex items-center justify-between gap-4">
                  <span>Quais plataformas e formatos são suportados?</span>
                  <span aria-hidden="true" className="text-[#E11D48] font-mono text-base transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-[#94A3B8]">
                  Você pode pesquisar vídeos no YouTube ou colar links públicos do YouTube, Facebook, TikTok e Instagram para baixar vídeo em MP4 (até HD/Full HD quando disponível) ou extrair áudio em MP3 e M4A com capa.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#14161D] p-5 open:border-white/20">
                <summary className="cursor-pointer list-none font-display text-sm sm:text-base font-semibold text-white flex items-center justify-between gap-4">
                  <span>É possível baixar vídeos do TikTok sem marca d&apos;água?</span>
                  <span aria-hidden="true" className="text-[#E11D48] font-mono text-base transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-[#94A3B8]">
                  Sim. Ao colar um link público do TikTok, o AdrTube Downloader oferece opções limpas em MP4 sem marca d&apos;água e também permite extrair apenas o áudio original.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#14161D] p-5 open:border-white/20">
                <summary className="cursor-pointer list-none font-display text-sm sm:text-base font-semibold text-white flex items-center justify-between gap-4">
                  <span>Os vídeos baixados ficam salvos no servidor?</span>
                  <span aria-hidden="true" className="text-[#E11D48] font-mono text-base transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-[#94A3B8]">
                  Não. Não mantemos biblioteca de vídeos nem exigimos conta. O histórico recente exibido na página fica salvo apenas localmente no seu próprio navegador e pode ser apagado quando você quiser.
                </p>
              </details>
            </div>
          </div>
        </section>

        {/* Privacy, Terms & Transparency Section for AdSense Review */}
        <section id="privacidade" className="border-t border-white/10 py-12 sm:py-16">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <h2 className="sr-only">Transparência, privacidade e termos de uso</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div className="rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-6">
                <h3 className="font-display text-base font-semibold text-white">
                  Política de Privacidade
                </h3>
                <p className="mt-2.5 text-xs leading-relaxed text-[#94A3B8]">
                  O AdrTube Downloader não armazena os vídeos analisados nem exige cadastro. O histórico recente fica salvo apenas no armazenamento local do seu navegador. Utilizamos serviços de publicidade do Google AdSense, que podem empregar cookies para exibir anúncios relevantes; você pode gerenciar suas preferências nas Configurações de Anúncios do Google.
                </p>
              </div>

              <div id="termos" className="rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-6">
                <h3 className="font-display text-base font-semibold text-white">
                  Termos de Uso e Direitos Autorais
                </h3>
                <p className="mt-2.5 text-xs leading-relaxed text-[#94A3B8]">
                  Esta ferramenta destina-se exclusivamente ao download de conteúdos públicos para uso pessoal, educativo ou arquivo próprio. O usuário é integralmente responsável por respeitar os direitos autorais e os termos das plataformas de origem. Não hospedamos arquivos de mídia em nossos servidores.
                </p>
              </div>

              <div id="contato" className="rounded-xl border border-white/10 bg-[#14161D] p-5 sm:p-6">
                <h3 className="font-display text-base font-semibold text-white">
                  Sobre e Contato
                </h3>
                <p className="mt-2.5 text-xs leading-relaxed text-[#94A3B8]">
                  O AdrTube Downloader é uma aplicação web gratuita para análise e transferência de vídeos públicos do YouTube, Facebook, TikTok e Instagram. Para dúvidas, sugestões ou solicitações de remoção ou conformidade, entre em contato pelo suporte do projeto no repositório oficial.
                </p>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-white/10 py-10">
        <div className="mx-auto flex max-w-[1200px] flex-col sm:flex-row items-start sm:items-center justify-between gap-6 px-4 sm:px-6 text-xs text-[#94A3B8]">
          <div>
            <span className="font-display text-sm font-semibold text-white">
              AdrTube Downloader
            </span>
            <p className="mt-1">
              Ferramenta para download pessoal de vídeos e áudios públicos do YouTube, Facebook, TikTok e Instagram.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-5 sm:gap-6">
            <a href="#baixar" className="hover:text-white transition-colors whitespace-nowrap">
              Baixar Vídeo
            </a>
            <a href="#formatos" className="hover:text-white transition-colors whitespace-nowrap">
              Formatos
            </a>
            <a href="#como-usar" className="hover:text-white transition-colors whitespace-nowrap">
              Como Usar
            </a>
            <a href="#perguntas-frequentes" className="hover:text-white transition-colors whitespace-nowrap">
              Perguntas
            </a>
            <a href="#privacidade" className="hover:text-white transition-colors whitespace-nowrap">
              Privacidade
            </a>
            <a href="#termos" className="hover:text-white transition-colors whitespace-nowrap">
              Termos
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
