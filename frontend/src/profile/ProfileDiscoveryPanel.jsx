import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  MAX_BIO_LENGTH,
  MAX_DEPARTMENT_LENGTH,
  MAX_GRADUATION_YEAR,
  MAX_INTERESTS,
  MAX_SEARCH_QUERY_LENGTH,
  MIN_GRADUATION_YEAR,
  SUGGESTED_INTERESTS,
  createDraftFromProfile,
  discoverProfiles,
  fetchOwnProfile,
  fetchPublicProfile,
  normalizeInterestTag,
  saveOwnProfile,
  validateProfileDraft
} from './profile-api.js';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  LoadingState,
  Modal,
  SelectField,
  TabGroup,
  TextArea,
  TextInput,
  getButtonClasses
} from '../components/ui/index.js';

const EMPTY_SECTION_FEEDBACK = Object.freeze({
  profile: Object.freeze({ notice: '', error: '' }),
  privacy: Object.freeze({ notice: '', error: '' }),
  discover: Object.freeze({ notice: '', error: '' })
});

function createInitialSectionFeedback() {
  return {
    profile: { ...EMPTY_SECTION_FEEDBACK.profile },
    privacy: { ...EMPTY_SECTION_FEEDBACK.privacy },
    discover: { ...EMPTY_SECTION_FEEDBACK.discover }
  };
}

function areProfileDraftsEqual(a, b) {
  if (!a || !b) return false;
  if (String(a.displayName ?? '') !== String(b.displayName ?? '')) return false;
  if (String(a.department ?? '') !== String(b.department ?? '')) return false;
  if (String(a.graduationYear ?? '') !== String(b.graduationYear ?? '')) return false;
  if (String(a.bio ?? '') !== String(b.bio ?? '')) return false;
  if (String(a.visibility ?? 'hidden') !== String(b.visibility ?? 'hidden')) return false;
  if (Boolean(a.showGraduationYear) !== Boolean(b.showGraduationYear)) return false;
  const listA = Array.isArray(a.interests) ? a.interests : [];
  const listB = Array.isArray(b.interests) ? b.interests : [];
  return listA.length === listB.length && listA.every((item, idx) => item === listB[idx]);
}

const GRADUATION_YEARS = Array.from(
  { length: MAX_GRADUATION_YEAR - MIN_GRADUATION_YEAR + 1 },
  (_, idx) => String(MIN_GRADUATION_YEAR + idx)
);

const VISIBILITY_OPTIONS = Object.freeze([
  Object.freeze({
    value: 'hidden',
    title: 'Hidden (default)',
    description: 'Stay unlisted in the campus directory. You will only appear in anonymous live chat if matching is enabled.'
  }),
  Object.freeze({
    value: 'same_college',
    title: 'My college only',
    description: 'Visible in Discover only to verified members sharing your verified college domain.'
  }),
  Object.freeze({
    value: 'all_colleges',
    title: 'Participating colleges',
    description: 'Visible across all verified participating college domains enabled on this server.'
  })
]);

const MISSING_FIELD_LABELS = Object.freeze({
  displayName: 'display name',
  department: 'major or department',
  graduationYear: 'class year',
  bio: 'short bio',
  interests: 'at least one interest'
});

function sanitizeSuggestedInterests(rawList) {
  const source = Array.isArray(rawList) && rawList.length ? rawList : SUGGESTED_INTERESTS;
  const filtered = source.filter(tag => typeof tag === 'string' && tag.trim().toLowerCase() !== 'gaming');
  return filtered.length ? filtered : SUGGESTED_INTERESTS;
}

/**
 * Pure presentation helper for Discover, My Profile, and Settings / Privacy views so SSR and
 * component tests can verify privacy boundaries, completion progress, and filter controls cleanly.
 */
