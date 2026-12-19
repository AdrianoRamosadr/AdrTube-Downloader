import { useState } from 'react';
import { Film, Loader2, Music, X } from 'lucide-react';
import type { FormatMode, YouTubeSearchResult } from '../types';

interface SearchResultsGridProps {
  query: string;
  results: YouTubeSearchResult[];
  activeSelection: { id: string; mode: FormatMode } | null;
  onSelect: (result: YouTubeSearchResult, mode: FormatMode) => void;
  onClear: () => void;
}

function SearchCard({
  item,
  selectingMode,
  isBusy,
  onSelect,
}: {
  item: YouTubeSearchResult;
  selectingMode: FormatMode | null;
  isBusy: boolean;
  onSelect: (result: YouTubeSearchResult, mode: FormatMode) => void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const proxiedThumb = `/api/thumbnail?url=${encodeURIComponent(item.thumbnailUrl)}`;

  return (
    <article className="flex flex-col overflow-hidden rounded-xl border border-white/10 bg-[#14161D] transition-colors hover:border-white/20">
      <div className="relative aspect-video w-full overflow-hidden bg-[#0B0C10]">
        {!thumbFailed ? (
          <img
            src={proxiedThumb}
            alt={item.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setThumbFailed(true)}
            className="h-full w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#181B24] to-[#0B0C10] px-4 text-center">
            <Film className="h-7 w-7 text-[#94A3B8]" />
            <span className="line-clamp-2 text-xs text-[#94A3B8]">{item.title}</span>
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/80 via-black/35 to-transparent" />
        <div className="absolute bottom-2.5 right-2.5 rounded bg-black/85 px-2 py-0.5 font-mono text-xs font-medium text-white tabular-nums">
          {item.duration}
        </div>
      </div>

      <div className="flex flex-1 flex-col justify-between gap-4 p-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[#94A3B8]">
            <span className="max-w-[170px] truncate text-[#CBD5E1]">{item.channel}</span>
            {item.views && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{item.views}</span>
              </>
            )}
            {item.published && (
              <>
                <span aria-hidden="true">·</span>
                <span>{item.published}</span>
              </>
            )}
          </div>

          <h3 className="mt-1.5 line-clamp-2 font-display text-sm sm:text-[15px] font-semibold leading-snug text-white">
            {item.title}
          </h3>
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-white/10 pt-3">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onSelect(item, 'video')}
            className="inline-flex min-h-[42px] sm:min-h-[38px] items-center justify-center gap-1.5 rounded-lg bg-[#E11D48] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            {selectingMode === 'video' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>Abrindo...</span>
              </>
            ) : (
              <>
                <Film className="h-3.5 w-3.5 shrink-0" />
                <span>Baixar Vídeo</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => onSelect(item, 'audio')}
            className="inline-flex min-h-[42px] sm:min-h-[38px] items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0C10] px-3 py-2 text-xs font-medium text-white transition-colors hover:border-white/25 hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            {selectingMode === 'audio' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#E11D48]" />
                <span>Abrindo...</span>
              </>
            ) : (
              <>
                <Music className="h-3.5 w-3.5 shrink-0" />
                <span>Baixar Áudio</span>
              </>
            )}
          </button>
        </div>
      </div>
    </article>
  );
}

export function SearchResultsGrid({
  query,
  results,
  activeSelection,
  onSelect,
  onClear,
}: SearchResultsGridProps) {
  return (
    <div className="mt-8">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-lg sm:text-xl font-semibold text-white truncate">
            Resultados para &ldquo;{query}&rdquo;
          </h2>
          <p className="mt-0.5 text-xs text-[#94A3B8] tabular-nums">
            {results.length} {results.length === 1 ? 'vídeo encontrado' : 'vídeos encontrados'} no YouTube · escolha Baixar Vídeo ou Baixar Áudio
          </p>
        </div>

        <button
          type="button"
          onClick={onClear}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-[#94A3B8] transition-colors hover:border-white/25 hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
          <span>Limpar busca</span>
        </button>
      </div>

      {results.length === 0 ? (
        <div className="rounded-xl border border-white/10 bg-[#14161D] p-6 text-center text-sm text-[#94A3B8]">
          Nenhum vídeo ou música encontrado para esta pesquisa. Tente palavras diferentes.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
          {results.map((item) => (
            <SearchCard
              key={item.id}
              item={item}
              selectingMode={activeSelection?.id === item.id ? activeSelection.mode : null}
              isBusy={Boolean(activeSelection)}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}
