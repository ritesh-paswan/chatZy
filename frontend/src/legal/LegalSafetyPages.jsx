import { useEffect, useRef } from 'react';
import { Alert, Badge, Button, Card, TabGroup } from '../components/ui/index.js';

export const LEGAL_HASH_PREFIX = '#legal/';

export const LEGAL_SECTIONS = Object.freeze([
  Object.freeze({ key: 'privacy-policy', label: 'Privacy Policy', shortLabel: 'Privacy Policy', eyebrow: 'PRIVACY & DATA' }),
  Object.freeze({ key: 'terms', label: 'Terms of Service', shortLabel: 'Terms of Service', eyebrow: 'SERVICE TERMS' }),
  Object.freeze({ key: 'guidelines', label: 'Community Guidelines', shortLabel: 'Safety Rules', eyebrow: 'CAMPUS CONDUCT' }),
  Object.freeze({ key: 'eligibility', label: '18+ & Safety Notice', shortLabel: '18+ & Safety', eyebrow: 'ADULT ELIGIBILITY' }),
  Object.freeze({ key: 'grievance', label: 'Grievance & Reporting', shortLabel: 'Grievance Info', eyebrow: 'GRIEVANCE REDRESSAL' })
]);

const VALID_KEYS = new Set(LEGAL_SECTIONS.map(item => item.key));

export function normalizeLegalSection(key) {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim().toLowerCase();
  return VALID_KEYS.has(trimmed) ? trimmed : null;
}

export function legalHashFor(section) {
  const clean = normalizeLegalSection(section);
  return clean ? `${LEGAL_HASH_PREFIX}${clean}` : '';
}

export function readLegalHash(hashValue = undefined) {
  try {
    const raw = hashValue !== undefined
      ? hashValue
      : (typeof window !== 'undefined' ? window.location?.hash : '');
    if (typeof raw !== 'string' || !raw.startsWith(LEGAL_HASH_PREFIX)) return null;
    return normalizeLegalSection(raw.slice(LEGAL_HASH_PREFIX.length));
  } catch {
    return null;
  }
}

export function clearLegalHash() {
  try {
    if (typeof window === 'undefined' || !window.location) return;
    if (!String(window.location.hash || '').startsWith(LEGAL_HASH_PREFIX)) return;
    if (typeof window.history?.replaceState === 'function') {
      const nextUrl = `${window.location.pathname || '/'}${window.location.search || ''}`;
      window.history.replaceState(null, '', nextUrl);
    } else {
      window.location.hash = '';
    }
  } catch {
    /* noop */
  }
}

const RETENTION_SCHEDULE = Object.freeze([
  Object.freeze({
    category: 'Ephemeral 1:1 text messages',
    policy: 'Cleared immediately when the active match ends or when your session closes. Never stored in the database.'
  }),
  Object.freeze({
    category: 'Audio and video media (WebRTC)',
    policy: 'Peer-to-peer session streams only; chatZy does not record or store call audio or video.'
  }),
  Object.freeze({
    category: 'Verification OTP and send-rate records',
    policy: 'Removed upon successful code verification or failed initial registration delivery; automated background expiry cleanup once code validity (10 minutes) and resend/window quotas (15 minutes) expire operates only when full matchmaking/safety worker mode is enabled (inactive when live matching is paused).'
  }),
  Object.freeze({
    category: 'Authenticated session records',
    policy: 'Revoked sessions stop working immediately; automated background purge of expired session rows after their 7-day session lifetime elapses operates only when full worker mode is enabled (inactive in paused Phase 0 mode).'
  }),
  Object.freeze({
    category: 'Ended random-match metadata',
    policy: '30 days after match end (via scheduled worker cleanup when full matchmaking/safety mode is active) unless retained because a safety report references that match.'
  }),
  Object.freeze({
    category: 'Safety reports (terminal vs. open)',
    policy: 'Resolved or dismissed reports purge after 90 days from creation under local operational policy when automated worker cleanup is active. Open or under-review reports remain held until moderator review completes.'
  }),
  Object.freeze({
    category: 'Directed account blocks',
    policy: 'Maintained persistently in the database so mutual discovery and matching exclusions hold across future sessions.'
  })
]);

