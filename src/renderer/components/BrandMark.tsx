import React, { useId } from 'react'

export interface BrandMarkProps {
  size?: number
  className?: string
}

/**
 * Patchbay custom dual-cable patchbay jack logo (derived from public/icon.svg).
 * Uses unique SVG gradient IDs per instance so TitleBar and Welcome Hero never collide.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 22, className }) => {
  const uid = useId().replace(/:/g, '')
  const bgId = `pb-bg-${uid}`
  const cableAId = `pb-ca-${uid}`
  const cableBId = `pb-cb-${uid}`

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
        <linearGradient id={bgId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#172033" />
          <stop offset="100%" stopColor="#0b101b" />
        </linearGradient>
        <linearGradient id={cableAId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#4f8cff" />
        </linearGradient>
        <linearGradient id={cableBId} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#22c55e" />
          <stop offset="100%" stopColor="#34d399" />
        </linearGradient>
      </defs>
      <rect
        x="12"
        y="12"
        width="232"
        height="232"
        rx="52"
        fill={`url(#${bgId})`}
        stroke="rgba(148, 163, 184, 0.28)"
        strokeWidth="7"
      />
      <path
        d="M 76 82 C 128 82, 128 174, 180 174"
        fill="none"
        stroke={`url(#${cableAId})`}
        strokeWidth="18"
        strokeLinecap="round"
      />
      <path
        d="M 76 174 C 128 174, 128 82, 180 82"
        fill="none"
        stroke={`url(#${cableBId})`}
        strokeWidth="18"
        strokeLinecap="round"
      />
      <circle cx="76" cy="82" r="22" fill="#0f172a" stroke="#38bdf8" strokeWidth="9" />
      <circle cx="180" cy="174" r="22" fill="#0f172a" stroke="#4f8cff" strokeWidth="9" />
      <circle cx="76" cy="174" r="22" fill="#0f172a" stroke="#22c55e" strokeWidth="9" />
      <circle cx="180" cy="82" r="22" fill="#0f172a" stroke="#34d399" strokeWidth="9" />
      <circle cx="76" cy="82" r="7" fill="#38bdf8" />
      <circle cx="180" cy="174" r="7" fill="#60a5fa" />
      <circle cx="76" cy="174" r="7" fill="#4ade80" />
      <circle cx="180" cy="82" r="7" fill="#34d399" />
    </svg>
  )
}
