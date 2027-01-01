import {
  DEFAULT_POST_MUTATION_TIMEOUT_MS,
  executeMutationRequest,
  resolveColdStartPolicy,
  runBoundedGetWithColdStartRetry
} from '../cold-start.js';

export const PROFILE_VISIBILITIES = Object.freeze(['hidden', 'same_college', 'all_colleges']);
export const SUGGESTED_INTERESTS = Object.freeze([
  'coding',
  'ai',
  'design',
  'research',
  'startups',
  'music',
  'photography',
  'sports'
]);

const PROFILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const MIN_GRADUATION_YEAR = 2020;
export const MAX_GRADUATION_YEAR = 2035;
export const MAX_DEPARTMENT_LENGTH = 80;
export const MAX_BIO_LENGTH = 280;
export const MAX_INTERESTS = 6;
export const MIN_INTEREST_LENGTH = 2;
export const MAX_INTEREST_LENGTH = 24;
export const MAX_SEARCH_QUERY_LENGTH = 40;

const INTEREST_TAG_PATTERN = /^[a-z0-9][a-z0-9 +.&-]{0,22}[a-z0-9]$/;

export function normalizeInterestTag(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Interest must be a text label.' };
  if (/[\u0000-\u001F\u007F-\u009F<>]/.test(raw)) {
    return { ok: false, error: 'Interest contains unsupported characters.' };
  }
  const cleaned = raw.trim().replace(/\s+/g, ' ').toLowerCase();
  if (cleaned.length < MIN_INTEREST_LENGTH || cleaned.length > MAX_INTEREST_LENGTH || !INTEREST_TAG_PATTERN.test(cleaned)) {
    return { ok: false, error: `Interest tags must be ${MIN_INTEREST_LENGTH}-${MAX_INTEREST_LENGTH} letters or numbers.` };
  }
  return { ok: true, value: cleaned };
}

export function validateProfileDraft(draft = {}) {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, error: 'Profile form data is required.' };
  }
  const rawName = typeof draft.displayName === 'string' ? draft.displayName.trim().replace(/\s+/g, ' ') : '';
  if (rawName.length < 2 || rawName.length > 60 || /[\u0000-\u001F\u007F<>]/.test(rawName)) {
    return { ok: false, error: 'Display name must be 2-60 valid characters.' };
  }

  let department = null;
  if (draft.department !== null && draft.department !== undefined && String(draft.department).trim() !== '') {
    const rawDept = String(draft.department);
    if (/[\u0000-\u001F\u007F-\u009F<>]/.test(rawDept)) {
      return { ok: false, error: 'Department contains unsupported characters.' };
    }
    const cleanDept = rawDept.trim().replace(/\s+/g, ' ');
    if (cleanDept.length > MAX_DEPARTMENT_LENGTH) {
      return { ok: false, error: `Department must be at most ${MAX_DEPARTMENT_LENGTH} characters.` };
    }
    department = cleanDept;
  }

  let graduationYear = null;
  if (draft.graduationYear !== null && draft.graduationYear !== undefined && String(draft.graduationYear).trim() !== '') {
    const str = String(draft.graduationYear).trim();
    if (!/^\d{4}$/.test(str)) {
      return { ok: false, error: `Graduation year must be between ${MIN_GRADUATION_YEAR} and ${MAX_GRADUATION_YEAR}.` };
    }
    const num = Number(str);
    if (num < MIN_GRADUATION_YEAR || num > MAX_GRADUATION_YEAR) {
      return { ok: false, error: `Graduation year must be between ${MIN_GRADUATION_YEAR} and ${MAX_GRADUATION_YEAR}.` };
    }
    graduationYear = num;
  }

  let bio = null;
  if (draft.bio !== null && draft.bio !== undefined && String(draft.bio).trim() !== '') {
    const normalizedBio = String(draft.bio).replace(/\r\n?/g, '\n');
    if (/[\u0000-\u0009\u000B-\u001F\u007F-\u009F<>]/.test(normalizedBio)) {
      return { ok: false, error: 'Bio contains unsupported characters.' };
    }
    const trimmedBio = normalizedBio.trim();
    if (trimmedBio.length > MAX_BIO_LENGTH) {
      return { ok: false, error: `Bio must be at most ${MAX_BIO_LENGTH} characters.` };
    }
    bio = trimmedBio;
  }

  const rawInterests = Array.isArray(draft.interests) ? draft.interests : [];
  if (rawInterests.length > MAX_INTERESTS) {
    return { ok: false, error: `Select at most ${MAX_INTERESTS} interests.` };
  }
  const interests = [];
  const seen = new Set();
  for (const tag of rawInterests) {
    const checked = normalizeInterestTag(tag);
    if (!checked.ok) return { ok: false, error: checked.error };
    if (!seen.has(checked.value)) {
      seen.add(checked.value);
      interests.push(checked.value);
    }
  }

  const visibility = PROFILE_VISIBILITIES.includes(draft.visibility) ? draft.visibility : 'hidden';
  const showGraduationYear = draft.showGraduationYear === undefined ? true : Boolean(draft.showGraduationYear);

  return {
    ok: true,
    payload: {
      displayName: rawName,
      department,
      graduationYear,
      bio,
      interests,
      visibility,
      showGraduationYear
    }
  };
}