const SECTION_CONTENT = Object.freeze({
  'privacy-policy': {
    title: 'Privacy Policy',
    lead: 'How chatZy handles minimal account verification data, ephemeral random conversations, safety reports, and Indian data-protection responsibilities.',
    blocks: [
      {
        heading: '1. Platform Operator & Indian Regulatory Context',
        paragraphs: [
          'This service is intended for participating college communities under Indian law, including the Digital Personal Data Protection Act, 2023 and the Information Technology Act, 2000 (read with applicable Intermediary Guidelines rules), once operated in a live environment. Reference to these laws reflects intended compliance alignment and is not a government endorsement or certification.',
          'Operator details pending public launch: [OPERATOR / LEGAL ENTITY NAME — PLACEHOLDER PENDING VERIFICATION], [REGISTERED OFFICE ADDRESS IN INDIA — PLACEHOLDER PENDING VERIFICATION].'
        ]
      },
      {
        heading: '2. Ephemeral Conversations & Zero Chat History',
        paragraphs: [
          'Verified behavior: random 1:1 text chat operates strictly in volatile server/browser memory during an active pairing and is cleared when either person leaves, skips, blocks, disconnects, or signs out. Peer-to-peer WebRTC audio and video streams are transmitted directly when live media is enabled and are never recorded or persisted by chatZy.',
          'chatZy provides no direct-message inbox, archived chat viewer, previous-partner directory, or conversation restoration after a match ends.'
        ]
      },
      {
        heading: '3. Information Collected for Account, Security, Discovery, and Safety',
        bullets: [
          'Account and institutional access: college email address, normalized college domain, chosen display name, account status, and your 18+ self-attestation flag.',
          'Authentication and abuse controls: cryptographic HMAC verification code digests, expiration timestamps, attempt counters, resend cooldown timestamps, opaque session identifiers (delivered via HttpOnly cookies), and proxy rate-limit network IP processing.',
          'Optional campus profile (discovery directory): department, optional graduation year (hidden unless you opt in), short bio, up to six interest tags, and your chosen directory visibility (hidden by default, my college only, or all participating colleges). Email addresses are omitted from public directory responses.',
          'Safety and moderation records: random-match operational timestamps/status metadata, directed block pairs, and structured safety report categories (without chat transcripts or free-text complaint blobs).'
        ]
      },
      {
        heading: '4. Separate Retention for Chats vs. Safety Records',
        retentionTable: true
      },
      {
        heading: '5. Security Boundaries & Realistic Privacy Limits',
        paragraphs: [
          'chatZy does not promise absolute anonymity or absolute security. Your institutional email remains associated with your account record for sign-in, rate limiting, and moderation enforcement. During direct WebRTC audio/video calling, network IP candidates can be exchanged with your matched peer unless a dedicated relay server is active. As on any web platform, another participant could still capture text or media locally outside software controls.'
        ]
      }
    ]
  },
  terms: {
    title: 'Terms of Service',
    lead: 'Rules governing access, eligibility, honest system status, and moderation on chatZy.',
    blocks: [
      {
        heading: '1. Scope & Verified vs. Planned Service Capabilities',
        paragraphs: [
          'Verified current capabilities: college-domain OTP sign-in, opt-in campus profiles and read-only campus discovery, plus (only when live matching is enabled on the server) random 1:1 ephemeral text chat, WebRTC audio/video calling, blocking, match-scoped reporting, and restricted moderation review.',
          'Planned or deployment-dependent capabilities: live external email domain verification, always-on single-instance cloud hosting, managed TURN media relays for symmetric university firewalls, and live production database governance remain separate operational deployment gates. Live random matching may be paused (disabled mode) during pre-launch staging or maintenance.'
        ]
      },
      {
        heading: '2. Account Eligibility & Domain Control',
        paragraphs: [
          'Access is restricted to individuals aged 18 or older using an allowlisted institutional domain mailbox. Controlling a college email address and checking an age confirmation box prove mailbox access and self-attestation only; they do NOT establish legal identity, government ID verification, verified chronological age, or current enrollment.',
          'Each account belongs strictly to one person. Automated sign-up abuse, scripted scraping of the campus directory, or bypassing domain/rate limits violates these terms.'
        ]
      },
      {
        heading: '3. Acceptable Use & Ephemeral Interaction Rules',
        bullets: [
          'Do not harass, threaten, discriminate against, impersonate, spam, solicit non-consensual sexual content, or expose private personal details of another student.',
          'Do not use chatZy if you are under 18 years of age, and immediately end conversations and submit a suspected underage report if you reasonably believe a participant is a minor.',
          'Do not record, screenshot for harassment, redistribute private conversations/video streams, or inject unauthorized signaling or malformed socket traffic.'
        ]
      },
      {
        heading: '4. Moderation, Account Suspension & Governing Law',
        paragraphs: [
          'Authorized moderators may transition open safety reports through human review and disable accounts or revoke active sessions when serious violations are confirmed. Blocking another user acts immediately inside the service to end an active pairing and exclude future mutual discovery or pairing.',
          'Intended operator and jurisdiction placeholder: [OPERATOR / LEGAL ENTITY NAME — PLACEHOLDER PENDING VERIFICATION]; intended governance under the laws of India, subject to designated jurisdiction [APPLICABLE INDIAN JURISDICTION CITY / COURTS — PLACEHOLDER PENDING DEPLOYMENT].'
        ]
      }
    ]
  },
  guidelines: {
    title: 'Community Guidelines & Safety Rules',
    lead: 'Practical behavioral expectations and how blocking, reporting, and moderation protect campus conversations.',
    blocks: [
      {
        heading: '1. Campus Commons Standards',
        bullets: [
          'Keep random conversations respectful across all participating colleges.',
          'Zero tolerance for harassment, hate speech or discrimination, threats of violence or self-harm, non-consensual sexual content, doxxing, or spam.',
          'Respect boundaries immediately: if a conversation is uncomfortable, leave, skip, or block without confrontation.'
        ]
      },
      {
        heading: '2. Blocking Another Student',
        paragraphs: [
          'Blocking is private and bidirectional: an active match ends immediately with a generic departure status, neither student can discover the other in the campus directory, and neither student can be matched with the other again. Block records are kept server-side rather than being shown back in a history feed.'
        ]
      },
      {
        heading: '3. Safety Reporting & Human Review Workflow',
        bullets: [
          'You can file a safety report during an active match or within 24 hours after an observed match ends (unless that recent reference clears on page reload or sign-out).',
          'Supported report categories are fixed: spam, harassment, hate or discrimination, sexual content, threat or safety, suspected underage, and other. Reports carry structured metadata only—never chat logs.',
          'Reporting another user does not display a receipt to the reported student or start a persistent messaging thread. Authorized moderators review open reports in a restricted queue and record an outcome (dismissed, resolved with no action, or account suspension).'
        ]
      },
      {
        heading: '4. Audio & Video Safety Etiquette',
        paragraphs: [
          'Camera and microphone permissions are requested only when you place or accept a call. You can decline calls cleanly, mute audio, or turn off video at any time without ending your text chat unless you choose to leave.'
        ]
      }
    ]
  },
  eligibility: {
    title: '18+ Eligibility & Safety Notice',
    lead: 'Adult participation limits, verification boundaries, and peer-to-peer call safety disclosures.',
    blocks: [
      {
        heading: '1. Strict 18+ Participation Requirement',
        paragraphs: [
          'You may register or sign in to chatZy only if you are at least 18 years old. Under-18 use is not permitted anywhere on the platform.'
        ]
      },
      {
        heading: '2. Honest Scope of College Email Verification & Self-Attestation',
        paragraphs: [
          'Important disclosure: signing in with a college email OTP proves access to an allowlisted domain email inbox at registration/login time, and checking the 18+ box records your personal attestation. Neither mechanism verifies government-issued identity, legal age, or active institutional enrollment status. Always exercise ordinary personal caution before sharing personal details or joining live audio/video calls.'
        ]
      },
      {
        heading: '3. Suspected Underage Reports',
        paragraphs: [
          'When a participant selects the suspected underage report category, chatZy flags the case specifically for priority restricted human review rather than imposing an automatic sanction or notifying the counterparty directly. Combine reporting with Block whenever you wish to prevent future contact immediately.'
        ]
      },
      {
        heading: '4. Audio/Video & Privacy Safety Reminder',
        paragraphs: [
          'Do not treat ephemeral chat or peer-to-peer calls as proof against external recording or network inspection. Without an active TURN media relay, WebRTC ICE negotiation can expose direct network IP addresses between active callers.'
        ]
      }
    ]
  },
  grievance: {
    title: 'Grievance & Reporting Information',
    lead: 'How to submit in-product safety reports and formal legal or regulatory grievances under Indian Intermediary Guidelines.',
    blocks: [
      {
        heading: '1. Immediate In-Product Safety Controls',
        paragraphs: [
          'For safety incidents arising from a random conversation, first use the in-match or 24-hour post-match Block and Report controls inside chatZy. Open and under-review safety reports are held from automatic deletion and escalated internally past 7 days without review and again before the 90-day local retention review threshold.'
        ]
      },
      {
        heading: '2. Designated Grievance Officer (Placeholder Pending Live Deployment)',
        bullets: [
          'Grievance Officer: [GRIEVANCE OFFICER NAME — PLACEHOLDER PENDING APPOINTMENT]',
          'Operator Entity: [OPERATOR / LEGAL ENTITY NAME — PLACEHOLDER PENDING VERIFICATION]',
          'Contact Email: [GRIEVANCE CONTACT EMAIL — PLACEHOLDER PENDING VERIFIED DOMAIN SETUP]',
          'Registered Correspondence Address: [REGISTERED OFFICE ADDRESS IN INDIA — PLACEHOLDER PENDING VERIFICATION]',
          'Acknowledgement & Resolution Policy: [ACKNOWLEDGEMENT & DISPOSAL TIMELINE POLICY — PLACEHOLDER PENDING FINAL LEGAL APPROVAL; DESIGNED FOR ALIGNMENT WITH APPLICABLE INDIAN IT (INTERMEDIARY GUIDELINES AND DIGITAL MEDIA ETHICS CODE) RULES, 2021]'
        ]
      },
      {
        heading: '3. What Not to Send Unsolicited',
        paragraphs: [
          'Please avoid attaching unsolicited copies of government ID documents, passwords, verification codes, or third-party private recordings unless specifically requested via verified formal compliance channels. Because ephemeral chat transcripts are not stored by chatZy, include the approximate UTC date/time window and match/category context when contacting support.'
        ]
      }
    ]
  }
});

