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
export const WELCOME_MARKER = '<!-- libresign-member-invitation -->';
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
    '',
    WELCOME_MARKER,
  ].join('\n');
}

function isHuman(user) {
  return user && typeof user.login === 'string' && LOGIN_PATTERN.test(user.login) &&
    user.type === 'User' && Number.isInteger(user.id);
}

export async function inviteMergedContributors({
  policy, token, apply = false, now = Date.now(), fetchImpl = fetch,
  baseUrl = 'https://api.github.com', log = () => {},
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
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

  // Collect every merged pull request in the window. Partial search results are never acted on.
  const pulls = [];
  for (let page = 1; page <= 10; page++) {
    const result = await api('GET', `/search/issues?q=${query}&sort=updated&order=asc&per_page=100&page=${page}`);
    if (!result || !Array.isArray(result.items)) throw new Error('Unexpected search result');
    if (result.incomplete_results !== false) throw new Error('Incomplete search results; nothing was changed');
    for (const item of result.items) {
      const user = item.user;
      if (!isHuman(user) || user.login.endsWith('[bot]')) continue;
      if (policy.excluded.has(user.login.toLowerCase())) continue;
      const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(item.repository_url ?? '');
      const mergedAt = Date.parse(item.pull_request?.merged_at ?? '');
      if (!match || match[1] !== policy.organization || !Number.isInteger(item.number) ||
          !Number.isFinite(mergedAt)) continue;
      pulls.push({ login: user.login, id: user.id, repo: match[2], number: item.number, mergedAt });
    }
    if (result.items.length < 100) break;
    if (page === 10) throw new Error('Too many merged pull requests to review in one run');
  }

  // Group by author, ordered by actual merge time.
  const authors = new Map();
  for (const pull of pulls.sort((a, b) => a.mergedAt - b.mergedAt || a.number - b.number)) {
    const key = pull.login.toLowerCase();
    if (!authors.has(key)) authors.set(key, []);
    authors.get(key).push(pull);
  }

  const welcomed = async (pull) => {
    const path = `/repos/${org}/${encodeURIComponent(pull.repo)}/issues/${pull.number}/comments?per_page=100`;
    const comments = await api('GET', path);
    if (!Array.isArray(comments)) throw new Error('Unexpected comment listing');
    return comments.some((comment) => typeof comment?.body === 'string' &&
      comment.body.includes(WELCOME_MARKER) && comment.user?.type === 'Bot');
  };
  // Retry the welcome right away: once the person accepts the invitation, a later run can no
  // longer tell them apart from members who joined before this automation existed.
  const comment = async (pull) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await api('POST',
          `/repos/${org}/${encodeURIComponent(pull.repo)}/issues/${pull.number}/comments`,
          { body: welcomeComment(pull.login, policy) });
      } catch (error) {
        if (attempt >= 3) throw error;
        await sleep(attempt * 5_000);
      }
    }
  };

  const report = {
    candidates: authors.size, alreadyMembers: 0, alreadyProcessed: 0,
    wouldInvite: [], invited: [], wouldWelcome: [], welcomed: [], skippedByLimit: 0,
  };
  for (const authorPulls of authors.values()) {
    const { login, id } = authorPulls[0];
    // Active members and pending invitations both answer 200; 404 means no current invitation.
    const membership = await api('GET', `/orgs/${org}/memberships/${encodeURIComponent(login)}`, null, true);
    if (membership && membership.state !== 'pending') {
      report.alreadyMembers++;
      continue;
    }
    // Pull requests after the last one already welcomed by this automation.
    let lastWelcomed = -1;
    for (let index = authorPulls.length - 1; index >= 0; index--) {
      if (await welcomed(authorPulls[index])) {
        lastWelcomed = index;
        break;
      }
    }
    if (membership) {
      // Pending invitation: only make sure the welcome was posted (it may have failed after inviting).
      report.alreadyMembers++;
      if (lastWelcomed >= 0) continue;
      const target = authorPulls[0];
      const ref = `${policy.organization}/${target.repo}#${target.number}`;
      report.wouldWelcome.push({ login, pullRequest: ref });
      log(`${apply ? 'Welcoming' : 'Would welcome'} ${login} (${ref})`);
      if (!apply) continue;
      await comment(target);
      report.welcomed.push({ login, pullRequest: ref });
      continue;
    }
    // Not a member and not invited: a declined or expired invitation is renewed only
    // after a pull request merged later than the one already welcomed.
    const target = authorPulls[lastWelcomed + 1];
    if (!target) {
      report.alreadyProcessed++;
      continue;
    }
    if (report.wouldInvite.length >= policy.maxInvitations) {
      report.skippedByLimit++;
      continue;
    }
    const ref = `${policy.organization}/${target.repo}#${target.number}`;
    report.wouldInvite.push({ login, pullRequest: ref });
    log(`${apply ? 'Inviting' : 'Would invite'} ${login} (${ref})`);
    if (!apply) continue;
    // Plain membership only: never pass team_ids or any other role.
    await api('POST', `/orgs/${org}/invitations`, { invitee_id: id, role: 'direct_member' });
    await comment(target);
    report.invited.push({ login, pullRequest: ref });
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
  const invited = apply ? report.invited.length : report.wouldInvite.length;
  const welcomes = apply ? report.welcomed.length : report.wouldWelcome.length;
  process.stdout.write(`Checked ${report.candidates} author(s): ${report.alreadyMembers} already member or invited, ` +
    `${report.alreadyProcessed} already welcomed, ${invited} ${apply ? 'invited' : 'would be invited'}, ` +
    `${welcomes} missing welcome(s) ${apply ? 'posted' : 'to post'}` +
    `${report.skippedByLimit ? `, ${report.skippedByLimit} left for the next run` : ''}.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Member invitation run failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
