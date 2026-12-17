# Inviting contributors as organization members

LibreSign invites the human author of a merged pull request in any public
LibreSign repository to join the GitHub organization as a regular **member**
(LibreSign/libresign#8360). Membership recognizes participation in the
community. It grants no team, no repository write permission and no
CODEOWNERS status: the organization's base repository permission is `none`.
Becoming a reviewer or maintainer is a separate decision described in the
[community governance policy](https://docs.libresign.coop/main/developer_manual/community-governance.html).

## How it works

The `Invite contributors as organization members` workflow runs hourly from
this repository only, so no code repository holds organization credentials.
`scripts/invite-merged-contributors.mjs`:

1. searches public pull requests in the organization merged since the later of
   `merged_after` and `lookback_days` ago;
2. ignores bots, logins listed in `excluded_logins`, people who are already
   members and people with a pending invitation;
3. invites each remaining author as a plain member, at most
   `max_invitations_per_run` per run;
4. comments on that person's earliest merged pull request in the window with a
   welcome message pointing to the governance policy and the community group.

A pending invitation counts as "already invited", so replays do not send a
second invitation or comment. A person who declines or lets the invitation
expire is invited again after a later merged pull request; add them to
`excluded_logins` if they ask not to be invited.

## Modes

- **Report only (default):** manual runs and scheduled runs list who would be
  invited and write nothing.
- **Manual apply:** run the workflow with `apply=true`.
- **Automatic:** set the repository variable `MEMBER_INVITE_AUTO_APPLY=true`
  to let scheduled runs send invitations.

The workflow does nothing until `MEMBER_INVITE_ENABLED=true`.

## Setup

1. Create a dedicated GitHub App owned by LibreSign with only
   **Organization > Members: write** and **Repository > Pull requests: write**
   (Metadata: read is implicit). Install it on all LibreSign repositories so
   it can comment on merged pull requests. Never reuse the ruleset manager or
   advisory App.
2. Create the `member-invitations` environment in this repository, restricted
   to the `main` branch, and store the App client ID in the
   `MEMBER_INVITE_APP_CLIENT_ID` variable and its private key in the
   `MEMBER_INVITE_APP_PRIVATE_KEY` secret.
3. Set `MEMBER_INVITE_ENABLED=true`, run the workflow manually in report mode
   and review the list. Enable `MEMBER_INVITE_AUTO_APPLY` once satisfied.

Revoking the App installation or removing the secret stops all invitations.
