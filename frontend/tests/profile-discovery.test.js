import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MAX_BIO_LENGTH,
  MAX_DEPARTMENT_LENGTH,
  MAX_INTERESTS,
  SUGGESTED_INTERESTS,
  discoverProfiles,
  fetchOwnProfile,
  fetchPublicProfile,
  normalizeInterestTag,
  saveOwnProfile,
  validateProfileDraft
} from '../src/profile/profile-api.js';
import { resolveColdStartPolicy } from '../src/cold-start.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadModule(relPath) {
  const absPath = path.resolve(FRONTEND_DIR, relPath);
  const built = esbuild.buildSync({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
    define: {
      __CHATZY_PROD_API_URL__: JSON.stringify('https://api-staging.example.invalid'),
      'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://127.0.0.1:4000' })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const { default: ProfileDiscoveryPanel, renderProfileDiscoveryView } = loadModule('src/profile/ProfileDiscoveryPanel.jsx');
const { default: App } = loadModule('src/App.jsx');

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

test('Client profile validation normalizes valid input and rejects invalid or unsafe fields', () => {
  assert.deepEqual(normalizeInterestTag('  AI & ML  '), { ok: true, value: 'ai & ml' });
  assert.equal(normalizeInterestTag('a').ok, false);
  assert.equal(normalizeInterestTag('<bad>').ok, false);

  const okDraft = validateProfileDraft({
    displayName: '  Ada   Lovelace  ',
    department: '  Computer Science ',
    graduationYear: '2027',
    bio: 'Building\r\ncompilers  ',
    interests: ['Coding', 'coding', 'AI'],
    visibility: 'same_college',
    showGraduationYear: false
  });
  assert.equal(okDraft.ok, true);
  assert.deepEqual(okDraft.payload, {
    displayName: 'Ada Lovelace',
    department: 'Computer Science',
    graduationYear: 2027,
    bio: 'Building\ncompilers',
    interests: ['coding', 'ai'],
    visibility: 'same_college',
    showGraduationYear: false
  });

  for (const bad of [
    { displayName: 'A' },
    { displayName: 'Ada <tag>' },
    { department: 'x'.repeat(MAX_DEPARTMENT_LENGTH + 1) },
    { department: 'bad\u0000dept' },
    { graduationYear: '2019' },
    { graduationYear: '2036' },
    { bio: 'b'.repeat(MAX_BIO_LENGTH + 1) },
    { bio: '<script>alert(1)</script>' },
    { interests: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].slice(0, MAX_INTERESTS + 1) }
  ]) {
    assert.equal(validateProfileDraft({ displayName: 'Ada Lovelace', ...bad }).ok, false);
  }
});

test('Profile API helpers use bounded GET retries and non-retried PUT saves with URL filter encoding', async () => {
  let profileGets = 0;
  let savePuts = 0;
  const seenUrls = [];
  const policy = resolveColdStartPolicy('https://api-staging.example.invalid', {
    maxWaitMs: 5000,
    attemptTimeoutMs: 1000,
    initialDelayMs: 5,
    maxDelayMs: 15,
    maxAttempts: 4
  });

  const profileData = await fetchOwnProfile({
    baseUrl: 'https://api-staging.example.invalid/',
    policy,
    fetchImpl: async url => {
      seenUrls.push(url);
      profileGets += 1;
      if (profileGets === 1) return jsonRes({ error: 'Waking' }, 503);
      return jsonRes({ profile: { id: 'u1', displayName: 'Ada', visibility: 'hidden' } }, 200);
    }
  });
  assert.equal(profileGets, 2);
  assert.equal(profileData.profile.displayName, 'Ada');

  await assert.rejects(
    saveOwnProfile({
      baseUrl: 'https://api-staging.example.invalid',
      draft: { displayName: 'X', visibility: 'hidden', interests: [] },
      fetchImpl: async () => { throw new Error('Should not execute fetch on invalid draft'); }
    }),
    { code: 'INVALID_PROFILE_INPUT' }
  );

  await assert.rejects(
    saveOwnProfile({
      baseUrl: 'https://api-staging.example.invalid',
      draft: { displayName: 'Ada Lovelace', visibility: 'all_colleges', interests: ['coding'] },
      fetchImpl: async () => {
        savePuts += 1;
        return jsonRes({ error: 'Temporary outage' }, 503);
      }
    }),
    { status: 503 }
  );
  assert.equal(savePuts, 1, 'PUT /api/profile must never auto-retry');

  const discovered = await discoverProfiles({
    baseUrl: 'https://api-staging.example.invalid',
    filters: { scope: 'same_college', college: 'college.test', interest: 'coding', q: 'ada', limit: 6, offset: 12 },
    policy,
    fetchImpl: async url => {
      seenUrls.push(url);
      return jsonRes({ profiles: [], hasMore: false, nextOffset: null }, 200);
    }
  });
  assert.equal(discovered.hasMore, false);
  const discUrl = seenUrls.at(-1);
  assert.match(discUrl, /scope=same_college/);
  assert.match(discUrl, /college=college\.test/);
  assert.match(discUrl, /interest=coding/);
  assert.match(discUrl, /q=ada/);
  assert.match(discUrl, /limit=6/);
  assert.match(discUrl, /offset=12/);
});

