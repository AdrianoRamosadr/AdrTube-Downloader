import { useEffect, useState } from 'react';

const FUNNY_HINTS = [
  'Cola um link antes que o Beto tropece!',
  'Aquela música pros bonecos dançarem...',
  'Ei, digita algo — eles estão com tédio',
  'TikTok sem logo? Solta o link aqui',
  'MP3 com capa? Trabalho preferido deles',
  'Juro que ninguém vai ver o que baixou',
  'Ex.: Matuê - Vampiro (aumenta o som!)',
  'Silêncio total... o Zé Lupa já tá roncando',
];

const FALLBACK_HINT = 'Pesquise uma música ou vídeo no YouTube ou cole um link...';

type TypingPhase = 'typing' | 'pausing' | 'deleting' | 'waiting';

interface IdleSearchHintProps {
  active: boolean;
  dimmed?: boolean;
}

export function IdleSearchHint({ active, dimmed = false }: IdleSearchHintProps) {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [phraseIndex, setPhraseIndex] = useState(0);
  const [charCount, setCharCount] = useState(0);
  const [phase, setPhase] = useState<TypingPhase>('typing');
  const [isWiggling, setIsWiggling] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!active || prefersReducedMotion) {
      return;
    }

    const currentPhrase = FUNNY_HINTS[phraseIndex];
    let delay = 50;

    if (phase === 'typing') {
      delay = charCount === currentPhrase.length ? 40 : 36 + (charCount % 3) * 12;
    } else if (phase === 'pausing') {
      delay = 2100;
    } else if (phase === 'deleting') {
      delay = charCount === 0 ? 180 : 20;
    } else {
      delay = 240;
    }

    const timer = window.setTimeout(() => {
      if (phase === 'typing') {
        if (charCount < currentPhrase.length) {
          setCharCount((prev) => prev + 1);
        } else {
          setPhase('pausing');
          setIsWiggling(true);
        }
      } else if (phase === 'pausing') {
        setIsWiggling(false);
        setPhase('deleting');
      } else if (phase === 'deleting') {
        if (charCount > 0) {
          setCharCount((prev) => prev - 1);
        } else {
          setPhase('waiting');
        }
      } else {
        setPhraseIndex((prev) => (prev + 1) % FUNNY_HINTS.length);
        setPhase('typing');
      }
    }, delay);

    return () => window.clearTimeout(timer);
  }, [active, charCount, phase, phraseIndex, prefersReducedMotion]);

  if (!active) return null;

  if (prefersReducedMotion) {
    return (
      <span
        aria-hidden="true"
        className={`pointer-events-none select-none absolute inset-y-0 left-0 right-0 flex items-center text-sm text-[#64748B] transition-opacity duration-150 ${
          dimmed ? 'opacity-50' : 'opacity-100'
        }`}
      >
        <span className="truncate">{FALLBACK_HINT}</span>
      </span>
    );
  }

  const displayedText = FUNNY_HINTS[phraseIndex].slice(0, charCount);

  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none select-none absolute inset-y-0 left-0 right-0 flex items-center text-sm text-[#8592A6] transition-opacity duration-150 overflow-hidden ${
        dimmed ? 'opacity-45' : 'opacity-100'
      }`}
    >
      <span
        className={`truncate whitespace-pre ${
          isWiggling ? 'idle-hint-nudge' : ''
        }`}
      >
        {displayedText}
      </span>
      <span className="idle-caret ml-0.5 inline-block h-4 w-[2px] shrink-0 rounded-full bg-[#E11D48]" />
    </span>
  );
}