export function createDraftFromProfile(profile = null, user = null) {
  return {
    displayName: profile?.displayName ?? user?.displayName ?? '',
    department: profile?.department ?? '',
    graduationYear: profile?.graduationYear ? String(profile.graduationYear) : '',
    bio: profile?.bio ?? '',
    interests: Array.isArray(profile?.interests) ? [...profile.interests] : [],
    visibility: PROFILE_VISIBILITIES.includes(profile?.visibility) ? profile.visibility : 'hidden',
    showGraduationYear: profile?.showGraduationYear !== false
  };
}

function defaultNow() {
  return Date.now();
}

const DEFAULT_TIMERS = Object.freeze({
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: id => globalThis.clearTimeout(id)
});

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

export async function fetchOwnProfile({
  baseUrl,
  fetchImpl = defaultFetch,
  policy = null,
  signal = null,
  now = defaultNow,
  timers = DEFAULT_TIMERS
}) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const resolvedPolicy = policy ?? resolveColdStartPolicy(cleanUrl);
  const res = await runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: `${cleanUrl}/api/profile`,
    fetchImpl,
    fetchOptions: {
      credentials: 'include',
      headers: { Accept: 'application/json' }
    },
    policy: resolvedPolicy,
    signal,
    now,
    timers
  });
  return res.body;
}

export async function saveOwnProfile({
  baseUrl,
  draft,
  fetchImpl = defaultFetch,
  timeoutMs = DEFAULT_POST_MUTATION_TIMEOUT_MS,
  signal = null,
  timers = DEFAULT_TIMERS
}) {
  const validated = validateProfileDraft(draft);
  if (!validated.ok) {
    const err = new Error(validated.error);
    err.status = 400;
    err.code = 'INVALID_PROFILE_INPUT';
    throw err;
  }
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const res = await executeMutationRequest({
    url: `${cleanUrl}/api/profile`,
    options: {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(validated.payload)
    },
    fetchImpl,
    timeoutMs,
    signal,
    timers
  });
  return res.body;
}

export async function discoverProfiles({
  baseUrl,
  filters = {},
  fetchImpl = defaultFetch,
  policy = null,
  signal = null,
  now = defaultNow,
  timers = DEFAULT_TIMERS
}) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const resolvedPolicy = policy ?? resolveColdStartPolicy(cleanUrl);
  const params = new URLSearchParams();
  if (filters.scope && filters.scope !== 'all') params.set('scope', filters.scope);
  if (filters.college) params.set('college', filters.college);
  if (filters.interest) params.set('interest', filters.interest);
  if (filters.q && String(filters.q).trim()) params.set('q', String(filters.q).trim());
  if (Number.isSafeInteger(filters.limit)) params.set('limit', String(filters.limit));
  if (Number.isSafeInteger(filters.offset) && filters.offset > 0) params.set('offset', String(filters.offset));
  const qs = params.toString();

  const res = await runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: `${cleanUrl}/api/profile/discover${qs ? `?${qs}` : ''}`,
    fetchImpl,
    fetchOptions: {
      credentials: 'include',
      headers: { Accept: 'application/json' }
    },
    policy: resolvedPolicy,
    signal,
    now,
    timers
  });
  return res.body;
}

export async function fetchPublicProfile({
  baseUrl,
  profileId,
  fetchImpl = defaultFetch,
  policy = null,
  signal = null,
  now = defaultNow,
  timers = DEFAULT_TIMERS
}) {
  const cleanId = typeof profileId === 'string' ? profileId.trim() : '';
  if (!PROFILE_ID_PATTERN.test(cleanId)) {
    const err = new Error('Invalid campus profile identifier.');
    err.status = 400;
    err.code = 'INVALID_PROFILE_ID';
    throw err;
  }
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const resolvedPolicy = policy ?? resolveColdStartPolicy(cleanUrl);
  const res = await runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: `${cleanUrl}/api/profile/${encodeURIComponent(cleanId)}`,
    fetchImpl,
    fetchOptions: {
      credentials: 'include',
      headers: { Accept: 'application/json' }
    },
    policy: resolvedPolicy,
    signal,
    now,
    timers
  });
  return res.body;
}
