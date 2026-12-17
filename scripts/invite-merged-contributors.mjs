// SPDX-FileCopyrightText: 2026 LibreSign contributors
// SPDX-License-Identifier: AGPL-3.0-or-later

// Invite human authors of merged pull requests to the organization as plain
// members (no team, no repository permission), as agreed in LibreSign/libresign#8360.
// Dry-run by default: it only reports who would be invited.

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ISO_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const KEYS = ['community_url', 'excluded_logins', 'governance_url', 'lookback_days',
  'max_invitations_per_run', 'merged_after', 'organization', 'schema_version'];

export function validatePolicy(raw, allowedOrganization = 'LibreSign') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      JSON.stringify(Object.keys(raw).sort()) !== JSON.stringify(KEYS) ||
      raw.schema_version !== 1 || raw.organization !== allowedOrganization ||
      typeof raw.merged_after !== 'string' || !ISO_PATTERN.test(raw.merged_after) ||
      !Number.isFinite(Date.parse(raw.merged_after)) ||
      !Number.isInteger(raw.lookback_days) || raw.lookback_days < 1 || raw.lookback_days > 30 ||
      !Number.isInteger(raw.max_invitations_per_run) ||
      raw.max_invitations_per_run < 1 || raw.max_invitations_per_run > 50 ||
      !Array.isArray(raw.excluded_logins) ||
      !raw.excluded_logins.every((login) => typeof login === 'string' && LOGIN_PATTERN.test(login)) ||
      !/^https:\/\/[^\s<>()]+$/.test(raw.governance_url ?? '') ||
      !/^https:\/\/[^\s<>()]+$/.test(raw.community_url ?? '')) {
    throw new Error('Invalid or unexpected member invitation policy');
  }
  return Object.freeze({
    organization: raw.organization,
    mergedAfter: Date.parse(raw.merged_after),
    lookbackDays: raw.lookback_days,
    maxInvitations: raw.max_invitations_per_run,
    excluded: new Set(raw.excluded_logins.map((login) => login.toLowerCase())),
    governanceUrl: raw.governance_url,
    communityUrl: raw.community_url,
  });
}

export function welcomeComment(login, policy) {
  return [
    `Thank you for your contribution, @${login}! 🎉 Your pull request is part of LibreSign now, ` +
      `so we've invited you to join the LibreSign GitHub organization. ` +
      'Check your GitHub notifications or email to accept it. Welcome! 💚',
    '',
    'Membership recognizes your participation in the community. If you would like to grow with us, ' +
      "reviewers' approvals help decide what lands in LibreSign. The whole path " +
      `(contributor → member → reviewer → maintainer) is described here: ${policy.governanceUrl}`,
    '',
    `The community group (${policy.communityUrl}) is always open if you'd like to ask questions or just chat with us.`,
  ].join('\n');
}

function isHuman(user) {
  return user && typeof user.login === 'string' && LOGIN_PATTERN.test(user.login) &&
    user.type === 'User' && Number.isInteger(user.id);
}

export async function inviteMergedContributors({
  policy, token, apply = false, now = Date.now(), fetchImpl = fetch,
  baseUrl = 'https://api.github.com', log = () => {},
}) {
  if (typeof token !== 'string' || token.length < 8 || !/^https:\/\//.test(baseUrl)) {
    throw new Error('Missing member invitation credentials');
  }
  async function api(method, path, body, allow404 = false) {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (allow404 && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API request failed (${method} ${response.status})`);
    return response.status === 204 ? {} : response.json();
  }

  const since = new Date(Math.max(policy.mergedAfter, now - policy.lookbackDays * 86_400_000));
  const sinceText = since.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const org = encodeURIComponent(policy.organization);
  const query = encodeURIComponent(`org:${policy.organization} is:pr is:merged is:public merged:>=${sinceText}`);

  // Oldest merge first, so each person is welcomed on their earliest pull request in the window.
  const candidates = new Map();
  for (let page = 1; page <= 10; page++) {
    const result = await api('GET', `/search/issues?q=${query}&sort=created&order=asc&per_page=100&page=${page}`);
    if (!result || !Array.isArray(result.items)) throw new Error('Unexpected search result');
    for (const item of result.items) {
      const user = item.user;
      if (!isHuman(user) || user.login.endsWith('[bot]')) continue;
      const key = user.login.toLowerCase();
      if (policy.excluded.has(key) || candidates.has(key)) continue;
      const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(item.repository_url ?? '');
      if (!match || match[1] !== policy.organization || !Number.isInteger(item.number)) continue;
      candidates.set(key, { login: user.login, id: user.id, repo: match[2], number: item.number });
    }
    if (result.items.length < 100) break;
  }

  const report = { candidates: candidates.size, alreadyMembers: 0, wouldInvite: [], invited: [], skippedByLimit: 0 };
  for (const candidate of candidates.values()) {
    // Active members and pending invitations both answer 200; only 404 means "not yet invited".
    const membership = await api('GET', `/orgs/${org}/memberships/${encodeURIComponent(candidate.login)}`, null, true);
    if (membership) {
      report.alreadyMembers++;
      continue;
    }
    if (report.wouldInvite.length >= policy.maxInvitations) {
      report.skippedByLimit++;
      continue;
    }
    const ref = `${policy.organization}/${candidate.repo}#${candidate.number}`;
    report.wouldInvite.push({ login: candidate.login, pullRequest: ref });
    log(`${apply ? 'Inviting' : 'Would invite'} ${candidate.login} (${ref})`);
    if (!apply) continue;
    // Plain membership only: never pass team_ids or any other role.
    await api('POST', `/orgs/${org}/invitations`, { invitee_id: candidate.id, role: 'direct_member' });
    await api('POST',
      `/repos/${org}/${encodeURIComponent(candidate.repo)}/issues/${candidate.number}/comments`,
      { body: welcomeComment(candidate.login, policy) });
    report.invited.push({ login: candidate.login, pullRequest: ref });
  }
  return report;
}

async function main() {
  const config = JSON.parse(await readFile(resolve('member-invitations.config.json'), 'utf8'));
  const policy = validatePolicy(config, process.env.MEMBER_INVITE_ORGANIZATION);
  const apply = process.env.MEMBER_INVITE_APPLY === 'true';
  const report = await inviteMergedContributors({
    policy, token: process.env.MEMBER_INVITE_TOKEN, apply,
    log: (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(`Checked ${report.candidates} author(s): ${report.alreadyMembers} already member or invited, ` +
    `${apply ? report.invited.length + ' invited' : report.wouldInvite.length + ' would be invited'}` +
    `${report.skippedByLimit ? `, ${report.skippedByLimit} left for the next run` : ''}.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Member invitation run failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
