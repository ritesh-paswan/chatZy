import { normalizeCollegeDomain, normalizeCollegeDomains, normalizeDisplayName } from './auth-utils.js';

export const PROFILE_VISIBILITIES = Object.freeze(['hidden', 'same_college', 'all_colleges']);
export const DISCOVER_SCOPES = Object.freeze(['all', 'same_college']);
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

export const MIN_GRADUATION_YEAR = 2020;
export const MAX_GRADUATION_YEAR = 2035;
export const MAX_DEPARTMENT_LENGTH = 80;
export const MAX_BIO_LENGTH = 280;
export const MAX_INTERESTS = 6;
export const MIN_INTEREST_LENGTH = 2;
export const MAX_INTEREST_LENGTH = 24;
export const DEFAULT_DISCOVER_LIMIT = 12;
export const MAX_DISCOVER_LIMIT = 24;
export const MAX_DISCOVER_OFFSET = 500;
export const MAX_SEARCH_QUERY_LENGTH = 40;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INTEREST_TAG_PATTERN = /^[a-z0-9][a-z0-9 +.&-]{0,22}[a-z0-9]$/;
const PROFILE_UPDATE_KEYS = Object.freeze([
  'displayName',
  'department',
  'graduationYear',
  'bio',
  'interests',
  'visibility',
  'showGraduationYear'
]);
const DISCOVER_QUERY_KEYS = Object.freeze(['scope', 'college', 'interest', 'q', 'limit', 'offset']);

export class ProfileValidationError extends Error {
  constructor(message, status = 400, code = 'INVALID_PROFILE_INPUT') {
    super(message);
    this.name = 'ProfileValidationError';
    this.status = status;
    this.code = code;
  }
}

function failValidation(message, status = 400, code = 'INVALID_PROFILE_INPUT') {
  throw new ProfileValidationError(message, status, code);
}

function assertPlainOwnObject(value, allowedKeys, { requireAll = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    failValidation('Request body must be a plain JSON object.');
  }
  const ownKeys = Reflect.ownKeys(value);
  for (const key of ownKeys) {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) {
      failValidation(`Unsupported field: ${String(key)}`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
      failValidation(`Invalid property descriptor on field: ${key}`);
    }
  }
  if (requireAll && allowedKeys.some(key => !Object.hasOwn(value, key))) {
    failValidation('Missing required profile fields.');
  }
  return value;
}

export function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4.test(value);
}

export function normalizeDepartment(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') failValidation('Department must be a text string.');
  if (/[\u0000-\u001F\u007F-\u009F<>]/.test(value)) {
    failValidation('Department contains unsupported characters.');
  }
  const collapsed = value.trim().replace(/\s+/g, ' ');
  if (!collapsed.length) return null;
  if (collapsed.length > MAX_DEPARTMENT_LENGTH) {
    failValidation(`Department must be at most ${MAX_DEPARTMENT_LENGTH} characters.`);
  }
  return collapsed;
}

export function normalizeGraduationYear(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'string' && /^\d{4}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(numeric) || numeric < MIN_GRADUATION_YEAR || numeric > MAX_GRADUATION_YEAR) {
    failValidation(`Graduation year must be between ${MIN_GRADUATION_YEAR} and ${MAX_GRADUATION_YEAR}.`);
  }
  return numeric;
}

export function normalizeBio(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') failValidation('Bio must be a text string.');
  const normalized = value.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0009\u000B-\u001F\u007F-\u009F<>]/.test(normalized)) {
    failValidation('Bio contains unsupported characters.');
  }
  const trimmed = normalized.trim();
  if (!trimmed.length) return null;
  if (trimmed.length > MAX_BIO_LENGTH) {
    failValidation(`Bio must be at most ${MAX_BIO_LENGTH} characters.`);
  }
  return trimmed;
}

export function normalizeInterestTag(value) {
  if (typeof value !== 'string') failValidation('Each interest must be a text label.');
  if (/[\u0000-\u001F\u007F-\u009F<>]/.test(value)) {
    failValidation('Interest contains unsupported characters.');
  }
  const cleaned = value.trim().replace(/\s+/g, ' ').toLowerCase();
  if (cleaned.length < MIN_INTEREST_LENGTH || cleaned.length > MAX_INTEREST_LENGTH || !INTEREST_TAG_PATTERN.test(cleaned)) {
    failValidation(`Each interest must be ${MIN_INTEREST_LENGTH}-${MAX_INTEREST_LENGTH} alphanumeric characters.`);
  }
  return cleaned;
}