test('renderProfileDiscoveryView displays completion, privacy controls, and public cards without leaking emails', () => {
  const user = { id: 'u1', email: 'alice@college.test', displayName: 'Alice One', collegeDomain: 'college.test' };
  const profileTree = renderProfileDiscoveryView({
    user,
    activeSection: 'profile',
    profileState: {
      status: 'ready',
      schemaReady: false,
      error: '',
      data: {
        ...user,
        visibility: 'hidden',
        showGraduationYear: true,
        interests: ['coding'],
        completion: { completedCount: 3, totalCount: 5, percent: 60, isComplete: false, missingFields: ['graduationYear', 'bio'] }
      }
    },
    draft: {
      displayName: 'Alice One',
      department: 'Computer Science',
      graduationYear: '',
      bio: '',
      interests: ['coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  });
  const profileHtml = renderToStaticMarkup(profileTree);
  assert.match(profileHtml, /Profile completion: 60%/);
  assert.match(profileHtml, /alice@college\.test/);
  assert.match(profileHtml, /Hidden \(default\)/);
  assert.match(profileHtml, /Extended campus profile storage is not enabled yet/);
  assert.deepEqual(SUGGESTED_INTERESTS, ['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports']);
  assert.equal(SUGGESTED_INTERESTS.includes('gaming'), false);
  assert.equal(profileHtml.includes('+ gaming'), false);
  assert.equal(profileHtml.includes('value="gaming"'), false);

  const privacyTree = renderProfileDiscoveryView({
    user,
    activeSection: 'privacy',
    matchingEnabled: false,
    profileState: { status: 'ready', schemaReady: true, error: '', data: user },
    draft: {
      displayName: 'Alice One',
      department: 'Computer Science',
      graduationYear: '',
      bio: '',
      interests: ['coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  });
  const privacyHtml = renderToStaticMarkup(privacyTree);
  assert.match(privacyHtml, /Settings &amp; Privacy/);
  assert.match(privacyHtml, /Directory visibility &amp; privacy/);
  assert.match(privacyHtml, /Save privacy settings/);
  assert.match(privacyHtml, /paused on this server/);

  let clickedTag = null;
  const discoverTree = renderProfileDiscoveryView({
    user,
    activeSection: 'discover',
    discoveryState: {
      status: 'ready',
      hasMore: true,
      nextOffset: 12,
      participatingColleges: ['college.test', 'campus.edu'],
      profiles: [
        {
          id: 'u2',
          displayName: 'Bob Two',
          collegeDomain: 'campus.edu',
          department: 'Design',
          graduationYear: null,
          bio: 'UI Systems',
          interests: ['design', 'ai'],
          visibility: 'all_colleges'
        }
      ]
    },
    handlers: {
      onUpdateFilter: (key, value, opts) => {
        if (key === 'interest' && opts?.submit) clickedTag = value;
      }
    }
  });
  const discoverHtml = renderToStaticMarkup(discoverTree);
  assert.match(discoverHtml, /Bob Two/);
  assert.match(discoverHtml, /@campus\.edu/);
  assert.match(discoverHtml, /UI Systems/);
  assert.match(discoverHtml, /Load more/);
  assert.equal(/Class of \d{4}/.test(discoverHtml), false, 'Null graduationYear must not display');
  assert.equal(discoverHtml.includes('alice@college.test'), false, 'Other user discovery view must not include viewer email');
  assert.match(discoverHtml, /Directory profiles are read-only privacy summaries/);

  // Verify clicking tag button triggers interest filter cleanly.
  const collectButtons = node => {
    const out = [];
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.type === 'button') out.push(n.props);
      walk(n.props?.children);
    };
    walk(node);
    return out;
  };
  collectButtons(discoverTree).find(b => Array.isArray(b.children) && b.children.join('') === '#design').onClick();
  assert.equal(clickedTag, 'design');
});

test('App.jsx preserves matchmaking UI & existing Phase 0 wording without banned strings', async t => {
  const html = renderToStaticMarkup(React.createElement(App, { apiUrl: 'http://127.0.0.1:4000' }));
  assert.match(html, /Start chatting/);
  assert.equal(/verified student|verified 18\+/i.test(html), false);

  // Real loopback HTTP server serving /api/profile GET + PUT + /api/profile/discover GET cleanly.
  let savedRecord = {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'alice@college.test',
    displayName: 'Alice',
    collegeDomain: 'college.test',
    department: null,
    graduationYear: null,
    bio: null,
    interests: [],
    visibility: 'hidden',
    showGraduationYear: true,
    completion: { completedCount: 1, totalCount: 5, percent: 20, isComplete: false, missingFields: ['department', 'graduationYear', 'bio', 'interests'] }
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/profile' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ profile: savedRecord, participatingColleges: ['college.test', 'campus.edu'], schemaReady: true }));
      return;
    }
    if (req.url === '/api/profile' && req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        savedRecord = {
          ...savedRecord,
          ...parsed,
          completion: { completedCount: 5, totalCount: 5, percent: 100, isComplete: true, missingFields: [] }
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Profile saved.', profile: savedRecord }));
      });
      return;
    }
    if (req.url.startsWith('/api/profile/discover') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        profiles: [{
          id: '00000000-0000-4000-8000-000000000002',
          displayName: 'Bob Campus',
          collegeDomain: 'campus.edu',
          department: 'Physics',
          graduationYear: 2028,
          bio: 'Optics lab',
          interests: ['coding'],
          visibility: 'all_colleges'
        }],
        hasMore: false,
        nextOffset: null,
        participatingColleges: ['college.test', 'campus.edu']
      }));
      return;
    }
    if (req.url === '/api/profile/00000000-0000-4000-8000-000000000002' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        isSelf: false,
        profile: {
          id: '00000000-0000-4000-8000-000000000002',
          displayName: 'Bob Campus',
          collegeDomain: 'campus.edu',
          department: 'Physics',
          graduationYear: 2028,
          bio: 'Optics lab',
          interests: ['coding'],
          visibility: 'all_colleges'
        }
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => new Promise(resolve => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const fetched = await fetchOwnProfile({ baseUrl });
  assert.equal(fetched.profile.email, 'alice@college.test');

  const updated = await saveOwnProfile({
    baseUrl,
    draft: {
      displayName: 'Alice Updated',
      department: 'Computer Science',
      graduationYear: '2027',
      bio: 'Distributed systems',
      interests: ['coding', 'ai'],
      visibility: 'all_colleges',
      showGraduationYear: true
    }
  });
  assert.equal(updated.profile.displayName, 'Alice Updated');
  assert.equal(updated.profile.completion.percent, 100);

  const disc = await discoverProfiles({ baseUrl, filters: { scope: 'all', interest: 'coding' } });
  assert.equal(disc.profiles.length, 1);
  assert.equal(disc.profiles[0].email, undefined);

  const pubProfile = await fetchPublicProfile({ baseUrl, profileId: '00000000-0000-4000-8000-000000000002' });
  assert.equal(pubProfile.profile.displayName, 'Bob Campus');
  assert.equal(pubProfile.profile.email, undefined);

  await assert.rejects(
    fetchPublicProfile({ baseUrl, profileId: 'not-a-uuid' }),
    { code: 'INVALID_PROFILE_ID' }
  );

  // Existing profile loaded with legacy 'gaming' interest preserves it in user tags without suggesting 'gaming'.
  const legacyUser = { id: 'u1', email: 'alice@college.test', displayName: 'Alice One', collegeDomain: 'college.test' };
  const legacyTree = renderProfileDiscoveryView({
    user: legacyUser,
    activeSection: 'profile',
    profileState: {
      status: 'ready',
      schemaReady: true,
      error: '',
      data: { ...legacyUser, interests: ['gaming', 'coding'], visibility: 'hidden', showGraduationYear: true }
    },
    draft: {
      displayName: 'Alice One',
      department: '',
      graduationYear: '',
      bio: '',
      interests: ['gaming', 'coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  });
  const legacyHtml = renderToStaticMarkup(legacyTree);
  assert.match(legacyHtml, /#gaming/);
  assert.equal(legacyHtml.includes('+ gaming'), false);

  // Verify ProfileDiscoveryPanel SSR renders cleanly when autoLoad is false.
  const panelHtml = renderToStaticMarkup(React.createElement(ProfileDiscoveryPanel, {
    user: { id: '00000000-0000-4000-8000-000000000001', email: 'alice@college.test', displayName: 'Alice Updated', collegeDomain: 'college.test' },
    apiUrl: baseUrl,
    activeSection: 'profile',
    initialProfile: updated.profile,
    autoLoad: false
  }));
  assert.match(panelHtml, /Your Campus Profile/);
  assert.match(panelHtml, /Profile completion: 100%/);
  assert.match(panelHtml, /Save profile/);

  // Step 1.44 regressions: tablist <-> tabpanel linkage, roving tabIndex, and editable interest chip class
  const tabbedHtml = renderToStaticMarkup(renderProfileDiscoveryView({
    user: legacyUser,
    activeSection: 'profile',
    hideSectionTabs: false,
    onSectionChange: () => {},
    profileState: { status: 'ready', schemaReady: true, error: '', data: legacyUser },
    draft: {
      displayName: 'Alice One',
      department: '',
      graduationYear: '',
      bio: '',
      interests: ['coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  }));
  assert.match(tabbedHtml, /id="profile-discovery-heading-tab-profile" type="button" role="tab" tabindex="0" aria-selected="true" aria-controls="profile-discovery-heading-panel"/i);
  assert.match(tabbedHtml, /id="profile-discovery-heading-tab-discover" type="button" role="tab" tabindex="-1" aria-selected="false"/i);
  assert.match(tabbedHtml, /role="tabpanel" id="profile-discovery-heading-panel" aria-labelledby="profile-discovery-heading-tab-profile"/);
  assert.match(tabbedHtml, /class="profile-interest-chip profile-interest-chip--editable"/);

  const regionOnlyHtml = renderToStaticMarkup(renderProfileDiscoveryView({
    user: legacyUser,
    activeSection: 'privacy',
    hideSectionTabs: true,
    profileState: { status: 'loading', schemaReady: true, error: '', data: null }
  }));
  assert.match(regionOnlyHtml, /role="region" aria-labelledby="profile-discovery-heading"/);
  assert.match(regionOnlyHtml, /ui-loading-state/);
  assert.match(regionOnlyHtml, /Loading your privacy settings…/);

  // Step 1.46 regressions: unsaved dirty warning + discard controls
  const dirtyHtml = renderToStaticMarkup(renderProfileDiscoveryView({
    user: legacyUser,
    activeSection: 'profile',
    isDirty: true,
    profileState: { status: 'ready', schemaReady: true, error: '', data: legacyUser },
    draft: {
      displayName: 'Alice Edited',
      department: '',
      graduationYear: '',
      bio: 'Edited unsaved bio',
      interests: ['coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  }));
  assert.match(dirtyHtml, /You have unsaved changes/);
  assert.match(dirtyHtml, /Discard changes/);

  // Step 1.49 regression: completion percentage falls back gracefully without malformed "/ completed"
  const minimalCompletionHtml = renderToStaticMarkup(renderProfileDiscoveryView({
    user: legacyUser,
    activeSection: 'profile',
    profileState: {
      status: 'ready',
      schemaReady: true,
      error: '',
      data: { ...legacyUser, completion: { percent: 80, isComplete: false, missingFields: ['bio'] } }
    },
    draft: {
      displayName: 'Alice One',
      department: 'Physics',
      graduationYear: '2027',
      bio: '',
      interests: ['coding'],
      visibility: 'hidden',
      showGraduationYear: true
    }
  }));
  assert.match(minimalCompletionHtml, /80% complete/);
  assert.equal(minimalCompletionHtml.includes('undefined'), false);
});