export function renderProfileDiscoveryView({
  user,
  activeSection = 'profile',
  onSectionChange = null,
  hideSectionTabs = false,
  matchingEnabled = null,
  profileState = { status: 'idle', data: null, error: '', schemaReady: true },
  draft = createDraftFromProfile(null, user),
  interestInput = '',
  isDirty = false,
  saveState = { saving: false, notice: '', error: '' },
  discoveryState = {
    status: 'idle',
    profiles: [],
    hasMore: false,
    nextOffset: null,
    participatingColleges: [],
    suggestedInterests: SUGGESTED_INTERESTS,
    error: ''
  },
  detailState = { open: false, loading: false, profile: null, error: '' },
  filters = { scope: 'all', college: '', interest: '', q: '' },
  ids = {},
  refs = {},
  handlers = {}
}) {
  if (!user || !activeSection) return null;

  const headingId = ids.headingId ?? 'profile-discovery-heading';
  const tabIdPrefix = ids.tabIdPrefix ?? headingId;
  const panelId = `${tabIdPrefix}-panel`;
  const getTabId = sectionKey => `${tabIdPrefix}-tab-${sectionKey}`;
  const getTabPanelProps = sectionKey => (hideSectionTabs
    ? { role: 'region', 'aria-labelledby': headingId }
    : { role: 'tabpanel', id: panelId, 'aria-labelledby': getTabId(sectionKey) });
  const nameId = ids.nameId ?? 'profile-display-name';
  const deptId = ids.deptId ?? 'profile-department';
  const yearId = ids.yearId ?? 'profile-graduation-year';
  const bioId = ids.bioId ?? 'profile-bio';
  const interestInputId = ids.interestInputId ?? 'profile-interest-input';
  const collegeFilterId = ids.collegeFilterId ?? 'discovery-college-filter';
  const searchInputId = ids.searchInputId ?? 'discovery-search-input';
  const interestFilterId = ids.interestFilterId ?? 'discovery-interest-filter';

  const profile = profileState.data;
  const completion = profile?.completion ?? {
    completedCount: draft.displayName ? 1 : 0,
    totalCount: 5,
    percent: draft.displayName ? 20 : 0,
    isComplete: false,
    missingFields: ['department', 'graduationYear', 'bio', 'interests']
  };
  const missingCopy = (completion.missingFields || [])
    .map(key => MISSING_FIELD_LABELS[key] || key)
    .join(', ');

  const participatingColleges = discoveryState.participatingColleges?.length
    ? discoveryState.participatingColleges
    : user.collegeDomain
      ? [user.collegeDomain]
      : [];

  const suggestedTags = sanitizeSuggestedInterests(discoveryState.suggestedInterests);
  const currentVisibilityMeta = VISIBILITY_OPTIONS.find(opt => opt.value === draft.visibility) ?? VISIBILITY_OPTIONS[0];

  const sectionEyebrow = activeSection === 'discover'
    ? 'Campus Directory'
    : activeSection === 'privacy'
      ? 'Account & Visibility'
      : 'Campus Identity';
  const sectionHeading = activeSection === 'discover'
    ? 'Discover Classmates'
    : activeSection === 'privacy'
      ? 'Settings & Privacy'
      : 'Your Campus Profile';

  return (
    <Card
      as="section"
      className="profile-workspace"
      padding="none"
      aria-labelledby={headingId}
      data-profile-section={activeSection}
    >
      <div className="profile-workspace-header">
        <div>
          <p className="matchmaking-eyebrow">{sectionEyebrow}</p>
          <h2 id={headingId} className="matchmaking-title">
            {sectionHeading}
          </h2>
        </div>

        {!hideSectionTabs && (
          <div className="profile-tabs">
            <TabGroup
              mode="tablist"
              ariaLabel="Profile and discovery views"
              value={activeSection}
              onChange={next => onSectionChange?.(next)}
              items={[
                { key: 'discover', id: getTabId('discover'), label: 'Discover', ariaControls: activeSection === 'discover' ? panelId : undefined },
                { key: 'profile', id: getTabId('profile'), label: 'My Profile', ariaControls: activeSection === 'profile' ? panelId : undefined },
                { key: 'privacy', id: getTabId('privacy'), label: 'Settings & Privacy', ariaControls: activeSection === 'privacy' ? panelId : undefined }
              ]}
            />
            {typeof onSectionChange === 'function' && (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                className="matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact"
                onClick={() => onSectionChange(null)}
                aria-label="Close profile and discovery workspace"
              >
                Close
              </Button>
            )}
          </div>
        )}
      </div>

      {activeSection === 'profile' && (
        <div className="profile-panel-body" {...getTabPanelProps('profile')}>
          <div className="profile-completion-card">
            <div className="profile-completion-row">
              <strong>Profile completion: {completion.percent}%</strong>
              <span>
                {Number.isFinite(completion.completedCount) && Number.isFinite(completion.totalCount)
                  ? `${completion.completedCount}/${completion.totalCount} completed`
                  : `${completion.percent}% complete`}
              </span>
            </div>
            <div
              className="profile-completion-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={completion.percent}
              aria-label="Profile completion percentage"
            >
              <div className="profile-completion-fill" style={{ width: `${completion.percent}%` }} />
            </div>
            <p className="profile-completion-hint">
              {completion.isComplete
                ? 'Your campus profile is complete.'
                : `Add your ${missingCopy || 'profile details'} to help classmates recognize your interests.`}
            </p>
          </div>

          <div className="profile-privacy-banner">
            <span>
              <strong>Directory visibility:</strong> {currentVisibilityMeta.title}.{' '}
              Your verified email ({profile?.email || user.email || 'college email'}) is always kept private.
            </span>
            {typeof onSectionChange === 'function' && (
              <button
                type="button"
                className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
                onClick={() => onSectionChange('privacy')}
              >
                Change privacy settings
              </button>
            )}
          </div>

          {profileState.schemaReady === false && (
            <Alert variant="banner" tone="warning">
              Extended campus profile storage is not enabled yet on this server. Profile saves and directory listings will become available once server setup finishes.
            </Alert>
          )}

          {profileState.status === 'loading' && (
            <LoadingState message="Loading your campus profile…" />
          )}
          {profileState.error && (
            <Alert as="p" variant="notice" tone="error">{profileState.error}</Alert>
          )}

          <form
            className="profile-form"
            onSubmit={event => {
              event?.preventDefault?.();
              handlers.onSave?.();
            }}
          >
            <div className="profile-field-grid">
              <div className="profile-field">
                <label htmlFor={nameId}>Display name</label>
                <TextInput
                  id={nameId}
                  type="text"
                  minLength={2}
                  maxLength={60}
                  value={draft.displayName}
                  onChange={e => handlers.onChangeField?.('displayName', e.target.value)}
                  placeholder="How classmates see your name"
                  required
                />
              </div>

              <div className="profile-field">
                <label htmlFor={deptId}>Department / major (optional)</label>
                <TextInput
                  id={deptId}
                  type="text"
                  maxLength={MAX_DEPARTMENT_LENGTH}
                  value={draft.department}
                  onChange={e => handlers.onChangeField?.('department', e.target.value)}
                  placeholder="e.g. Computer Science, Architecture"
                />
              </div>

              <div className="profile-field">
                <label htmlFor={yearId}>Graduation year (optional)</label>
                <SelectField
                  id={yearId}
                  value={draft.graduationYear}
                  onChange={e => handlers.onChangeField?.('graduationYear', e.target.value)}
                >
                  <option value="">Prefer not to set</option>
                  {GRADUATION_YEARS.map(yr => (
                    <option key={yr} value={yr}>Class of {yr}</option>
                  ))}
                </SelectField>
              </div>
            </div>

            <div className="profile-field">
              <label htmlFor={bioId}>Short campus intro (optional)</label>
              <TextArea
                id={bioId}
                rows={3}
                maxLength={MAX_BIO_LENGTH}
                value={draft.bio}
                onChange={e => handlers.onChangeField?.('bio', e.target.value)}
                placeholder="Clubs, research labs, projects, or campus groups you're part of…"
              />
              <span className="profile-field-meta">{String(draft.bio || '').length}/{MAX_BIO_LENGTH}</span>
            </div>

            <div className="profile-field">
              <label htmlFor={interestInputId}>Interests (up to {MAX_INTERESTS})</label>
              {draft.interests.length > 0 && (
                <ul className="profile-interest-list" aria-label="Selected interests">
                  {draft.interests.map(tag => (
                    <li key={tag} className="profile-interest-chip profile-interest-chip--editable">
                      <span>#{tag}</span>
                      <button
                        type="button"
                        onClick={() => handlers.onRemoveInterest?.(tag)}
                        aria-label={`Remove interest ${tag}`}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="profile-interest-add-row">
                <TextInput
                  id={interestInputId}
                  type="text"
                  maxLength={24}
                  value={interestInput}
                  onChange={e => handlers.onInterestInputChange?.(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handlers.onAddInterest?.(interestInput);
                    }
                  }}
                  placeholder="Add a campus interest (e.g. robotics)"
                  disabled={draft.interests.length >= MAX_INTERESTS}
                />
                <button
                  type="button"
                  className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                  onClick={() => handlers.onAddInterest?.(interestInput)}
                  disabled={draft.interests.length >= MAX_INTERESTS || !String(interestInput || '').trim()}
                >
                  Add tag
                </button>
              </div>
              <div className="profile-suggested-row" aria-label="Suggested interest tags">
                {suggestedTags.map(tag => {
                  const selected = draft.interests.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      className={`profile-suggested-btn ${selected ? 'is-selected' : ''}`}
                      disabled={!selected && draft.interests.length >= MAX_INTERESTS}
                      onClick={() => (selected ? handlers.onRemoveInterest?.(tag) : handlers.onAddInterest?.(tag))}
                    >
                      {selected ? `✓ ${tag}` : `+ ${tag}`}
                    </button>
                  );
                })}
              </div>
            </div>

            {isDirty && (
              <Alert variant="banner" tone="warning" className="profile-dirty-banner" role="status">
                You have unsaved changes. Save before switching away or discard them to restore your saved profile.
              </Alert>
            )}

            {saveState.error && (
              <Alert as="p" variant="notice" tone="error" role="alert">{saveState.error}</Alert>
            )}
            {saveState.notice && (
              <Alert as="p" variant="notice" tone="success" role="status">{saveState.notice}</Alert>
            )}

            <div className="matchmaking-actions">
              <button
                type="submit"
                className={getButtonClasses({ variant: 'primary', size: 'md', className: 'matchmaking-btn matchmaking-btn-primary' })}
                disabled={saveState.saving}
              >
                {saveState.saving ? 'Saving profile…' : 'Save profile'}
              </button>
              {isDirty && (
                <button
                  type="button"
                  className={getButtonClasses({ variant: 'ghost', size: 'md', className: 'matchmaking-btn matchmaking-btn-ghost' })}
                  onClick={() => handlers.onDiscardDraft?.()}
                  disabled={saveState.saving}
                >
                  Discard changes
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {activeSection === 'privacy' && (
        <div className="profile-panel-body" {...getTabPanelProps('privacy')}>
          <div className="profile-privacy-banner">
            <strong>Email &amp; identity privacy:</strong> Your verified email ({profile?.email || user.email || 'college email'}) stays strictly confidential and is never displayed on public profile cards or chats.
          </div>

          {matchingEnabled === false && (
            <Alert variant="banner" tone="info" role="status">
              <strong>Live chat status:</strong> 1:1 random matching and real-time chat are currently paused on this server. Directory privacy controls remain active whenever extended profile storage is available.
            </Alert>
          )}

          {profileState.schemaReady === false && (
            <Alert variant="banner" tone="warning" role="status">
              Extended campus profile storage is not enabled yet on this server. Privacy preferences cannot be saved until server profile setup finishes.
            </Alert>
          )}

          {profileState.status === 'loading' && (
            <LoadingState message="Loading your privacy settings…" />
          )}
          {profileState.error && (
            <Alert as="p" variant="notice" tone="error" role="alert">{profileState.error}</Alert>
          )}

          <form
            className="profile-form"
            onSubmit={event => {
              event?.preventDefault?.();
              handlers.onSave?.();
            }}
          >
            <fieldset className="profile-visibility-group">
              <legend>Directory visibility &amp; privacy</legend>
              {VISIBILITY_OPTIONS.map(opt => (
                <label key={opt.value} className="profile-visibility-option">
                  <input
                    type="radio"
                    name="profileVisibility"
                    value={opt.value}
                    checked={draft.visibility === opt.value}
                    onChange={() => handlers.onChangeField?.('visibility', opt.value)}
                  />
                  <span>
                    <strong>{opt.title}</strong>
                    <small>{opt.description}</small>
                  </span>
                </label>
              ))}
              <label className="profile-checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.showGraduationYear}
                  onChange={e => handlers.onChangeField?.('showGraduationYear', e.target.checked)}
                />
                <span>Show my graduation year on my public campus profile</span>
              </label>
            </fieldset>

            {isDirty && (
              <Alert variant="banner" tone="warning" className="profile-dirty-banner" role="status">
                You have unsaved changes. Save before leaving or discard them to restore your saved settings.
              </Alert>
            )}

            {saveState.error && (
              <Alert as="p" variant="notice" tone="error" role="alert">{saveState.error}</Alert>
            )}
            {saveState.notice && (
              <Alert as="p" variant="notice" tone="success" role="status">{saveState.notice}</Alert>
            )}

            <div className="matchmaking-actions">
              <button
                type="submit"
                className={getButtonClasses({ variant: 'primary', size: 'md', className: 'matchmaking-btn matchmaking-btn-primary' })}
                disabled={saveState.saving}
              >
                {saveState.saving ? 'Saving settings…' : 'Save privacy settings'}
              </button>
              {isDirty && (
                <button
                  type="button"
                  className={getButtonClasses({ variant: 'ghost', size: 'md', className: 'matchmaking-btn matchmaking-btn-ghost' })}
                  onClick={() => handlers.onDiscardDraft?.()}
                  disabled={saveState.saving}
                >
                  Discard changes
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {activeSection === 'discover' && (
        <div className="profile-panel-body" {...getTabPanelProps('discover')}>
          <div className="profile-colleges-bar">
            <span className="profile-colleges-label">Participating domains:</span>
            {participatingColleges.map(domain => (
              <span key={domain} className="profile-college-pill">@{domain}</span>
            ))}
          </div>

          <p className="profile-discovery-privacy-cue">
            Directory profiles are read-only privacy summaries — verified emails and direct messaging remain hidden.
          </p>

          {draft.visibility === 'hidden' && profileState.status === 'ready' && profileState.schemaReady !== false && (
            <Alert variant="banner" tone="info" role="status">
              Your own profile is currently set to <strong>Hidden</strong> in the directory. Update <strong>Settings &amp; Privacy</strong> whenever you want classmates to discover you.
            </Alert>
          )}

          <form
            className="discovery-filter-bar"
            onSubmit={event => {
              event?.preventDefault?.();
              handlers.onApplyFilters?.();
            }}
          >
            <TabGroup
              ariaLabel="Campus scope filter"
              className="discovery-scope-toggle"
              value={filters.scope === 'same_college' ? 'same_college' : 'all'}
              onChange={nextScope => handlers.onUpdateFilter?.('scope', nextScope, { submit: true })}
              items={[
                { key: 'all', label: 'All participating colleges' },
                { key: 'same_college', label: 'My campus only' }
              ]}
            />

            <div className="discovery-inputs-row">
              <div className="profile-field">
                <label htmlFor={collegeFilterId}>College</label>
                <SelectField
                  id={collegeFilterId}
                  value={filters.college}
                  onChange={e => handlers.onUpdateFilter?.('college', e.target.value, { submit: true })}
                >
                  <option value="">All enabled domains</option>
                  {participatingColleges.map(domain => (
                    <option key={domain} value={domain}>@{domain}</option>
                  ))}
                </SelectField>
              </div>

              <div className="profile-field">
                <label htmlFor={interestFilterId}>Interest tag</label>
                <TextInput
                  id={interestFilterId}
                  type="text"
                  maxLength={24}
                  value={filters.interest}
                  onChange={e => handlers.onUpdateFilter?.('interest', e.target.value)}
                  placeholder="e.g. coding"
                />
              </div>

              <div className="profile-field">
                <label htmlFor={searchInputId}>Keyword</label>
                <TextInput
                  id={searchInputId}
                  type="text"
                  maxLength={MAX_SEARCH_QUERY_LENGTH}
                  value={filters.q}
                  onChange={e => handlers.onUpdateFilter?.('q', e.target.value)}
                  placeholder="Name or department"
                />
              </div>
            </div>

            <div className="matchmaking-actions">
              <button
                type="submit"
                className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
              >
                Search directory
              </button>
              <button
                type="button"
                className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
                onClick={() => handlers.onResetFilters?.()}
              >
                Reset filters
              </button>
            </div>
          </form>

          {discoveryState.error && (
            <Alert as="p" variant="notice" tone="error">{discoveryState.error}</Alert>
          )}
          {discoveryState.status === 'loading' && discoveryState.profiles.length === 0 && (
            <LoadingState message="Searching participating campus directory…" />
          )}

          {discoveryState.status !== 'loading' && !discoveryState.error && discoveryState.profiles.length === 0 && (
            <EmptyState
              title="No classmates match these filters yet."
              description="Only verified campus members who opt in to directory visibility appear here."
            />
          )}

          {discoveryState.profiles.length > 0 && (
            <ul className="discovery-grid" aria-label="Discovered campus profiles">
              {discoveryState.profiles.map(person => (
                <Card as="li" key={person.id} variant="subtle" padding="none" className="discovery-card">
                  <div className="discovery-card-header">
                    <span className="account-avatar" aria-hidden="true">
                      {person.displayName?.slice(0, 1).toUpperCase() || '?'}
                    </span>
                    <div className="discovery-card-identity">
                      <strong>{person.displayName}</strong>
                      <span className="discovery-domain">@{person.collegeDomain}</span>
                    </div>
                  </div>
                  <div className="discovery-badges">
                    <Badge tone="success" className="matchmaking-verified-chip">Verified college email</Badge>
                    {person.visibility === 'same_college' && (
                      <Badge tone="success" className="matchmaking-verified-chip">Campus only</Badge>
                    )}
                    {person.graduationYear && (
                      <Badge tone="success" className="matchmaking-verified-chip">Class of {person.graduationYear}</Badge>
                    )}
                  </div>
                  {person.department && (
                    <p className="discovery-dept">{person.department}</p>
                  )}
                  {person.bio && (
                    <p className="discovery-bio">{person.bio}</p>
                  )}
                  {Array.isArray(person.interests) && person.interests.length > 0 && (
                    <div className="discovery-tags">
                      {person.interests.map(tag => (
                        <button
                          key={tag}
                          type="button"
                          className="profile-suggested-btn"
                          onClick={() => handlers.onUpdateFilter?.('interest', tag, { submit: true })}
                        >
                          #{tag}
                        </button>
                      ))}
                    </div>
                  )}
                  {typeof handlers.onOpenDetail === 'function' && (
                    <div className="discovery-card-actions">
                      <button
                        type="button"
                        className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                        onClick={e => handlers.onOpenDetail(person, e?.currentTarget ?? null)}
                        aria-label={`View profile for ${person.displayName}`}
                      >
                        View profile
                      </button>
                    </div>
                  )}
                </Card>
              ))}
            </ul>
          )}

          {discoveryState.hasMore && (
            <div className="matchmaking-actions">
              <button
                type="button"
                className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                disabled={discoveryState.status === 'loading'}
                onClick={() => handlers.onLoadMore?.()}
              >
                {discoveryState.status === 'loading' ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(detailState?.open)}
        onClose={() => handlers.onCloseDetail?.()}
        ariaLabel={detailState.profile?.displayName ? `${detailState.profile.displayName} campus profile` : 'Student campus profile'}
        closeAriaLabel="Close profile dialog"
        overlayClassName="profile-detail-overlay"
        dialogClassName="profile-detail-dialog"
        dialogRef={refs.detailDialogRef}
        showCloseButton={false}
      >
        <div className="profile-workspace-header">
          <div className="discovery-card-header">
            <span className="account-avatar" aria-hidden="true">
              {detailState.profile?.displayName?.slice(0, 1).toUpperCase() || '?'}
            </span>
            <div className="discovery-card-identity">
              <strong>{detailState.profile?.displayName || 'Campus member'}</strong>
              {detailState.profile?.collegeDomain && (
                <span className="discovery-domain">@{detailState.profile.collegeDomain}</span>
              )}
            </div>
          </div>
          <Button
            ref={refs.detailCloseRef}
            type="button"
            variant="ghost"
            size="compact"
            className="matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact"
            onClick={() => handlers.onCloseDetail?.()}
            aria-label="Close profile dialog"
          >
            Close
          </Button>
        </div>

        {detailState.loading && (
          <LoadingState message="Loading profile details…" />
        )}
        {detailState.error && (
          <Alert as="p" variant="notice" tone="error">{detailState.error}</Alert>
        )}

        {detailState.profile && !detailState.error && (
          <>
            <div className="discovery-badges">
              <Badge tone="success" className="matchmaking-verified-chip">Verified college email</Badge>
              {detailState.profile.visibility === 'same_college' && (
                <Badge tone="success" className="matchmaking-verified-chip">Campus only</Badge>
              )}
              {detailState.profile.graduationYear && (
                <Badge tone="success" className="matchmaking-verified-chip">Class of {detailState.profile.graduationYear}</Badge>
              )}
            </div>
            {detailState.profile.department && (
              <p className="discovery-dept">{detailState.profile.department}</p>
            )}
            <p className="discovery-bio">
              {detailState.profile.bio || 'No campus bio shared yet.'}
            </p>
            {Array.isArray(detailState.profile.interests) && detailState.profile.interests.length > 0 && (
              <div className="discovery-tags">
                {detailState.profile.interests.map(tag => (
                  <span key={tag} className="profile-interest-chip">#{tag}</span>
                ))}
              </div>
            )}
            <div className="matchmaking-phase-note">
              Directory cards are read-only for privacy. Direct peer invitations and messaging from directory cards are not yet enabled on the server.
            </div>
          </>
        )}
      </Modal>
    </Card>
  );
}

/**
 * Interactive Student Profile, Privacy Settings & Participating College Discovery panel.
 */
export default function ProfileDiscoveryPanel({
  user,
  apiUrl,
  fetchImpl,
  now,
  timers,
  coldStartPolicy,
  postTimeoutMs,
  activeSection = 'profile',
  onSectionChange = null,
  hideSectionTabs = false,
  matchingEnabled = null,
  onUserUpdated = null,
  onDirtyChange = null,
  discardSignal = 0,
  initialProfile = null,
  initialDiscovery = null,
  autoLoad = true
}) {
  const headingId = useId();
  const nameId = useId();
  const deptId = useId();
  const yearId = useId();
  const bioId = useId();
  const interestInputId = useId();
  const collegeFilterId = useId();
  const searchInputId = useId();
  const interestFilterId = useId();

  const detailTriggerRef = useRef(null);
  const detailDialogRef = useRef(null);
  const detailCloseRef = useRef(null);
  const detailRequestSeqRef = useRef(0);
  const discoveryDirtyRef = useRef(false);
  const prevDiscardSignalRef = useRef(discardSignal);

  const [profileState, setProfileState] = useState(() => ({
    status: initialProfile ? 'ready' : 'idle',
    data: initialProfile,
    error: '',
    schemaReady: true
  }));
  const [draft, setDraft] = useState(() => createDraftFromProfile(initialProfile, user));
  const [interestInput, setInterestInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedbackBySection, setFeedbackBySection] = useState(() => createInitialSectionFeedback());
  const [filters, setFilters] = useState({ scope: 'all', college: '', interest: '', q: '' });
  const [discoveryState, setDiscoveryState] = useState(() => ({
    status: initialDiscovery ? 'ready' : 'idle',
    profiles: initialDiscovery?.profiles ?? [],
    hasMore: Boolean(initialDiscovery?.hasMore),
    nextOffset: initialDiscovery?.nextOffset ?? null,
    participatingColleges: initialDiscovery?.participatingColleges ?? (user?.collegeDomain ? [user.collegeDomain] : []),
    suggestedInterests: sanitizeSuggestedInterests(initialDiscovery?.suggestedInterests),
    error: ''
  }));
  const [detailState, setDetailState] = useState({
    open: false,
    loading: false,
    profile: null,
    error: ''
  });

  useEffect(() => {
    discoveryDirtyRef.current = false;
    setProfileState({
      status: initialProfile ? 'ready' : 'idle',
      data: initialProfile,
      error: '',
      schemaReady: true
    });
    setDraft(createDraftFromProfile(initialProfile, user));
    setInterestInput('');
    setSaving(false);
    setFeedbackBySection(createInitialSectionFeedback());
    setFilters({ scope: 'all', college: '', interest: '', q: '' });
    setDiscoveryState({
      status: initialDiscovery ? 'ready' : 'idle',
      profiles: initialDiscovery?.profiles ?? [],
      hasMore: Boolean(initialDiscovery?.hasMore),
      nextOffset: initialDiscovery?.nextOffset ?? null,
      participatingColleges: initialDiscovery?.participatingColleges ?? (user?.collegeDomain ? [user.collegeDomain] : []),
      suggestedInterests: sanitizeSuggestedInterests(initialDiscovery?.suggestedInterests),
      error: ''
    });
    setDetailState({ open: false, loading: false, profile: null, error: '' });
  }, [user?.id]);

  const loadOwnProfile = useCallback(async (signal = null) => {
    if (!user?.id) return;
    setProfileState(prev => ({ ...prev, status: 'loading', error: '' }));
    try {
      const data = await fetchOwnProfile({ baseUrl: apiUrl, fetchImpl, policy: coldStartPolicy, signal, now, timers });
      if (signal?.aborted) return;
      setProfileState({
        status: 'ready',
        data: data.profile,
        error: '',
        schemaReady: data.schemaReady !== false
      });
      setDraft(createDraftFromProfile(data.profile, user));
      if (Array.isArray(data.participatingColleges)) {
        setDiscoveryState(prev => ({ ...prev, participatingColleges: data.participatingColleges }));
      }
    } catch (error) {
      if (error?.aborted || signal?.aborted) return;
      setProfileState(prev => ({ ...prev, status: 'error', error: error.message || 'Could not load profile.' }));
    }
  }, [apiUrl, coldStartPolicy, fetchImpl, now, timers, user]);

  const loadDiscovery = useCallback(async ({ nextFilters = filters, offset = 0, append = false, signal = null } = {}) => {
    if (!user?.id) return;
    setDiscoveryState(prev => ({ ...prev, status: 'loading', error: '' }));
    try {
      const data = await discoverProfiles({
        baseUrl: apiUrl,
        filters: { ...nextFilters, limit: 12, offset },
        fetchImpl,
        policy: coldStartPolicy,
        signal,
        now,
        timers
      });
      if (signal?.aborted) return;
      setDiscoveryState(prev => {
        const incoming = Array.isArray(data.profiles) ? data.profiles : [];
        const merged = append
          ? [...prev.profiles, ...incoming.filter(item => !prev.profiles.some(existing => existing.id === item.id))]
          : incoming;
        return {
          status: 'ready',
          profiles: merged,
          hasMore: Boolean(data.hasMore),
          nextOffset: data.nextOffset ?? null,
          participatingColleges: data.participatingColleges ?? prev.participatingColleges,
          suggestedInterests: sanitizeSuggestedInterests(data.suggestedInterests ?? prev.suggestedInterests),
          error: ''
        };
      });
    } catch (error) {
      if (error?.aborted || signal?.aborted) return;
      setDiscoveryState(prev => ({ ...prev, status: 'error', error: error.message || 'Could not load campus directory.' }));
    }
  }, [apiUrl, coldStartPolicy, fetchImpl, filters, now, timers, user?.id]);

  useEffect(() => {
    if (!user?.id || !activeSection || !autoLoad) return undefined;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if ((activeSection === 'profile' || activeSection === 'privacy') && profileState.status === 'idle') {
      loadOwnProfile(abortController?.signal ?? null);
    } else if (activeSection === 'discover' && (discoveryState.status === 'idle' || discoveryDirtyRef.current)) {
      discoveryDirtyRef.current = false;
      loadDiscovery({ nextFilters: filters, offset: 0, append: false, signal: abortController?.signal ?? null });
    }
    return () => {
      try { abortController?.abort(); } catch { /* noop */ }
    };
  }, [activeSection, autoLoad, user?.id]);

  const savedBaseline = createDraftFromProfile(profileState.data, user);
  const isDirty = Boolean(
    profileState.status === 'ready'
    && profileState.schemaReady !== false
    && (!areProfileDraftsEqual(draft, savedBaseline) || Boolean(interestInput.trim()))
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (!isDirty || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onBeforeUnload = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [isDirty]);

  useEffect(() => {
    // Clear transient section feedback whenever switching between Profile, Privacy, and Discover.
    setFeedbackBySection(prev => ({
      ...prev,
      [activeSection]: { notice: '', error: '' }
    }));
  }, [activeSection]);

  const handleDiscardDraft = useCallback(() => {
    setDraft(createDraftFromProfile(profileState.data, user));
    setInterestInput('');
    setFeedbackBySection(createInitialSectionFeedback());
  }, [profileState.data, user]);

  useEffect(() => {
    if (prevDiscardSignalRef.current === discardSignal) return;
    prevDiscardSignalRef.current = discardSignal;
    handleDiscardDraft();
  }, [discardSignal, handleDiscardDraft]);

  const handleSave = async () => {
    const targetSection = activeSection === 'privacy' ? 'privacy' : 'profile';
    const validated = validateProfileDraft(draft);
    if (!validated.ok) {
      setFeedbackBySection(prev => ({
        ...prev,
        [targetSection]: { notice: '', error: validated.error }
      }));
      return;
    }
    setSaving(true);
    setFeedbackBySection(prev => ({
      ...prev,
      [targetSection]: { notice: '', error: '' }
    }));
    try {
      const res = await saveOwnProfile({
        baseUrl: apiUrl,
        draft: validated.payload,
        fetchImpl,
        timeoutMs: postTimeoutMs,
        timers
      });
      setProfileState({
        status: 'ready',
        data: res.profile,
        error: '',
        schemaReady: true
      });
      setDraft(createDraftFromProfile(res.profile, user));
      setInterestInput('');
      setSaving(false);
      setFeedbackBySection(prev => ({
        ...prev,
        [targetSection]: {
          notice: res.message || (targetSection === 'privacy' ? 'Privacy settings saved.' : 'Profile saved.'),
          error: ''
        }
      }));
      discoveryDirtyRef.current = true;
      onUserUpdated?.({ ...user, displayName: res.profile.displayName });
    } catch (error) {
      setSaving(false);
      setFeedbackBySection(prev => ({
        ...prev,
        [targetSection]: { notice: '', error: error.message || 'Could not save profile.' }
      }));
    }
  };

  const handleAddInterest = raw => {
    const checked = normalizeInterestTag(raw);
    if (!checked.ok) {
      setFeedbackBySection(prev => ({
        ...prev,
        profile: { notice: '', error: checked.error }
      }));
      return;
    }
    if (draft.interests.includes(checked.value)) {
      setInterestInput('');
      return;
    }
    if (draft.interests.length >= MAX_INTERESTS) {
      setFeedbackBySection(prev => ({
        ...prev,
        profile: { notice: '', error: `Select at most ${MAX_INTERESTS} interests.` }
      }));
      return;
    }
    setDraft(prev => ({ ...prev, interests: [...prev.interests, checked.value] }));
    setInterestInput('');
    setFeedbackBySection(prev => ({
      ...prev,
      profile: { notice: '', error: '' }
    }));
  };

  const handleUpdateFilter = (key, value, { submit = false } = {}) => {
    const next = { ...filters, [key]: value };
    if (key === 'scope' && value === 'same_college') {
      next.college = '';
    }
    setFilters(next);
    if (submit) {
      loadDiscovery({ nextFilters: next, offset: 0, append: false });
    }
  };

  const handleResetFilters = () => {
    const cleared = { scope: 'all', college: '', interest: '', q: '' };
    setFilters(cleared);
    loadDiscovery({ nextFilters: cleared, offset: 0, append: false });
  };

  const handleOpenDetail = async (person, triggerEl) => {
    if (!person?.id) return;
    detailTriggerRef.current = triggerEl ?? null;
    const reqSeq = ++detailRequestSeqRef.current;
    setDetailState({ open: true, loading: true, profile: person, error: '' });
    try {
      const res = await fetchPublicProfile({
        baseUrl: apiUrl,
        profileId: person.id,
        fetchImpl,
        policy: coldStartPolicy,
        now,
        timers
      });
      if (detailRequestSeqRef.current !== reqSeq) return;
      setDetailState({
        open: true,
        loading: false,
        profile: res?.profile ?? person,
        error: ''
      });
    } catch (error) {
      if (detailRequestSeqRef.current !== reqSeq) return;
      setDetailState({
        open: true,
        loading: false,
        profile: person,
        error: error?.status === 404 ? 'This campus profile is no longer visible.' : (error?.message || 'Could not load profile details.')
      });
    }
  };

  const handleCloseDetail = useCallback(() => {
    detailRequestSeqRef.current += 1;
    setDetailState({ open: false, loading: false, profile: null, error: '' });
    if (typeof detailTriggerRef.current?.focus === 'function' && detailTriggerRef.current.isConnected !== false) {
      detailTriggerRef.current.focus();
    }
    detailTriggerRef.current = null;
  }, []);

  useEffect(() => {
    if (!detailState.open) return undefined;
    detailCloseRef.current?.focus?.();
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onKeyDown = event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        handleCloseDetail();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [detailState.open, handleCloseDetail]);

  const sectionFeedback = feedbackBySection[activeSection] ?? EMPTY_SECTION_FEEDBACK.discover;

  return renderProfileDiscoveryView({
    user,
    activeSection,
    onSectionChange,
    hideSectionTabs,
    matchingEnabled,
    profileState,
    draft,
    interestInput,
    isDirty,
    saveState: { saving, notice: sectionFeedback.notice, error: sectionFeedback.error },
    discoveryState,
    detailState,
    filters,
    ids: { headingId, nameId, deptId, yearId, bioId, interestInputId, collegeFilterId, searchInputId, interestFilterId },
    refs: { detailDialogRef, detailCloseRef },
    handlers: {
      onChangeField: (field, val) => {
        const targetSection = activeSection === 'privacy' ? 'privacy' : 'profile';
        setDraft(prev => ({ ...prev, [field]: val }));
        setFeedbackBySection(prev => (
          prev[targetSection].error || prev[targetSection].notice
            ? { ...prev, [targetSection]: { error: '', notice: '' } }
            : prev
        ));
      },
      onInterestInputChange: val => {
        setInterestInput(val);
        setFeedbackBySection(prev => (
          prev.profile.error ? { ...prev, profile: { ...prev.profile, error: '' } } : prev
        ));
      },
      onAddInterest: handleAddInterest,
      onRemoveInterest: tag => {
        setDraft(prev => ({ ...prev, interests: prev.interests.filter(t => t !== tag) }));
        setFeedbackBySection(prev => ({
          ...prev,
          profile: { error: '', notice: '' }
        }));
      },
      onDiscardDraft: handleDiscardDraft,
      onSave: handleSave,
      onUpdateFilter: handleUpdateFilter,
      onApplyFilters: () => loadDiscovery({ nextFilters: filters, offset: 0, append: false }),
      onResetFilters: handleResetFilters,
      onLoadMore: () => loadDiscovery({ nextFilters: filters, offset: discoveryState.nextOffset ?? 0, append: true }),
      onOpenDetail: handleOpenDetail,
      onCloseDetail: handleCloseDetail
    }
  });
}
