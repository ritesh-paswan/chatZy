import { useId, useState } from 'react';
import { ChatZyLogoMark } from './ChatZyBrand.jsx';
import { Badge, TabGroup } from '../ui/index.js';

const PREVIEW_MODES = Object.freeze([
  Object.freeze({
    key: 'discover',
    label: 'Discover',
    badge: 'Campus Directory',
    heading: 'Find classmates across participating domains',
    detailTitle: 'Opt-in student cards',
    detailMeta: 'Computer Science · Class of 2027 · @campus.edu',
    chips: Object.freeze(['#ai', '#design', '#research']),
    statusText: 'Only visible when opted in'
  }),
  Object.freeze({
    key: 'chat',
    label: 'Live Chat',
    badge: '1:1 Session',
    heading: 'Focused campus dialogue without permanent history',
    detailTitle: 'Text, audio & video',
    detailMeta: 'Ephemeral messages clear automatically when closed',
    chips: Object.freeze(['text chat', 'voice', 'video']),
    statusText: 'Session safety & block controls'
  }),
  Object.freeze({
    key: 'privacy',
    label: 'Privacy',
    badge: 'Hidden by Default',
    heading: 'You decide who sees your profile',
    detailTitle: 'Directory visibility',
    detailMeta: 'Hidden · My college only · Participating colleges',
    chips: Object.freeze(['no public emails', 'domain checks']),
    statusText: 'Graduation year stays optional'
  })
]);

/**
 * Interactive vector and DOM-based brand preview replacing the legacy purple raster promo art.
 * Keeps `.hero-art` selector continuity and avoids decorative animation overhead.
 */
export default function HeroBrandPreview() {
  const [activeKey, setActiveKey] = useState('discover');
  const [hasInteracted, setHasInteracted] = useState(false);
  const panelId = useId();
  const activeMode = PREVIEW_MODES.find(mode => mode.key === activeKey) || PREVIEW_MODES[0];

  return (
    <section
      className="hero-art hero-brand-stage"
      aria-label="chatZy campus identity and feature preview"
    >
      <div className="hero-brand-bar">
        <div className="hero-brand-identity">
          <ChatZyLogoMark size={28} surface="dark" decorative />
          <div className="hero-brand-title-wrap">
            <span className="hero-brand-name">
              chat<span className="brand-accent">Zy</span>
            </span>
            <span className="hero-brand-sub">Verified Campus Commons</span>
          </div>
        </div>
        <Badge tone="accent" className="hero-brand-pill">{activeMode.badge}</Badge>
      </div>

      <TabGroup
        ariaLabel="Preview chatZy surfaces"
        className="hero-brand-tabs"
        buttonClassName="hero-brand-tab"
        value={activeMode.key}
        onChange={nextKey => {
          setActiveKey(nextKey);
          setHasInteracted(true);
        }}
        items={PREVIEW_MODES.map(mode => ({
          key: mode.key,
          label: mode.label,
          ariaControls: panelId
        }))}
      />

      {hasInteracted && (
        <p className="matchmaking-sr-only" role="status">
          {`${activeMode.label} preview: ${activeMode.heading}`}
        </p>
      )}

      <div
        id={panelId}
        className="hero-brand-canvas"
        role="region"
        aria-label={`${activeMode.label} preview`}
        data-preview-mode={activeMode.key}
      >
        <p className="hero-brand-kicker">{activeMode.heading}</p>
        <div className="hero-preview-card">
          <div className="hero-preview-card-head">
            <span className="hero-preview-avatar" aria-hidden="true">CS</span>
            <div className="hero-preview-meta">
              <strong>{activeMode.detailTitle}</strong>
              <small>{activeMode.detailMeta}</small>
            </div>
          </div>
          <div className="hero-preview-chips">
            {activeMode.chips.map(chip => (
              <span key={chip} className="hero-preview-chip">{chip}</span>
            ))}
          </div>
        </div>
        <div className="hero-brand-footer">
          <span className="hero-brand-status-dot" aria-hidden="true" />
          <span>{activeMode.statusText}</span>
        </div>
      </div>
    </section>
  );
}