export function normalizeInterests(value) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) failValidation('Interests must be an array.');
  if (value.length > MAX_INTERESTS) {
    failValidation(`Select at most ${MAX_INTERESTS} interests.`);
  }
  const deduped = [];
  const seen = new Set();
  for (const item of value) {
    const tag = normalizeInterestTag(item);
    if (!seen.has(tag)) {
      seen.add(tag);
      deduped.push(tag);
    }
  }
  return deduped;
}

export function parseStoredInterests(rawJson) {
  let parsed = rawJson;
  if (!Array.isArray(parsed)) {
    if (typeof rawJson !== 'string' || !rawJson.trim()) return Object.freeze([]);
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return Object.freeze([]);
    }
  }
  if (!Array.isArray(parsed)) return Object.freeze([]);
  const safe = [];
  const seen = new Set();
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\s+/g, ' ').toLowerCase();
    if (cleaned.length >= MIN_INTEREST_LENGTH && cleaned.length <= MAX_INTEREST_LENGTH && INTEREST_TAG_PATTERN.test(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      safe.push(cleaned);
      if (safe.length >= MAX_INTERESTS) break;
    }
  }
  return Object.freeze(safe);
}

export function validateProfileUpdatePayload(body) {
  assertPlainOwnObject(body, PROFILE_UPDATE_KEYS, { requireAll: false });
  const displayName = normalizeDisplayName(body.displayName);
  if (!displayName) {
    failValidation('Display name must contain 2-60 valid characters.');
  }
  const department = normalizeDepartment(body.department);
  const graduationYear = normalizeGraduationYear(body.graduationYear);
  const bio = normalizeBio(body.bio);
  const interests = normalizeInterests(body.interests);
  const visibility = body.visibility === undefined ? 'hidden' : body.visibility;
  if (typeof visibility !== 'string' || !PROFILE_VISIBILITIES.includes(visibility)) {
    failValidation('Invalid profile visibility setting.');
  }
  const showGraduationYear = body.showGraduationYear === undefined ? true : body.showGraduationYear;
  if (typeof showGraduationYear !== 'boolean') {
    failValidation('showGraduationYear must be a boolean.');
  }
  return Object.freeze({
    displayName,
    department,
    graduationYear,
    bio,
    interests: Object.freeze(interests),
    visibility,
    showGraduationYear
  });
}

export function escapeSqlLikePattern(text) {
  return String(text || '').replace(/[\\%_]/g, ch => `\\${ch}`);
}

export function validateDiscoveryQuery(rawQuery = {}, { collegeDomains = [] } = {}) {
  const query = rawQuery && typeof rawQuery === 'object' ? rawQuery : {};
  for (const key of Object.keys(query)) {
    if (!DISCOVER_QUERY_KEYS.includes(key)) {
      failValidation(`Unsupported query parameter: ${key}`);
    }
    if (Array.isArray(query[key]) || (query[key] !== undefined && typeof query[key] !== 'string')) {
      failValidation(`Invalid value for query parameter: ${key}`);
    }
  }

  const allowedDomains = normalizeCollegeDomains(collegeDomains);
  const scope = query.scope?.trim() || 'all';
  if (!DISCOVER_SCOPES.includes(scope)) {
    failValidation('Invalid discovery scope.');
  }

  let college = null;
  if (query.college !== undefined && query.college.trim() !== '') {
    college = normalizeCollegeDomain(query.college);
    if (!college || !allowedDomains.includes(college)) {
      failValidation('Selected college domain is not enabled on this server.');
    }
  }

  let interest = null;
  if (query.interest !== undefined && query.interest.trim() !== '') {
    interest = normalizeInterestTag(query.interest);
  }

  let q = null;
  if (query.q !== undefined && query.q.trim() !== '') {
    const rawSearch = query.q;
    if (/[\u0000-\u001F\u007F-\u009F<>]/.test(rawSearch)) {
      failValidation('Search query contains unsupported characters.');
    }
    const normalized = rawSearch.trim().replace(/\s+/g, ' ');
    if (normalized.length > MAX_SEARCH_QUERY_LENGTH) {
      failValidation(`Search query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters.`);
    }
    q = normalized;
  }

  let limit = DEFAULT_DISCOVER_LIMIT;
  if (query.limit !== undefined && query.limit.trim() !== '') {
    if (!/^\d+$/.test(query.limit.trim())) failValidation('Invalid limit parameter.');
    limit = Number(query.limit.trim());
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DISCOVER_LIMIT) {
      failValidation(`limit must be an integer between 1 and ${MAX_DISCOVER_LIMIT}.`);
    }
  }

  let offset = 0;
  if (query.offset !== undefined && query.offset.trim() !== '') {
    if (!/^\d+$/.test(query.offset.trim())) failValidation('Invalid offset parameter.');
    offset = Number(query.offset.trim());
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_DISCOVER_OFFSET) {
      failValidation(`offset must be an integer between 0 and ${MAX_DISCOVER_OFFSET}.`);
    }
  }

  return Object.freeze({ scope, college, interest, q, limit, offset });
}

