interface SearchBarBuddiesProps {
  active: boolean;
}

export function SearchBarBuddies({ active }: SearchBarBuddiesProps) {
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none select-none relative h-[68px] sm:h-[78px] w-full overflow-hidden transition-all duration-200 ${
        active ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
      }`}
    >
      {/* Track sits flush on top of the search bar so buddies walk right across its edge */}
      <div className="buddy-stage mx-auto h-full w-full max-w-[700px]">
        <svg
          viewBox="0 -24 680 88"
          className="h-full w-full"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          {/* Subtle dashed ground track hints */}
          <line
            x1="20"
            y1="61"
            x2="660"
            y2="61"
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="1"
            strokeDasharray="6 8"
          />

          {/* ================= BONECO A: "Zé Lupa" (headphones + magnifying glass) ================= */}
          <g className={active ? 'buddy-a-walk' : ''}>
            {/* Contact shadow */}
            <ellipse cx="0" cy="60" rx="13" ry="2.5" fill="rgba(0,0,0,0.45)" />

            {/* Legs */}
            <g className={active ? 'buddy-leg-left' : ''} style={{ transformOrigin: '-4px 44px' }}>
              <path
                d="M -4 44 L -6 57 L -2 58"
                stroke="#E2E8F0"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
            <g className={active ? 'buddy-leg-right' : ''} style={{ transformOrigin: '4px 44px' }}>
              <path
                d="M 4 44 L 6 57 L 10 58"
                stroke="#E2E8F0"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* Body + bobbing torso */}
            <g className={active ? 'buddy-a-bob' : ''}>
              {/* Torso capsule */}
              <rect
                x="-9"
                y="26"
                width="18"
                height="20"
                rx="8"
                fill="#1E222D"
                stroke="#F4F5F7"
                strokeWidth="2.2"
              />
              {/* Tiny crimson chest stripe */}
              <path
                d="M -4 34 L 4 34"
                stroke="#E11D48"
                strokeWidth="2.2"
                strokeLinecap="round"
              />

              {/* Back arm waving */}
              <g className={active ? 'buddy-a-arm-wave' : ''} style={{ transformOrigin: '-8px 31px' }}>
                <path
                  d="M -8 31 L -17 24"
                  stroke="#F4F5F7"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                />
                <circle cx="-18" cy="23" r="2.2" fill="#F4F5F7" />
              </g>

              {/* Front arm holding magnifying glass */}
              <g className={active ? 'buddy-a-lupa' : ''} style={{ transformOrigin: '8px 31px' }}>
                <path
                  d="M 8 31 L 19 28"
                  stroke="#F4F5F7"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                />
                <line
                  x1="20"
                  y1="27"
                  x2="25"
                  y2="22"
                  stroke="#CBD5E1"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                />
                <circle
                  cx="30"
                  cy="18"
                  r="6.5"
                  fill="rgba(225,29,72,0.18)"
                  stroke="#E11D48"
                  strokeWidth="2.4"
                />
                {/* Lens glint */}
                <path
                  d="M 27 16 A 3.8 3.8 0 0 1 30 14"
                  stroke="#F4F5F7"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
              </g>

              {/* Head */}
              <g className={active ? 'buddy-a-head' : ''} style={{ transformOrigin: '0px 24px' }}>
                {/* Headphones band */}
                <path
                  d="M -11 16 A 11 11 0 0 1 11 16"
                  stroke="#E11D48"
                  strokeWidth="3"
                  fill="none"
                  strokeLinecap="round"
                />
                <circle
                  cx="0"
                  cy="16"
                  r="9.5"
                  fill="#F4F5F7"
                  stroke="#0B0C10"
                  strokeWidth="1.8"
                />
                {/* Headphone ear cups */}
                <rect x="-12.5" y="12.5" width="4.5" height="8" rx="2.2" fill="#E11D48" />
                <rect x="8" y="12.5" width="4.5" height="8" rx="2.2" fill="#E11D48" />

                {/* Blinking eyes */}
                <g className={active ? 'buddy-blink' : ''} style={{ transformOrigin: '0px 15px' }}>
                  <circle cx="-3" cy="15" r="1.5" fill="#0B0C10" />
                  <circle cx="3.8" cy="15" r="1.5" fill="#0B0C10" />
                </g>
                {/* Happy smile */}
                <path
                  d="M -2.5 19.5 Q 0.5 22 3.5 19.5"
                  stroke="#0B0C10"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  fill="none"
                />
              </g>

              {/* Speech bubble 1: "Cola aí!" */}
              <g className={active ? 'buddy-bubble-a' : 'opacity-0'}>
                <rect
                  x="-24"
                  y="-16"
                  width="54"
                  height="18"
                  rx="6"
                  fill="#1F2430"
                  stroke="rgba(255,255,255,0.22)"
                  strokeWidth="1.2"
                />
                <path d="M 0 2 L 4 7 L 7 2 Z" fill="#1F2430" />
                <text
                  x="3"
                  y="-4"
                  textAnchor="middle"
                  fill="#F4F5F7"
                  fontSize="9.5"
                  fontWeight="600"
                  fontFamily="system-ui, sans-serif"
                >
                  Cola aí! ↓
                </text>
              </g>

              {/* Floating music notes when jamming */}
              <g className={active ? 'buddy-note-1' : 'opacity-0'}>
                <text x="-18" y="4" fill="#E11D48" fontSize="13" fontWeight="700">
                  ♪
                </text>
              </g>
              <g className={active ? 'buddy-note-2' : 'opacity-0'}>
                <text x="14" y="0" fill="#F4F5F7" fontSize="12" fontWeight="700">
                  ♫
                </text>
              </g>
            </g>
          </g>

          {/* ================= BONECO B: "Beto Link" (chasing & bouncing Play box) ================= */}
          <g className={active ? 'buddy-b-walk' : ''}>
            {/* Contact shadow */}
            <ellipse cx="0" cy="60" rx="11" ry="2.2" fill="rgba(0,0,0,0.4)" />

            {/* Legs */}
            <g className={active ? 'buddy-b-leg-left' : ''} style={{ transformOrigin: '-3.5px 46px' }}>
              <path
                d="M -3.5 46 L -7 57 L -3 58"
                stroke="#CBD5E1"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
            <g className={active ? 'buddy-b-leg-right' : ''} style={{ transformOrigin: '3.5px 46px' }}>
              <path
                d="M 3.5 46 L 7 57 L 11 58"
                stroke="#CBD5E1"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* Body */}
            <g className={active ? 'buddy-b-bob' : ''}>
              <rect
                x="-8"
                y="30"
                width="16"
                height="17"
                rx="7"
                fill="#E11D48"
                stroke="#0B0C10"
                strokeWidth="1.8"
              />
              {/* Panic / excited arms reaching up */}
              <g className={active ? 'buddy-b-arms' : ''} style={{ transformOrigin: '0px 34px' }}>
                <path
                  d="M -7 33 L -15 24"
                  stroke="#CBD5E1"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M 7 33 L 15 24"
                  stroke="#CBD5E1"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </g>

              {/* Head with goofy cap */}
              <circle
                cx="0"
                cy="20"
                r="8.5"
                fill="#F4F5F7"
                stroke="#0B0C10"
                strokeWidth="1.8"
              />
              {/* Cap */}
              <path
                d="M -8.5 18 Q 0 9 8.5 18 Z"
                fill="#334155"
                stroke="#0B0C10"
                strokeWidth="1.2"
              />
              <path
                d="M 4 17.5 L 12 17.5"
                stroke="#334155"
                strokeWidth="2.6"
                strokeLinecap="round"
              />

              {/* Wide startled eyes */}
              <g className={active ? 'buddy-blink-alt' : ''} style={{ transformOrigin: '0px 20px' }}>
                <circle cx="-2.6" cy="20.5" r="1.6" fill="#0B0C10" />
                <circle cx="3.2" cy="20.5" r="1.6" fill="#0B0C10" />
              </g>
              {/* Tiny "o" mouth */}
              <circle cx="0.5" cy="24.5" r="1.5" fill="#0B0C10" />

              {/* Flying sweat drop */}
              <path
                className={active ? 'buddy-sweat' : 'opacity-0'}
                d="M -12 12 C -14 15, -14 17, -12 17 C -10 17, -10 15, -12 12 Z"
                fill="#38BDF8"
              />

              {/* Speech bubble 2: "Opa! Vídeo?" */}
              <g className={active ? 'buddy-bubble-b' : 'opacity-0'}>
                <rect
                  x="-26"
                  y="-14"
                  width="56"
                  height="18"
                  rx="6"
                  fill="#1F2430"
                  stroke="rgba(225,29,72,0.5)"
                  strokeWidth="1.2"
                />
                <path d="M 0 4 L 3 9 L 6 4 Z" fill="#1F2430" />
                <text
                  x="2"
                  y="-2"
                  textAnchor="middle"
                  fill="#F4F5F7"
                  fontSize="9"
                  fontWeight="600"
                  fontFamily="system-ui, sans-serif"
                >
                  Música?
                </text>
              </g>
            </g>
          </g>

          {/* ================= Bouncing Play Video Cube thrown between buddies ================= */}
          <g className={active ? 'buddy-play-box' : 'buddy-play-box-rest'}>
            <rect
              x="-13"
              y="-10"
              width="26"
              height="20"
              rx="6"
              fill="#E11D48"
              stroke="#F4F5F7"
              strokeWidth="1.8"
            />
            <polygon points="-3,-4.5 -3,4.5 5.5,0" fill="#FFFFFF" />
          </g>

          {/* ================= Tiny comic surprise "!" above the cube bounce ================= */}
          <g className={active ? 'buddy-exclaim' : 'opacity-0'}>
            <text
              x="0"
              y="0"
              textAnchor="middle"
              fill="#FBBF24"
              fontSize="14"
              fontWeight="800"
              fontFamily="system-ui, sans-serif"
            >
              !
            </text>
          </g>
        </svg>
      </div>
    </div>
  );
}
