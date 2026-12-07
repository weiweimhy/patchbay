import React, { useId } from 'react'

export interface BrandMarkProps {
  size?: number
  className?: string
}

/**
 * Patchbay Studio Patchbay precision dual-cable jack logo (synced with resources/icon.svg).
 * Uses unique SVG defs IDs per instance so TitleBar, HomeStage, and Mobile Gate never collide.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 22, className }) => {
  const uid = useId().replace(/:/g, '')
  const id = (name: string) => `pb-${name}-${uid}`

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={id('bg')} x1="24" y1="12" x2="232" y2="244" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1b2436" />
          <stop offset="48%" stopColor="#101624" />
          <stop offset="100%" stopColor="#070a11" />
        </linearGradient>
        <linearGradient id={id('sheen')} x1="128" y1="12" x2="128" y2="124" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.10" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={id('rim')} x1="128" y1="12" x2="128" y2="244" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#e2e8f0" stopOpacity="0.36" />
          <stop offset="45%" stopColor="#64748b" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.24" />
        </linearGradient>
        <linearGradient id={id('bay')} x1="128" y1="28" x2="128" y2="228" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#090e18" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#121a2a" stopOpacity="0.78" />
        </linearGradient>
        <radialGradient id={id('glow-blue')} cx="80" cy="80" r="102" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.25" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id('glow-green')} cx="176" cy="176" r="102" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34d399" stopOpacity="0.20" />
          <stop offset="100%" stopColor="#34d399" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id('metal')} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#64748b" stopOpacity="0.65" />
          <stop offset="50%" stopColor="#1e293b" stopOpacity="0.90" />
          <stop offset="100%" stopColor="#334155" stopOpacity="0.70" />
        </linearGradient>
        <linearGradient id={id('cable-blue')} x1="76" y1="80" x2="180" y2="176" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="52%" stopColor="#4f8cff" />
          <stop offset="100%" stopColor="#6366f1" />
        </linearGradient>
        <linearGradient id={id('cable-green')} x1="76" y1="176" x2="180" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#10b981" />
          <stop offset="52%" stopColor="#34d399" />
          <stop offset="100%" stopColor="#22d3ee" />
        </linearGradient>
        <linearGradient id={id('ridge-blue')} x1="76" y1="80" x2="180" y2="176" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.52" />
          <stop offset="100%" stopColor="#c7d2fe" stopOpacity="0.22" />
        </linearGradient>
        <linearGradient id={id('ridge-green')} x1="76" y1="176" x2="180" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#d1fae5" stopOpacity="0.46" />
          <stop offset="100%" stopColor="#cffafe" stopOpacity="0.58" />
        </linearGradient>
        <filter id={id('cable-shadow')} filterUnits="userSpaceOnUse" x="0" y="0" width="256" height="256">
          <feDropShadow dx="0" dy="5" stdDeviation="5" floodColor="#020617" floodOpacity="0.68" />
        </filter>
        <filter id={id('core-glow')} filterUnits="userSpaceOnUse" x="0" y="0" width="256" height="256">
          <feGaussianBlur stdDeviation="2.8" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <clipPath id={id('clip')}>
          <rect x="12" y="12" width="232" height="232" rx="54" />
        </clipPath>
      </defs>

      <g>
        <rect x="12" y="12" width="232" height="232" rx="54" fill={`url(#${id('bg')})`} />
        <g clipPath={`url(#${id('clip')})`}>
          <rect x="12" y="12" width="232" height="112" fill={`url(#${id('sheen')})`} />
          <circle cx="80" cy="80" r="102" fill={`url(#${id('glow-blue')})`} />
          <circle cx="176" cy="176" r="102" fill={`url(#${id('glow-green')})`} />
        </g>
        <rect
          x="28"
          y="28"
          width="200"
          height="200"
          rx="40"
          fill={`url(#${id('bay')})`}
          stroke="#ffffff"
          strokeOpacity="0.065"
          strokeWidth="1.5"
        />
        <rect
          x="13"
          y="13"
          width="230"
          height="230"
          rx="53"
          fill="none"
          stroke={`url(#${id('rim')})`}
          strokeWidth="2.5"
        />
      </g>

      <g>
        <circle cx="76" cy="80" r="28" fill="#05080f" stroke={`url(#${id('metal')})`} strokeWidth="2" />
        <circle cx="76" cy="80" r="21" fill="#0b1220" stroke="#38bdf8" strokeOpacity="0.40" strokeWidth="2.5" />
        <circle cx="180" cy="176" r="28" fill="#05080f" stroke={`url(#${id('metal')})`} strokeWidth="2" />
        <circle cx="180" cy="176" r="21" fill="#0b1220" stroke="#6366f1" strokeOpacity="0.45" strokeWidth="2.5" />
        <circle cx="76" cy="176" r="28" fill="#05080f" stroke={`url(#${id('metal')})`} strokeWidth="2" />
        <circle cx="76" cy="176" r="21" fill="#0b1220" stroke="#10b981" strokeOpacity="0.42" strokeWidth="2.5" />
        <circle cx="180" cy="80" r="28" fill="#05080f" stroke={`url(#${id('metal')})`} strokeWidth="2" />
        <circle cx="180" cy="80" r="21" fill="#0b1220" stroke="#22d3ee" strokeOpacity="0.42" strokeWidth="2.5" />
      </g>

      <g>
        <g filter={`url(#${id('cable-shadow')})`}>
          <path
            d="M 76 80 C 134 80, 122 176, 180 176"
            fill="none"
            stroke={`url(#${id('cable-blue')})`}
            strokeWidth="21"
            strokeLinecap="round"
          />
          <path
            d="M 76 78.2 C 134 78.2, 122 174.2, 180 174.2"
            fill="none"
            stroke={`url(#${id('ridge-blue')})`}
            strokeWidth="3.5"
            strokeLinecap="round"
          />
        </g>
        <path
          d="M 108 156 C 124 140, 132 116, 148 100"
          fill="none"
          stroke="#080c15"
          strokeWidth="33"
          strokeLinecap="round"
          strokeOpacity="0.94"
        />
        <g filter={`url(#${id('cable-shadow')})`}>
          <path
            d="M 76 176 C 134 176, 122 80, 180 80"
            fill="none"
            stroke={`url(#${id('cable-green')})`}
            strokeWidth="21"
            strokeLinecap="round"
          />
          <path
            d="M 76 174.2 C 134 174.2, 122 78.2, 180 78.2"
            fill="none"
            stroke={`url(#${id('ridge-green')})`}
            strokeWidth="3.5"
            strokeLinecap="round"
          />
        </g>
      </g>

      <g>
        <circle cx="76" cy="80" r="15.5" fill="#0c1322" stroke="#38bdf8" strokeWidth="4.5" />
        <circle cx="76" cy="80" r="6.5" fill="#7dd3fc" filter={`url(#${id('core-glow')})`} />
        <circle cx="74" cy="78" r="2" fill="#f0f9ff" />

        <circle cx="180" cy="176" r="15.5" fill="#0c1322" stroke="#6366f1" strokeWidth="4.5" />
        <circle cx="180" cy="176" r="6.5" fill="#a5b4fc" filter={`url(#${id('core-glow')})`} />
        <circle cx="178" cy="174" r="2" fill="#eef2ff" />

        <circle cx="76" cy="176" r="15.5" fill="#0c1322" stroke="#10b981" strokeWidth="4.5" />
        <circle cx="76" cy="176" r="6.5" fill="#6ee7b7" filter={`url(#${id('core-glow')})`} />
        <circle cx="74" cy="174" r="2" fill="#ecfdf5" />

        <circle cx="180" cy="80" r="15.5" fill="#0c1322" stroke="#22d3ee" strokeWidth="4.5" />
        <circle cx="180" cy="80" r="6.5" fill="#67e8f9" filter={`url(#${id('core-glow')})`} />
        <circle cx="178" cy="78" r="2" fill="#ecfeff" />
      </g>
    </svg>
  )
}
