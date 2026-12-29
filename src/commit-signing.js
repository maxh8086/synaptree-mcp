// check_commit_signing: reads recent commit objects of the workspace repository (read-only) and returns checks for the
// agent to run on the USER's machine. The server runs in Docker with the repository read-only and has no gpg, no gh and
// no access to the user's git config, so it never verifies a signature; it only sees whether a signature header is
// present, and which committer email each commit carries. Creating or changing a key, entering a passphrase and
// uploading to GitHub are always the user's own actions: the output only guides.
import { HttpError, meta } from './refresh.js';
import { gitRaw } from './git.js';

export const SIGNING_SCOPE = 'signature header and committer email only; GitHub decides Verified';
const GITHUB_COMMITTER = 'noreply@github.com';
const GIT_TIMEOUT_MS = 30_000;
const UPLOAD_URL = 'https://github.com/settings/gpg/new';

const clip = (text, n = 200) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

async function checkRepo(run, root) {
  if (!root) throw new HttpError(409, 'No workspace root is available for this project', { code: 'workspace_unavailable' });
  const inside = await run(root, ['rev-parse', '--is-inside-work-tree'], { timeout: GIT_TIMEOUT_MS });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') throw new HttpError(400, 'workspace root is not a git repository', { code: 'not_a_repo' });
}

// Signature format from the commit's gpgsig header, or null when the commit carries none.
export function signatureFormat(rawCommit) {
  const head = rawCommit.split(/\r?\n\r?\n/, 1)[0];
  const m = /^gpgsig(?:-sha256)? ([^\n]*(?:\n [^\n]*)*)/m.exec(head);
  if (!m) return null;
  if (/BEGIN SSH SIGNATURE/.test(m[1])) return 'ssh';
  if (/BEGIN SIGNED MESSAGE/.test(m[1])) return 'x509';
  return 'openpgp';
}

