import { useId } from 'react';

const LOCKUP_SIZES = Object.freeze({
  sm: { mark: 26, className: 'brand-sm' },
  md: { mark: 34, className: 'brand-md' },
  lg: { mark: 42, className: 'brand-lg' }
});

/**
 * Geometric Twin-Voice Collegiate Crest for chatZy.
 * Two mirrored architectural speech chevrons frame a negative-space "Z" bridge
 * inside an obsidian slate badge, keeping high legibility down to 16px favicons
 * and supporting both dark and light background contexts.
 */
export function ChatZyLogoMark({
  size = 34,
  surface = 'dark',
  decorative = true,
  label = 'chatZy mark',
  className = ''
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const tealGradId = `czTeal-${uid}`;
  const iceGradId = `czIce-${uid}`;
  const isLightSurface = surface === 'light';

  const frameFill = isLightSurface ? '#ffffff' : '#0e1524';
  const frameStroke = isLightSurface ? '#cbd5e1' : '#3b5d85';
  const tealStart = isLightSurface ? '#0f766e' : '#6de3cf';
  const tealEnd = isLightSurface ? '#0284c7' : '#38bdf8';
  const companionStart = isLightSurface ? '#0f172a' : '#f1f5fa';
  const companionEnd = isLightSurface ? '#1e293b' : '#99f6e4';

  const classes = ['brand-crest-svg', isLightSurface ? 'is-light-surface' : 'is-dark-surface', className]
    .filter(Boolean)
    .join(' ');

  return (
    <svg
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden={decorative ? 'true' : undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
    >
      <defs>
        <linearGradient id={tealGradId} x1="14" y1="16" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={tealStart} />
          <stop offset="1" stopColor={tealEnd} />
        </linearGradient>
        <linearGradient id={iceGradId} x1="22" y1="22" x2="50" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={companionStart} />
          <stop offset="1" stopColor={companionEnd} />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="16" fill={frameFill} stroke={frameStroke} strokeWidth="2" />
      <path
        d="M16 18H40L16 42"
        stroke={`url(#${tealGradId})`}
        strokeWidth="5.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M48 22L24 46H48"
        stroke={`url(#${iceGradId})`}
        strokeWidth="5.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="48" cy="17" r="2.6" fill={tealStart} />
    </svg>
  );
}

/**
 * Harmonized chatZy crest + typographic wordmark lockup preserving
 * clean screen-reader reading ("chatZy") and dual dark/light contrast.
 */
export function ChatZyWordmark({
  size = 'md',
  surface = 'dark',
  className = ''
}) {
  const cfg = LOCKUP_SIZES[size] || LOCKUP_SIZES.md;
  const classes = ['brand', cfg.className, surface === 'light' ? 'is-light-surface' : '', className]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes}>
      <ChatZyLogoMark size={cfg.mark} surface={surface} decorative className="brand-logo-img" />
      <span className="brand-wordmark">
        chat<span className="brand-accent">Zy</span>
      </span>
    </div>
  );
}
