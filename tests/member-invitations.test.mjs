// SPDX-FileCopyrightText: 2026 LibreSign contributors
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  WELCOME_MARKER, inviteMergedContributors, validatePolicy, welcomeComment,
} from '../scripts/invite-merged-contributors.mjs';

const base = {
  schema_version: 1,
  organization: 'LibreSign',
  merged_after: '2026-12-01T00:00:00Z',
  lookback_days: 7,
  max_invitations_per_run: 10,
  excluded_logins: [],
  governance_url: 'https://docs.example.test/governance.html',
  community_url: 'https://chat.example.test/libresign',
};
const policy = validatePolicy(base);
const now = Date.parse('2026-12-17T12:00:00Z');

const pr = (login, number, { repo = 'libresign', type = 'User', id = 1000, mergedAt } = {}) => ({
  number,
  repository_url: `https://api.github.com/repos/LibreSign/${repo}`,
  user: { login, id, type },
  pull_request: { merged_at: mergedAt ?? `2026-12-15T${String(number % 24).padStart(2, '0')}:00:00Z` },
});

function fakeGithub({ items = [], members = [], pending = [], incomplete = false, comments = {}, failComment = 0 } = {}) {
  const calls = [];
  const writes = [];
  const memberSet = new Set(members.map((login) => login.toLowerCase()));
  const pendingSet = new Set(pending.map((login) => login.toLowerCase()));
  const commentStore = new Map(Object.entries(comments));
  let commentFailures = failComment;
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    calls.push({ method: options.method, path: target.pathname, query: decodeURIComponent(target.search) });
    if (target.pathname === '/search/issues') return Response.json({ incomplete_results: incomplete, items });
    const membership = /^\/orgs\/LibreSign\/memberships\/(.+)$/.exec(target.pathname);
    if (membership) {
      const login = decodeURIComponent(membership[1]).toLowerCase();
      if (memberSet.has(login)) return Response.json({ state: 'active', role: 'member' });
      if (pendingSet.has(login)) return Response.json({ state: 'pending', role: 'member' });
      return new Response('{}', { status: 404 });
    }
    const commentPath = /^\/repos\/LibreSign\/([^/]+)\/issues\/(\d+)\/comments$/.exec(target.pathname);
    if (commentPath && options.method === 'GET') {
      return Response.json(commentStore.get(`${commentPath[1]}#${commentPath[2]}`) ?? []);
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      if (commentPath && commentFailures > 0) {
        commentFailures--;
        return new Response('{}', { status: 502 });
      }
      writes.push({ path: target.pathname, body });
      if (target.pathname === '/orgs/LibreSign/invitations') {
        pendingSet.add(items.find((item) => item.user.id === body.invitee_id).user.login.toLowerCase());
      }
      if (commentPath) {
        const key = `${commentPath[1]}#${commentPath[2]}`;
        commentStore.set(key, [...(commentStore.get(key) ?? []), { body: body.body, user: { type: 'Bot' } }]);
      }
      return Response.json({}, { status: 201 });
    }
    return new Response('{}', { status: 500 });
  };
  return { calls, writes, fetchImpl, pendingSet };
}

const run = (github, apply = false, currentPolicy = policy) => inviteMergedContributors({
  policy: currentPolicy, token: 'synthetic-token', apply, now, fetchImpl: github.fetchImpl,
  sleep: async () => {},
});
const welcomeOn = (key) => ({ [key]: [{ body: `Thanks!\n${WELCOME_MARKER}`, user: { type: 'Bot' } }] });

test('the committed configuration is valid', () => {
  const raw = JSON.parse(readFileSync(new URL('../member-invitations.config.json', import.meta.url), 'utf8'));
  assert.equal(validatePolicy(raw).organization, 'LibreSign');
});

test('rejects other organizations, unknown keys and unsafe values', () => {
  assert.throws(() => validatePolicy({ ...base, organization: 'Other' }));
  assert.throws(() => validatePolicy({ ...base, team_ids: [1] }));
  assert.throws(() => validatePolicy({ ...base, max_invitations_per_run: 500 }));
  assert.throws(() => validatePolicy({ ...base, excluded_logins: ['../x'] }));
  assert.throws(() => validatePolicy({ ...base, governance_url: 'javascript:alert(1)' }));
  assert.throws(() => validatePolicy({ ...base, merged_after: 'yesterday' }));
});

test('dry run reports new human authors and never writes', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10)] });
  const report = await run(github);
  assert.deepEqual(report.wouldInvite, [{ login: 'new-person', pullRequest: 'LibreSign/libresign#10' }]);
  assert.deepEqual(report.invited, []);
  assert.deepEqual(github.writes, []);
  assert.ok(github.calls.every(({ method }) => method === 'GET'));
});

test('apply sends a plain member invitation and a marked welcome comment on the merged pull request', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10, { repo: 'site', id: 4242 })] });
  const report = await run(github, true);
  assert.equal(report.invited.length, 1);
  assert.deepEqual(github.writes[0], {
    path: '/orgs/LibreSign/invitations',
    body: { invitee_id: 4242, role: 'direct_member' },
  });
  assert.equal(github.writes[1].path, '/repos/LibreSign/site/issues/10/comments');
  assert.match(github.writes[1].body.body, /^Thank you for your contribution, @new-person!/);
  assert.ok(github.writes[1].body.body.includes(base.governance_url));
  assert.ok(github.writes[1].body.body.endsWith(WELCOME_MARKER));
});