// "octo/demo" from an https or ssh GitHub remote url; null for anything else.
export function ownerRepoOf(url) {
  const m = /github\.com[/:]([^/\s:]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function buildChecks({ email, ownerRepo, sha, anyUnsigned }) {
  const user = 'user machine';
  const verify = {
    id: 'github_verification', run_on: user,
    purpose: 'Ask GitHub whether it shows a commit as Verified, and why not.',
    command: `gh api repos/${ownerRepo ?? 'OWNER/REPO'}/commits/${sha} --jq .commit.verification`,
    expect: '"verified": true. Otherwise read "reason": unknown_key = the public key is not uploaded to GitHub, or the key does not list the committer email as a user ID; unverified_email = the email is not a verified address on the account; no_user = the committer email is not linked to any GitHub account; expired_key / not_signing_key = the key cannot sign.',
    if_fail: 'Do the matching step above. Old commits already pushed may stay Unverified; GitHub\'s documentation does not say whether they are re-checked after a key upload, so do not promise it.',
  };
  if (!anyUnsigned) return [verify];
  const exportCmd = /users\.noreply\.github\.com$/i.test(email)
    ? '<GPG> --armor --export-filter "keep-uid=mbox =~ users.noreply" --export <KEYID>'
    : `<GPG> --armor --export-filter "keep-uid=mbox = ${email}" --export <KEYID>`;
  return [
    {
      id: 'signing_config', run_on: user,
      purpose: 'Learn which gpg program and signing settings git uses. <GPG> below means the program printed for gpg.program, or gpg when none is set. On Windows, Git Bash\'s own gpg can have no keys: use the program in gpg.program.',
      command: 'git config --get gpg.program; git config --get gpg.format; git config --get user.signingkey; git config --get commit.gpgsign; git config --get user.email',
      expect: 'gpg.format empty or "openpgp" (an "ssh" value is not covered by this check); user.signingkey set; commit.gpgsign true; user.email equal to the committer email below.',
      if_fail: 'Only the missing settings are fixed, in the enable_signing step.',
    },
    {
      id: 'secret_key', run_on: user,
      purpose: `See whether a secret key exists for ${email}.`,
      command: `<GPG> --list-secret-keys --keyid-format long ${email}`,
      expect: 'A "sec" line, and the same email in a "uid" line.',
      if_fail: 'No key: run create_key. Key without that email: run add_email_uid.',
    },
    {
      id: 'create_key', run_on: user, user_only: true, needed_when: 'secret_key finds no key',
      purpose: 'Create a signing key. The user does this and chooses the passphrase; the agent never types it.',
      command: `<GPG> --full-generate-key   (use the name and email ${email})`,
      expect: 'A new "sec" key listed by secret_key.',
      if_fail: 'Ask the user to read the error aloud; do not retry for them.',
    },
    {
      id: 'key_has_email', run_on: user,
      purpose: `GitHub marks a commit unknown_key unless the key lists the committer email (${email}) as a user ID.`,
      command: '<GPG> --list-keys --keyid-format long <KEYID>',
      expect: `A "uid" line containing ${email}.`,
      if_fail: 'Run add_email_uid.',
    },
    {
      id: 'add_email_uid', run_on: user, user_only: true, needed_when: 'key_has_email does not show the committer email',
      purpose: 'Add the committer email to the key. This changes the key, so the user runs it and types the passphrase.',
      command: `<GPG> --quick-add-uid <KEYID> "Your Name <${email}>"`,
      expect: 'key_has_email now shows the email.',
      if_fail: 'Check that the key id is the right one.',
    },
    {
      id: 'export_public_key', run_on: user,
      purpose: 'Export the PUBLIC key without other addresses (uploaded keys are public, so keep only the committer email).',
      command: exportCmd,
      expect: 'A block starting with -----BEGIN PGP PUBLIC KEY BLOCK-----. Never export or paste the secret key.',
      if_fail: 'Empty output means no user ID matched the filter: check key_has_email.',
    },
    {
      id: 'upload_public_key', run_on: user, user_only: true, needed_when: 'the public key is not yet on the GitHub account',
      purpose: `Upload the exported public key at ${UPLOAD_URL}. This is in the account settings (Settings > SSH and GPG keys), not in repository settings; people look in the wrong place.`,
      command: `Open ${UPLOAD_URL} (account settings, not repository settings), paste the block, save.`,
      expect: 'The key appears in the list with the committer email.',
      if_fail: 'If the email shows as unverified, verify it under account Settings > Emails first.',
    },
    {
      id: 'enable_signing', run_on: user,
      purpose: 'Make git sign new commits with that key. Only set what signing_config showed as missing.',
      command: 'git config --global user.signingkey <KEYID>; git config --global commit.gpgsign true; git config --global user.email <EMAIL>; (Windows, only if gpg.program is not set) git config --global gpg.program "<full path to gpg.exe>"',
      expect: 'A new commit shows a signature: git log -1 --show-signature',
      if_fail: 'A failure to sign usually means the passphrase prompt could not appear (no pinentry) or gpg.program points at a gpg without the key.',
    },
    verify,
  ];
}

export async function checkCommitSigning(ctx, { project, ref = 'HEAD', limit = 20 }, opts = {}) {
  const run = opts.gitRaw ?? gitRaw;
  const root = meta(ctx, project).root ?? null;
  await checkRepo(run, root);
  if (String(ref).startsWith('-')) throw new HttpError(400, `ref ${clip(ref, 80)} must not start with a dash`, { code: 'invalid_ref' });
  const log = await run(root, ['log', '-n', String(limit), '--format=%H%x1f%P%x1f%ce%x1f%s%x1e', `${ref}^{commit}`, '--'], { timeout: GIT_TIMEOUT_MS });
  if (log.code !== 0) throw new HttpError(400, `ref ${clip(ref, 80)} does not name a commit`, { code: 'invalid_ref' });

  const commits = [];
  for (const rec of log.stdout.split('\x1e')) {
    const [sha, parents, email, subject] = rec.replace(/^\n/, '').split('\x1f');
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha ?? '')) continue;
    const obj = await run(root, ['cat-file', 'commit', sha], { timeout: GIT_TIMEOUT_MS });
    const format = obj.code === 0 ? signatureFormat(obj.stdout) : null;
    commits.push({
      sha, subject: clip(subject, 80), committer_email: email, signed: format !== null, format,
      merge: (parents ?? '').trim().split(/\s+/).filter(Boolean).length > 1,
      github_made: String(email).toLowerCase() === GITHUB_COMMITTER,
    });
  }

  const own = commits.filter((c) => !c.github_made);
  const byEmail = new Map();
  for (const c of own) {
    const e = byEmail.get(c.committer_email) ?? { email: c.committer_email, signed: 0, unsigned: 0 };
    e[c.signed ? 'signed' : 'unsigned']++;
    byEmail.set(c.committer_email, e);
  }
  const emails = [...byEmail.values()].sort((a, b) => b.unsigned - a.unsigned || a.email.localeCompare(b.email));
  const summary = {
    total: commits.length,
    signed: commits.filter((c) => c.signed).length,
    unsigned: commits.filter((c) => !c.signed).length,
    github_made: commits.filter((c) => c.github_made).length,
    ssh_signed: commits.filter((c) => c.format === 'ssh').length,
    emails,
  };

  const remote = await run(root, ['remote', 'get-url', 'origin'], { timeout: GIT_TIMEOUT_MS });
  const ownerRepo = remote.code === 0 ? ownerRepoOf(remote.stdout) : null;
  const unsignedOwn = own.filter((c) => !c.signed);
  const target = emails.find((e) => e.unsigned > 0)?.email ?? emails[0]?.email ?? '<EMAIL>';
  const sample = (unsignedOwn[0] ?? own[0] ?? commits[0])?.sha ?? '<SHA>';
  const checks = commits.length ? buildChecks({ email: target, ownerRepo, sha: sample, anyUnsigned: unsignedOwn.length > 0 }) : [];

  return {
    scope: SIGNING_SCOPE,
    ref,
    repo: { owner_repo: ownerRepo },
    summary,
    commits,
    checks,
    guidance: [
      'Guide only: creating or changing a key, entering a passphrase and uploading to GitHub are always the user\'s own actions. Run the read-only checks on the user\'s machine, then show the user only the steps that are missing.',
      'The server cannot run gpg or gh and cannot read the user\'s git config, so every check runs on the user\'s machine. Replace <GPG>, <KEYID> and <EMAIL> with the real values.',
      'Commits made by GitHub itself (merge commits, committer noreply@github.com) are a separate case and are excluded from the per-email counts.',
      'GitHub shows unknown_key when the public key is not uploaded, and also when the key does not list the committer email as a user ID.',
      'GitHub\'s documentation does not say whether old Unverified commits are re-checked after the key is uploaded: do not claim it, and do not suggest rewriting history. Verify with the github_verification check and report what GitHub says.',
      'Vigilant mode does not fix Unverified commits.',
    ],
    not_covered: ['SSH commit signing (gpg.format=ssh) is not covered by these checks; X.509 signing is not covered either.'],
  };
}

// Compact text: scope line with counts, per-email lines, then each check with its command and expectation.
export function renderCommitSigning(o) {
  const s = o.summary;
  const lines = [`# commit signing | ${s.total} commits, ${s.signed} signed, ${s.unsigned} unsigned, ${s.github_made} made by GitHub | ${o.scope}`];
  for (const e of s.emails) lines.push(`EMAIL ${e.email} signed ${e.signed} unsigned ${e.unsigned}`);
  for (const c of o.checks) {
    lines.push(`CHECK ${c.id}${c.user_only ? ' (user only)' : ''}${c.needed_when ? ` [needed when ${c.needed_when}]` : ''}: ${c.purpose}`);
    lines.push(`  run: ${c.command}`);
    lines.push(`  expect: ${c.expect}`);
    lines.push(`  if not: ${c.if_fail}`);
  }
  for (const g of o.guidance) lines.push(`NOTE ${g}`);
  for (const n of o.not_covered) lines.push(`NOT COVERED ${n}`);
  return lines.join('\n');
}