/**
 * Pure SSR/render helper exposing legal and safety documentation views deterministically for tests.
 */
export function renderLegalSafetyView({
  section = 'privacy-policy',
  matchingEnabled = false,
  isSignedIn = false,
  onSelectSection = () => {},
  onBack = null,
  headingRef = null
} = {}) {
  const activeKey = normalizeLegalSection(section) || 'privacy-policy';
  const meta = LEGAL_SECTIONS.find(item => item.key === activeKey) || LEGAL_SECTIONS[0];
  const content = SECTION_CONTENT[activeKey] || SECTION_CONTENT['privacy-policy'];

  return (
    <section
      className="legal-safety-section"
      data-legal-section={activeKey}
      aria-labelledby="legal-doc-heading"
    >
      <Card as="div" className="legal-card" padding="none">
        <div className="legal-header">
          <div className="legal-title-block">
            <div className="legal-badge-row">
              <Badge tone="neutral">{meta.eyebrow}</Badge>
              <Badge tone={matchingEnabled ? 'success' : 'neutral'}>
                {matchingEnabled ? 'Live matching enabled' : 'Live matching paused'}
              </Badge>
            </div>
            <h1 id="legal-doc-heading" ref={headingRef} tabIndex={-1} className="legal-title">
              {content.title}
            </h1>
            <p className="legal-lead">{content.lead}</p>
          </div>
          {onBack && (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              className="legal-back-btn"
              onClick={onBack}
            >
              {isSignedIn ? '← Back to workspace' : '← Back to home'}
            </Button>
          )}
        </div>

        <TabGroup
          mode="tablist"
          ariaLabel="Legal and safety documents"
          className="legal-tabs"
          buttonClassName="ui-tab legal-tab-btn"
          value={activeKey}
          onChange={nextKey => {
            const normalized = normalizeLegalSection(nextKey);
            if (normalized) onSelectSection(normalized);
          }}
          items={LEGAL_SECTIONS.map(item => ({
            key: item.key,
            id: `legal-tab-${item.key}`,
            ariaControls: `legal-panel-${item.key}`,
            label: item.shortLabel
          }))}
        />

        <Alert tone="info" className="legal-status-notice">
          <strong>Truthfulness &amp; pre-launch notice:</strong>{' '}
          {matchingEnabled
            ? 'Live matching mode is enabled on this server: automated background retention sweeps run on a bounded schedule for expired OTPs, expired sessions, 30-day matches, and 90-day resolved/dismissed reports. '
            : 'Live matching is currently paused (Phase 0 disabled mode): random chat and calling, match-scoped safety reporting, moderation routes (/api/admin/safety), and automated background database retention sweeps are inactive on this server until full worker mode is enabled. '}
          Placeholder operator fields remain marked explicitly until formal organizational, domain, and deployment details are verified live. College email OTP verification confirms mailbox control only and does not prove legal identity or enrollment.
        </Alert>

        <article
          id={`legal-panel-${activeKey}`}
          role="tabpanel"
          aria-labelledby={`legal-tab-${activeKey}`}
          className="legal-article"
        >
          {content.blocks.map(block => (
            <section key={block.heading} className="legal-block">
              <h2>{block.heading}</h2>
              {Array.isArray(block.paragraphs) && block.paragraphs.map(text => (
                <p key={text}>{text}</p>
              ))}
              {Array.isArray(block.bullets) && (
                <ul className="legal-list">
                  {block.bullets.map(item => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
              {block.retentionTable && (
                <div className="legal-retention-list" role="region" aria-label="Separate retention schedule">
                  {RETENTION_SCHEDULE.map(row => (
                    <div key={row.category} className="legal-retention-item">
                      <strong>{row.category}</strong>
                      <span>{row.policy}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
        </article>
      </Card>
    </section>
  );
}

export default function LegalSafetyPages(props) {
  const headingRef = useRef(null);
  const tabInteractionRef = useRef(false);
  const section = normalizeLegalSection(props?.section) || 'privacy-policy';
  const onSelectSection = props?.onSelectSection;

  useEffect(() => {
    if (typeof window === 'undefined' || props?.autoFocus === false) return;
    if (tabInteractionRef.current) {
      tabInteractionRef.current = false;
      return;
    }
    headingRef.current?.focus?.();
  }, [props?.autoFocus, section]);

  return renderLegalSafetyView({
    ...props,
    section,
    headingRef,
    onSelectSection: nextKey => {
      const normalized = normalizeLegalSection(nextKey);
      if (normalized && normalized !== section) {
        tabInteractionRef.current = true;
      }
      onSelectSection?.(nextKey);
    }
  });
}