export function computeProfileCompletion({ displayName, department, graduationYear, bio, interests }) {
  const missingFields = [];
  if (!normalizeDisplayName(displayName)) missingFields.push('displayName');
  if (!department) missingFields.push('department');
  if (graduationYear === null || graduationYear === undefined) missingFields.push('graduationYear');
  if (!bio) missingFields.push('bio');
  if (!Array.isArray(interests) || interests.length === 0) missingFields.push('interests');

  const totalCount = 5;
  const completedCount = totalCount - missingFields.length;
  return Object.freeze({
    completedCount,
    totalCount,
    percent: Math.round((completedCount / totalCount) * 100),
    isComplete: completedCount === totalCount,
    missingFields: Object.freeze(missingFields)
  });
}

export function isEligibleUserRow(row, collegeDomains = []) {
  if (!row || row.status !== 'active') return false;
  if (Number(row.email_verified) !== 1 || Number(row.adult_attested) !== 1) return false;
  const userDomain = normalizeCollegeDomain(row.college_domain);
  if (!userDomain) return false;
  const allowedDomains = normalizeCollegeDomains(collegeDomains);
  if (allowedDomains.length > 0 && !allowedDomains.includes(userDomain)) return false;
  return true;
}

export function canViewProfile(row, { viewerId, viewerCollegeDomain, collegeDomains = [] } = {}) {
  if (!row || !row.id || row.id === viewerId) return false;
  if (!isEligibleUserRow(row, collegeDomains)) return false;
  if (row.visibility === 'all_colleges') return true;
  if (row.visibility === 'same_college') {
    const cleanViewerDomain = normalizeCollegeDomain(viewerCollegeDomain);
    const cleanRowDomain = normalizeCollegeDomain(row.college_domain);
    return Boolean(cleanViewerDomain && cleanRowDomain && cleanRowDomain === cleanViewerDomain);
  }
  return false;
}

export function projectSelfProfile(userRow, profileRow = null) {
  const interests = parseStoredInterests(profileRow?.interests_json);
  const visibility = PROFILE_VISIBILITIES.includes(profileRow?.visibility) ? profileRow.visibility : 'hidden';
  const showGraduationYear = profileRow?.show_graduation_year === undefined || profileRow?.show_graduation_year === null
    ? true
    : Boolean(Number(profileRow.show_graduation_year));
  const department = typeof profileRow?.department === 'string' && profileRow.department.trim() ? profileRow.department.trim() : null;
  const rawYear = Number(profileRow?.graduation_year);
  const graduationYear = Number.isSafeInteger(rawYear) && rawYear >= MIN_GRADUATION_YEAR && rawYear <= MAX_GRADUATION_YEAR
    ? rawYear
    : null;
  const bio = typeof profileRow?.bio === 'string' && profileRow.bio.trim() ? profileRow.bio.trim() : null;
  const updatedAt = profileRow?.updated_at !== undefined && profileRow?.updated_at !== null && Number.isSafeInteger(Number(profileRow.updated_at))
    ? Number(profileRow.updated_at)
    : null;

  return Object.freeze({
    id: userRow.id,
    email: userRow.email,
    displayName: userRow.display_name,
    collegeDomain: userRow.college_domain,
    verifiedCollegeEmail: Number(userRow.email_verified) === 1,
    adultAttested: Number(userRow.adult_attested) === 1,
    department,
    graduationYear,
    bio,
    interests,
    visibility,
    showGraduationYear,
    updatedAt,
    completion: computeProfileCompletion({
      displayName: userRow.display_name,
      department,
      graduationYear,
      bio,
      interests
    })
  });
}

export function projectPublicProfile(row) {
  const interests = parseStoredInterests(row.interests_json);
  const showYear = Boolean(Number(row.show_graduation_year));
  const rawYear = Number(row.graduation_year);
  const year = showYear && Number.isSafeInteger(rawYear) && rawYear >= MIN_GRADUATION_YEAR && rawYear <= MAX_GRADUATION_YEAR
    ? rawYear
    : null;

  return Object.freeze({
    id: row.id,
    displayName: row.display_name,
    collegeDomain: row.college_domain,
    verifiedCollegeEmail: true,
    adultAttested: true,
    department: typeof row.department === 'string' && row.department.trim() ? row.department.trim() : null,
    graduationYear: year,
    bio: typeof row.bio === 'string' && row.bio.trim() ? row.bio.trim() : null,
    interests,
    visibility: row.visibility === 'same_college' ? 'same_college' : 'all_colleges'
  });
}