test('skips active members, bots, excluded logins and other owners', async () => {
  const items = [
    pr('member', 1), pr('dependabot[bot]', 3, { type: 'Bot' }),
    pr('helper-app', 4, { type: 'Bot' }), pr('excluded', 5),
    { ...pr('outsider-repo', 6), repository_url: 'https://api.github.com/repos/Other/libresign' },
  ];
  const github = fakeGithub({ items, members: ['member'] });
  const report = await run(github, true, validatePolicy({ ...base, excluded_logins: ['Excluded'] }));
  assert.equal(report.alreadyMembers, 1);
  assert.equal(report.candidates, 1);
  assert.deepEqual(github.writes, []);
});

test('welcomes on the earliest merged pull request, not the earliest created one', async () => {
  const items = [
    pr('repeat', 7, { mergedAt: '2026-12-16T10:00:00Z' }),
    pr('repeat', 8, { mergedAt: '2026-12-15T10:00:00Z' }),
  ];
  const github = fakeGithub({ items });
  const report = await run(github, true);
  assert.deepEqual(report.invited, [{ login: 'repeat', pullRequest: 'LibreSign/libresign#8' }]);
  assert.equal(github.writes.length, 2);
});

test('refuses to act on incomplete search results', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10)], incomplete: true });
  await assert.rejects(run(github, true), /Incomplete search results/);
  assert.deepEqual(github.writes, []);
});

test('replay is idempotent: a pending invitation with its welcome is left alone', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10)] });
  await run(github, true);
  const second = await run(github, true);
  assert.equal(second.alreadyMembers, 1);
  assert.equal(github.writes.length, 2);
});

test('a transient welcome failure is retried in the same run', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10)], failComment: 2 });
  const report = await run(github, true);
  assert.deepEqual(report.invited, [{ login: 'new-person', pullRequest: 'LibreSign/libresign#10' }]);
  assert.deepEqual(github.writes.map(({ path }) => path),
    ['/orgs/LibreSign/invitations', '/repos/LibreSign/libresign/issues/10/comments']);
});

test('a welcome that failed after the invitation is posted on a later run without a second invitation', async () => {
  const github = fakeGithub({ items: [pr('new-person', 10)], failComment: 3 });
  await assert.rejects(run(github, true));
  assert.deepEqual(github.writes.map(({ path }) => path), ['/orgs/LibreSign/invitations']);
  const second = await run(github, true);
  assert.deepEqual(second.welcomed, [{ login: 'new-person', pullRequest: 'LibreSign/libresign#10' }]);
  assert.deepEqual(github.writes.map(({ path }) => path),
    ['/orgs/LibreSign/invitations', '/repos/LibreSign/libresign/issues/10/comments']);
});

test('a declined invitation is not renewed for an already welcomed pull request', async () => {
  const github = fakeGithub({ items: [pr('decliner', 10)], comments: welcomeOn('libresign#10') });
  const report = await run(github, true);
  assert.equal(report.alreadyProcessed, 1);
  assert.deepEqual(github.writes, []);
});

test('a declined invitation is renewed after a later merged pull request', async () => {
  const items = [
    pr('decliner', 10, { mergedAt: '2026-12-14T00:00:00Z' }),
    pr('decliner', 11, { mergedAt: '2026-12-16T00:00:00Z' }),
  ];
  const github = fakeGithub({ items, comments: welcomeOn('libresign#10') });
  const report = await run(github, true);
  assert.deepEqual(report.invited, [{ login: 'decliner', pullRequest: 'LibreSign/libresign#11' }]);
});

test('a marker written by a human account does not count as a welcome', async () => {
  const github = fakeGithub({
    items: [pr('new-person', 10)],
    comments: { 'libresign#10': [{ body: WELCOME_MARKER, user: { type: 'User' } }] },
  });
  const report = await run(github);
  assert.equal(report.wouldInvite.length, 1);
});

test('respects the per-run limit', async () => {
  const items = Array.from({ length: 4 }, (_, index) => pr(`person-${index}`, index + 1, { id: index + 1 }));
  const github = fakeGithub({ items });
  const report = await run(github, true, validatePolicy({ ...base, max_invitations_per_run: 2 }));
  assert.equal(report.invited.length, 2);
  assert.equal(report.skippedByLimit, 2);
});

test('searches only public merged pull requests of the organization since the adoption date or lookback', async () => {
  const github = fakeGithub();
  await run(github, false, validatePolicy({ ...base, merged_after: '2026-12-16T00:00:00Z' }));
  assert.match(github.calls[0].query, /org:LibreSign is:pr is:merged is:public merged:>=2026-12-16T00:00:00Z/);
  const older = fakeGithub();
  await run(older);
  assert.match(older.calls[0].query, /merged:>=2026-12-10T12:00:00Z/);
});

test('fails closed on API errors', async () => {
  const fetchImpl = async () => new Response('{}', { status: 500 });
  await assert.rejects(inviteMergedContributors({ policy, token: 'synthetic-token', fetchImpl, now }));
  await assert.rejects(inviteMergedContributors({ policy, token: '', fetchImpl, now }));
});

test('welcome comment mentions only the invited login', () => {
  const body = welcomeComment('someone', policy);
  assert.deepEqual(body.match(/@[A-Za-z0-9-]+/g), ['@someone']);
});
