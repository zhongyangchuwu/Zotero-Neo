import { join } from 'node:path';

import { command, mergeRelease } from './release-metadata.mjs';

function fetchMain() {
  command('git', ['fetch', '--no-tags', 'origin', 'refs/heads/main']);
  return command('git', ['rev-parse', 'FETCH_HEAD']).trim();
}

export function planPromotion(identity, entries, sourceCommit, base = fetchMain()) {
  try {
    command('git', ['merge-base', '--is-ancestor', sourceCommit, base]);
  } catch (cause) {
    throw new Error('tagged source is not reachable from official main', { cause });
  }
  const changes = planFeedChanges(identity, entries, (path) =>
    command('git', ['show', `${base}:${path}`]),
  );
  return { base, changes };
}

export function planFeedChanges(identity, entries, readFeed) {
  const changes = new Map();
  for (const [path, entry] of entries) {
    const feed = JSON.parse(readFeed(path));
    if (mergeRelease(feed, path, identity, entry)) {
      changes.set(path, `${JSON.stringify(feed, null, 2)}\n`);
    }
  }
  return changes;
}

function makeCommit(directory, identity, { base, changes }) {
  // Keep the tagged checkout intact. This index builds a commit from current main,
  // without checking out its source files or changing the ordinary index.
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'feed-index') };
  command('git', ['read-tree', base], { env });
  for (const [path, content] of changes) {
    const blob = command('git', ['hash-object', '-w', '--stdin'], { input: content }).trim();
    command('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
  }
  const tree = command('git', ['write-tree'], { env }).trim();
  return command('git', [
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    `chore(release): update feeds for ${identity.tag}`,
  ]).trim();
}

export function promoteFeeds(directory, identity, entries, sourceCommit, plan, verifyPublic) {
  for (let attempt = 1; ; attempt++) {
    verifyPublic();
    if (!plan.changes.size) return false;
    const commit = makeCommit(directory, identity, plan);
    try {
      command('git', ['push', 'origin', `${commit}:refs/heads/main`]);
      return true;
    } catch (error) {
      if (attempt === 3) throw error;
      const latest = fetchMain();
      if (latest === plan.base) throw error;
      // Only retry when official main advanced. Re-read both target histories;
      // never reuse a stale tree or force an update after a conflicting push.
      command('git', ['merge-base', '--is-ancestor', plan.base, latest]);
      plan = planPromotion(identity, entries, sourceCommit, latest);
    }
  }
}
