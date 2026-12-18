import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FatalError, serializeLock } from '../src/data.ts';
import { FakeGitHub, makeZip, moduleZip, scriptZip, sha256 } from './fake-github.ts';
import { T0, goodContent, makeDataDir, manifestYaml, readLock, readStatus, record, run, setupRepo, withRequest, writeRecord } from './helpers.ts';

const later = (ms: number) => new Date(T0.getTime() + ms);

describe('sync: happy path', () => {
  it('locks content + a new immutable release, writes check runs, health ok', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const zip = moduleZip('demo.mod', 10, '1.0');
    const rel = gh.addRelease(repo, { tag: 'v1.0', zip, commit, annotated: true });
    const dir = await makeDataDir([record('demo.mod', repo)]);

    const { report } = await run(gh, dir);
    const lock = await readLock(dir);
    const m = lock.modules['demo.mod']!;
    expect(m.health).toMatchObject({ status: 'ok', installation: 'present', lastSuccessAt: T0.toISOString(), message: null });
    expect(m.installationId).toBe(601);
    expect(m.content).toMatchObject({ ref: 'main', commit, manifestPath: 'module.yaml' });
    // Manifest, description, icon and the repository image referenced by the description.
    expect(Object.keys(m.content!.files).sort()).toEqual(['README.md', 'assets/icon.png', 'docs/shot.png', 'module.yaml']);
    expect(Object.keys(m.content!.blobs!).sort()).toEqual(['README.md', 'assets/icon.png', 'docs/shot.png', 'module.yaml']);
    expect(m.content!.files['README.md']).toBe(sha256('# Demo\n\n![shot](docs/shot.png)\n'));
    expect(m.maxVersionCode).toBe(10);
    expect(m.maxStableVersionCode).toBe(10);
    expect(m.stable).toMatchObject({ releaseId: rel.id, tag: 'v1.0', tagCommit: commit, version: '1.0', versionCode: 10, immutable: true, prerelease: false });
    expect(m.stable!.asset).toMatchObject({ sha256: sha256(zip), size: zip.length, digest: `sha256:${sha256(zip)}` });
    expect(m.stable!.prop.id).toBe('demo.mod');
    expect(m.releases.map((r) => r.releaseId)).toEqual([rel.id]);
    expect(m.prerelease).toBeNull();
    expect(m.seen[String(rel.id)]).toMatchObject({ ok: true });
    expect(report.changed).toEqual(['demo.mod']);
    expect(report.modules[0]!.releases[0]).toMatchObject({ result: 'accepted', check: 'created' });

    // Check runs: content + release, both success, with the Sync now action.
    expect(gh.checkRuns.map((c) => [c.external_id, c.conclusion])).toEqual([
      [`content:${commit}`, 'success'],
      [`release:${rel.id}`, 'success'],
    ]);
    expect(gh.checkRuns[1]!.head_sha).toBe(commit);
    expect(gh.checkRuns[1]!.actions).toEqual([{ label: 'Sync now', identifier: 'sync', description: 'Re-run sync' }]);

    // Token only sent to api.github.com, never to the asset CDN.
    const cdn = gh.requests.filter((r) => r.url.startsWith('https://objects.githubusercontent.com/'));
    expect(cdn).toHaveLength(1);
    expect(cdn[0]!.auth).toBeNull();
    expect(gh.requests.find((r) => r.url.includes('/releases/assets/'))!.auth).toBe('Bearer tok-601');
  });

  it('second run: nothing changed -> no downloads, no blob reads, no checks, lock and status files unchanged (no heartbeat)', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const before = await readFile(join(dir, 'sources.lock.json'), 'utf8');
    const beforeStatus = await readFile(join(dir, 'status.json'), 'utf8');
    const checks = gh.checkRuns.length;
    gh.requests = [];

    const { report } = await run(gh, dir, {}, later(15 * 60_000));
    // No conditional request: ETags are bound to the (per-run) installation token.
    expect(gh.requests.find((r) => r.url.includes('/releases?'))!.ifNoneMatch).toBeNull();
    expect(report.modules[0]).toMatchObject({ health: 'ok', releasesList: 'fetched', changed: false });
    expect(gh.count((r) => r.url.includes('objects.githubusercontent.com'))).toBe(0);
    expect(gh.count((r) => r.url.includes('/git/blobs/') || r.url.includes('/git/trees/'))).toBe(0); // same commit -> nothing read
    expect(gh.checkRuns.length).toBe(checks);
    expect(report.changed).toEqual([]);
    expect(report.statusChanged).toEqual([]);
    expect(report.lockWritten).toBe(false);

    // Hours later: still nothing to persist (the old 6-hour heartbeat is gone).
    const r3 = await run(gh, dir, {}, later(7 * 3600_000));
    expect(r3.report.changed).toEqual([]);
    expect(await readFile(join(dir, 'sources.lock.json'), 'utf8')).toBe(before);
    expect(await readFile(join(dir, 'status.json'), 'utf8')).toBe(beforeStatus);
    expect((await readLock(dir)).modules['demo.mod']!.health.lastSuccessAt).toBe(T0.toISOString());
  });
});

describe('sync: stars', () => {
  const H = 3600_000;

  it('records stargazers_count from the repository response (no extra request)', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    repo.stars = 42;
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.stars).toEqual({ count: 42, fetchedAt: T0.toISOString(), repositoryId: repo.id, fullName: 'demo/demo.mod', verified: 'self' });
    expect(gh.count((r) => r.url.includes('/stargazers'))).toBe(0);
    expect(gh.count((r) => r.url.endsWith(`/repositories/${repo.id}`))).toBe(1);
  });

  it('a changed count alone is persisted only when the stored one is ≥ 24 h old; same count never commits', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    repo.stars = 10;
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    gh.seedData({ 'modules/demo.mod.yaml': 'x' });
    await run(gh, dir, { mode: 'commit' });
    const head = gh.dataRepo.head;
    const before = await readFile(join(dir, 'sources.lock.json'), 'utf8');
    const beforeStatus = await readFile(join(dir, 'status.json'), 'utf8');
    const checks = gh.checkRuns.length;

    // Same count days later: nothing to persist (fetchedAt is not a heartbeat).
    let r = await run(gh, dir, { mode: 'commit' }, later(72 * H));
    expect(r.report.changed).toEqual([]);
    expect(r.report.commit).toBeNull();

    // Changed within 24 h of the stored value (webhook-triggered runs): not persisted.
    repo.stars = 11;
    r = await run(gh, dir, { mode: 'commit' }, later(23 * H));
    expect(r.report.modules[0]).toMatchObject({ health: 'ok', changed: false });
    expect(r.report.changed).toEqual([]);
    expect(r.report.commit).toBeNull();
    expect(gh.dataRepo.head).toBe(head);
    expect(await readFile(join(dir, 'sources.lock.json'), 'utf8')).toBe(before);

    // ≥ 24 h later and still different: persisted (lock only; status.json, health and Check Runs untouched).
    r = await run(gh, dir, { mode: 'commit' }, later(25 * H));
    expect(r.report.changed).toEqual(['demo.mod']);
    expect(r.report.statusChanged).toEqual([]);
    expect(r.report.commit).not.toBeNull();
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stars).toMatchObject({ count: 11, fetchedAt: later(25 * H).toISOString(), verified: 'self' });
    expect(m.health.lastSuccessAt).toBe(T0.toISOString());
    expect(JSON.parse(gh.dataFile('sources.lock.json')!).modules['demo.mod'].stars.count).toBe(11);
    expect(await readFile(join(dir, 'status.json'), 'utf8')).toBe(beforeStatus);
    expect(gh.checkRuns.length).toBe(checks);
  });

  it('rides along when the lock entry changes anyway, even within 24 h', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    repo.stars = 5;
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    repo.stars = 6;
    gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit });
    const { report } = await run(gh, dir, {}, later(H));
    expect(report.changed).toEqual(['demo.mod']);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v2');
    expect(m.stars).toMatchObject({ count: 6, fetchedAt: later(H).toISOString(), verified: 'self' });
  });

  it('entries without stars (written before stars were tracked) get them on the next run', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    repo.stars = 3;
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const lock = await readLock(dir);
    delete lock.modules['demo.mod']!.stars;
    await writeFile(join(dir, 'sources.lock.json'), serializeLock(lock));
    const { report } = await run(gh, dir, {}, later(H));
    expect(report.changed).toEqual(['demo.mod']);
    expect((await readLock(dir)).modules['demo.mod']!.stars).toMatchObject({ count: 3, fetchedAt: later(H).toISOString(), verified: 'self' });
  });
});

describe('sync: starsRepository (module.yaml)', () => {
  const H = 3600_000;
  /** Bound repo demo/demo.mod (owner 9, 3 stars) whose module.yaml asks for the stars of `starsRepo`. */
  function setup(starsRepo: string) {
    const gh = new FakeGitHub();
    const repo = gh.addRepo({ id: 101, fullName: 'demo/demo.mod', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {}, stars: 3 });
    gh.installations.set(101, 601);
    const commit = gh.commit(repo, { ...goodContent('demo.mod'), 'module.yaml': manifestYaml('demo.mod', `starsRepository: ${starsRepo}\n`) });
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    return { gh, repo, commit };
  }
  const starsRequests = (gh: FakeGitHub) => gh.count((r) => /\/repos\/(demo\/old|demo\/new|other\/popular)$|\/repositories\/(201|202)(\/installation)?$/.test(new URL(r.url).pathname));

  it('same owner: accepted, the other repository\'s count is shown; nothing is written there', async () => {
    const { gh } = setup('demo/old');
    gh.addRepo({ id: 201, fullName: 'demo/old', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {}, stars: 5000 });
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stars).toEqual({ count: 5000, fetchedAt: T0.toISOString(), repositoryId: 201, fullName: 'demo/old', verified: 'owner', requested: 'demo/old' });
    expect(m.health).toMatchObject({ status: 'ok', message: null });
    expect(gh.checkRuns.every((c) => c.repo === 'demo/demo.mod')).toBe(true);
    expect(gh.count((r) => r.url.includes('/repositories/201/installation'))).toBe(0); // same owner: no App lookup
  });

  it('another owner with the KernelSU Modules App installed: accepted (installation = proof of control)', async () => {
    const { gh } = setup('other/popular');
    gh.addRepo({ id: 202, fullName: 'other/popular', ownerId: 77, defaultBranch: 'main', branches: {}, commits: {}, stars: 9000 });
    gh.installations.set(202, 902);
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.stars).toMatchObject({ count: 9000, repositoryId: 202, verified: 'app' });
    expect(gh.checkRuns.every((c) => c.repo === 'demo/demo.mod')).toBe(true);
    expect(gh.requests.some((r) => r.method !== 'GET' && r.url.includes('other/popular'))).toBe(false);
  });

  it('another owner without the App: falls back to the own count with a warning; releases and health unaffected', async () => {
    const { gh, commit } = setup('other/popular');
    gh.addRepo({ id: 202, fullName: 'other/popular', ownerId: 77, defaultBranch: 'main', branches: {}, commits: {}, stars: 9000 });
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stars).toMatchObject({ count: 3, repositoryId: 101, fullName: 'demo/demo.mod', verified: 'self', requested: 'other/popular' });
    expect(m.stars!.problem).toMatch(/not installed/);
    expect(m.stable!.tag).toBe('v1');
    expect(m.health.status).toBe('ok');
    expect(m.health.message).toMatch(/^stars-repo-unverified: starsRepository "other\/popular"/);
    expect((await readStatus(dir)).modules['demo.mod']).toMatchObject({ health: 'ok', message: m.health.message });
    const content = gh.checkRuns.find((c) => c.external_id === `content:${commit}`)!;
    expect(content.conclusion).toBe('success');
    expect(content.output.summary).toContain('stars-repo-unverified');
  });

  it('a private repository is rejected', async () => {
    const { gh } = setup('demo/old');
    gh.addRepo({ id: 201, fullName: 'demo/old', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {}, stars: 5000, private: true });
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.stars).toMatchObject({ count: 3, verified: 'self', problem: 'is private' });
  });

  it('re-verified only when due: not within 24 h; a rename (same id) keeps working; losing the proof falls back', async () => {
    const { gh } = setup('other/popular');
    const pop = gh.addRepo({ id: 202, fullName: 'other/popular', ownerId: 77, defaultBranch: 'main', branches: {}, commits: {}, stars: 9000 });
    gh.installations.set(202, 902);
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);

    // Within 24 h: no lookups at all, nothing persisted.
    gh.requests = [];
    pop.stars = 9100;
    let r = await run(gh, dir, {}, later(5 * H));
    expect(starsRequests(gh)).toBe(0);
    expect(r.report.changed).toEqual([]);

    // Renamed (module.yaml still says other/popular): followed by id, still verified.
    pop.fullName = 'other/popular-renamed';
    gh.renamed.set('other/popular', 202);
    gh.addRepo({ id: 203, fullName: 'other/popular', ownerId: 66, defaultBranch: 'main', branches: {}, commits: {}, stars: 1 }); // squatter at the old name
    r = await run(gh, dir, {}, later(25 * H));
    expect(r.report.changed).toEqual(['demo.mod']);
    expect((await readLock(dir)).modules['demo.mod']!.stars).toMatchObject({ count: 9100, repositoryId: 202, fullName: 'other/popular-renamed', verified: 'app', requested: 'other/popular' });

    // App removed from the stars repository: the next refresh falls back (health stays ok).
    gh.installations.delete(202);
    r = await run(gh, dir, {}, later(50 * H));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stars).toMatchObject({ count: 3, verified: 'self', requested: 'other/popular' });
    expect(m.health.status).toBe('ok');
  });

  it('Sync now re-verifies and persists immediately', async () => {
    const { gh } = setup('other/popular');
    gh.addRepo({ id: 202, fullName: 'other/popular', ownerId: 77, defaultBranch: 'main', branches: {}, commits: {}, stars: 9000 });
    const dir = await makeDataDir([record('demo.mod', { id: 101, fullName: 'demo/demo.mod', ownerId: 9 })]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.stars!.verified).toBe('self');
    gh.installations.set(202, 902); // author installs the App on the stars repository
    await run(gh, dir, {}, later(H));
    expect((await readLock(dir)).modules['demo.mod']!.stars!.verified).toBe('self'); // not due yet
    await run(gh, dir, { module: 'demo.mod' }, later(2 * H));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stars).toMatchObject({ count: 9000, verified: 'app' });
    expect(m.health.message).toBeNull();
  });
});

describe('sync: release rejections', () => {
  it('rejects a non-immutable release and records it as seen (downloaded at most once)', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const rel = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit, immutable: false });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable).toBeNull();
    expect(m.seen[String(rel.id)]).toMatchObject({ ok: false, code: 'release-not-immutable' });
    expect(m.health.status).toBe('ok'); // author-side release problems don't make the module stale
    expect(report.modules[0]!.releases[0]!.result).toBe('rejected');
    const check = gh.checkRuns.find((c) => c.external_id === `release:${rel.id}`)!;
    expect(check.conclusion).toBe('failure');
    expect(check.output.summary).toContain('https://developers.kernelsu.org/docs/checks#release-not-immutable');
    expect(gh.downloads.size).toBe(0);

    // A new, unrelated release changes the ETag; the rejected one is not re-examined.
    gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit });
    const r2 = await run(gh, dir, {}, later(60_000));
    expect(r2.report.modules[0]!.releases.map((r) => r.tag)).toEqual(['v2']);
    expect((await readLock(dir)).modules['demo.mod']!.stable!.tag).toBe('v2');
  });

  it('rejects a digest mismatch', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const rel = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit, digest: `sha256:${'0'.repeat(64)}` });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable).toBeNull();
    expect(m.seen[String(rel.id)]).toMatchObject({ ok: false, code: 'asset-digest-mismatch' });
  });

  it('accepts a release without a digest (sha256 computed locally)', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const zip = moduleZip('demo.mod', 3);
    gh.addRelease(repo, { tag: 'v3', zip, commit, digest: null });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.asset).toMatchObject({ sha256: sha256(zip), digest: null });
  });

  it('applies versionCode rules: older rejected, same ignored, newer accepted', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v5', zip: moduleZip('demo.mod', 5), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);

    const older = gh.addRelease(repo, { tag: 'v4-late', zip: moduleZip('demo.mod', 4), commit });
    const same = gh.addRelease(repo, { tag: 'v5-again', zip: moduleZip('demo.mod', 5), commit });
    const newer = gh.addRelease(repo, { tag: 'v6', zip: moduleZip('demo.mod', 6), commit });
    const { report } = await run(gh, dir, {}, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(report.modules[0]!.releases.map((r) => [r.tag, r.result])).toEqual([
      ['v4-late', 'rejected'],
      ['v5-again', 'same'],
      ['v6', 'accepted'],
    ]);
    expect(m.seen[String(older.id)]).toMatchObject({ ok: false, code: 'version-not-newer' });
    expect(m.seen[String(same.id)]).toMatchObject({ ok: true });
    expect(m.seen[String(newer.id)]).toMatchObject({ ok: true });
    expect(m.stable!.tag).toBe('v6');
    expect(m.releases.map((r) => r.versionCode)).toEqual([6, 5]);
    expect(gh.checkRuns.find((c) => c.external_id === `release:${older.id}`)!.output.summary).toContain('#version-not-newer');
  });

  it('ignores prereleases that are not newer (neutral check, not listed) — issue #4', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v5', zip: moduleZip('demo.mod', 5), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);

    const canary = gh.addRelease(repo, { tag: 'v5-canary', zip: moduleZip('demo.mod', 5, 'canary'), commit, prerelease: true });
    const older = gh.addRelease(repo, { tag: 'v4-canary', zip: moduleZip('demo.mod', 4), commit, prerelease: true });
    const { report } = await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(report.modules[0]!.releases.map((r) => [r.tag, r.result])).toEqual([
      ['v5-canary', 'ignored'],
      ['v4-canary', 'ignored'],
    ]);
    for (const r of [canary, older]) {
      expect(m.seen[String(r.id)]).toMatchObject({ ok: false, ignored: true, code: 'version-not-newer' });
      const check = gh.checkRuns.find((c) => c.external_id === `release:${r.id}`)!;
      expect(check.conclusion).toBe('neutral');
      expect(check.output.summary).toContain('### Warnings');
    }
    expect([m.stable!.tag, m.prerelease, m.releases.map((r) => r.tag), m.maxVersionCode]).toEqual(['v5', null, ['v5'], 5]);
    expect(m.health.status).toBe('ok');

    // Sync now re-reports the newest (ignored) release as neutral, not as a failure.
    await run(gh, dir, { module: 'demo.mod' }, later(90_000));
    const re = gh.checkRuns.filter((c) => c.external_id === `release:${older.id}`).at(-1)!;
    expect([re.conclusion, re.output.title]).toEqual(['neutral', 'Prerelease ignored']);

    // A final release with a not-newer versionCode is still an error.
    const stale = gh.addRelease(repo, { tag: 'v4b', zip: moduleZip('demo.mod', 4, 'b'), commit });
    await run(gh, dir, {}, later(120_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.seen[String(stale.id)]).toMatchObject({ ok: false, code: 'version-not-newer' });
    expect(m.seen[String(stale.id)]!.ignored).toBeUndefined();
    expect(gh.checkRuns.find((c) => c.external_id === `release:${stale.id}`)!.conclusion).toBe('failure');
  });

  it('rejects a module.prop id mismatch and a release with two zips', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const a = gh.addRelease(repo, { tag: 'v2', zip: moduleZip('other.mod', 2), commit });
    const b = gh.addRelease(repo, {
      tag: 'v3',
      zip: moduleZip('demo.mod', 3),
      commit,
      extraAssets: [{ id: 99999, name: 'extra.zip', size: 10, browser_download_url: `https://github.com/${repo.fullName}/releases/download/v3/extra.zip`, state: 'uploaded' }],
    });
    await run(gh, dir, {}, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.seen[String(a.id)]).toMatchObject({ ok: false, code: 'prop-id-mismatch' });
    expect(m.seen[String(b.id)]).toMatchObject({ ok: false, code: 'asset-multiple' });
    expect(m.stable!.tag).toBe('v1');
  });

  // Audit B8: module.yaml metamodule vs module.prop metamodule (ksud is_metamodule semantics).
  it.each([
    ['module.prop says metamodule, module.yaml does not', '', 'metamodule= TRUE \n', /module\.yaml has metamodule: false/],
    ['module.yaml says metamodule, module.prop does not', 'metamodule: true\n', 'metamodule=yes\n', /does not set metamodule=1 or true/],
  ])('warns when %s', async (_l, yamlExtra, propExtra, msg) => {
    const gh = new FakeGitHub();
    const repo = gh.addRepo({ id: 101, fullName: 'demo/demo.mod', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {} });
    gh.installations.set(101, 601);
    const commit = gh.commit(repo, { ...goodContent('demo.mod'), 'module.yaml': manifestYaml('demo.mod', yamlExtra) });
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1, 'v1', propExtra), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir);
    const out = report.modules[0]!.releases[0]!;
    expect(out.result).toBe('accepted');
    expect(out.issues).toMatchObject([{ code: 'manifest-metamodule-mismatch', severity: 'warning', message: expect.stringMatching(msg) }]);
    const check = gh.checkRuns.find((c) => c.external_id.startsWith('release:'))!;
    expect(check.conclusion).toBe('success');
    expect(check.output.summary).toContain('manifest-metamodule-mismatch');
  });

  it('no metamodule warning when both agree', async () => {
    const gh = new FakeGitHub();
    const repo = gh.addRepo({ id: 101, fullName: 'demo/demo.mod', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {} });
    gh.installations.set(101, 601);
    const commit = gh.commit(repo, { ...goodContent('demo.mod'), 'module.yaml': manifestYaml('demo.mod', 'metamodule: true\n') });
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1, 'v1', 'metamodule=1\n'), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir);
    expect(report.modules[0]!.releases[0]).toMatchObject({ result: 'accepted', issues: [] });
  });

  // Script entries: module.yaml kind vs module.prop oneshot (same reading as metamodule) + the script ZIP rules.
  const kindRun = async (yamlExtra: string, zip: Uint8Array) => {
    const gh = new FakeGitHub();
    const repo = gh.addRepo({ id: 101, fullName: 'demo/demo.mod', ownerId: 9, defaultBranch: 'main', branches: {}, commits: {} });
    gh.installations.set(101, 601);
    const commit = gh.commit(repo, { ...goodContent('demo.mod'), 'module.yaml': manifestYaml('demo.mod', yamlExtra) });
    const rel = gh.addRelease(repo, { tag: 'v1', zip, commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir);
    return { gh, rel, dir, out: report.modules[0]!.releases[0]! };
  };

  it('accepts a script entry with params.json', async () => {
    const params = JSON.stringify({ schemaVersion: 1, params: [{ key: 'MODE', type: 'enum', label: 'Mode', options: [{ value: 'a' }, { value: 'b' }] }] });
    const { out, dir } = await kindRun('kind: script\n', scriptZip('demo.mod', 1, { 'params.json': params }, 'oneshot= TRUE \n'));
    expect(out).toMatchObject({ result: 'accepted', issues: [] });
    expect((await readLock(dir)).modules['demo.mod']!.stable).toMatchObject({ tag: 'v1', prop: { oneshot: 'TRUE ' } });
  });

  it.each([
    ['module.prop says oneshot, module.yaml does not', '', scriptZip('demo.mod', 1), /module\.yaml has kind: module/],
    ['module.yaml says script, module.prop does not', 'kind: script\n', scriptZip('demo.mod', 1, {}, 'oneshot=yes\n'), /does not set oneshot=1 or true/],
  ])('rejects when %s (manifest-kind-mismatch)', async (_l, yamlExtra, zip, msg) => {
    const { out, gh, rel, dir } = await kindRun(yamlExtra, zip);
    expect(out.result).toBe('rejected');
    expect(out.issues).toContainEqual(expect.objectContaining({ code: 'manifest-kind-mismatch', severity: 'error', message: expect.stringMatching(msg) }));
    expect((await readLock(dir)).modules['demo.mod']!.seen[String(rel.id)]).toMatchObject({ ok: false, code: 'manifest-kind-mismatch' });
    const check = gh.checkRuns.find((c) => c.external_id.startsWith('release:'))!;
    expect(check.conclusion).toBe('failure');
    expect(check.output.summary).toContain('manifest-kind-mismatch');
  });

  it.each([
    ['script-missing-action', scriptZip('demo.mod', 1, { 'action.sh': null, 'bin/action.sh': 'x' })],
    ['script-forbidden-file', scriptZip('demo.mod', 1, { 'service.sh': 'x', 'system/bin/x': 'y' })],
    ['script-metamodule', scriptZip('demo.mod', 1, {}, 'oneshot=1\nmetamodule=1\n')],
    ['script-params-invalid', scriptZip('demo.mod', 1, { 'params.json': '{"schemaVersion":1,"params":[{"key":"x","type":"bool","label":"x"}]}' })],
  ])('rejects a script release with %s', async (code, zip) => {
    const { out } = await kindRun('kind: script\n', zip);
    expect(out.result).toBe('rejected');
    expect(out.issues.map((i) => i.code)).toContain(code);
  });

  it('warns about params.json in a regular module (params-ignored)', async () => {
    const prop = 'id=demo.mod\nname=Demo\nversion=v1\nversionCode=1\nauthor=Demo Author\ndescription=Demo module\n';
    const { out } = await kindRun('', makeZip([{ name: 'module.prop', data: prop }, { name: 'params.json', data: '{' }]));
    expect(out).toMatchObject({ result: 'accepted', issues: [{ code: 'params-ignored', severity: 'warning' }] });
  });

  it('validates the kind of an open request (submit)', async () => {
    const gh = new FakeGitHub();
    const p = setupRepo(gh, 'pend.mod', 202);
    gh.addRelease(p.repo, { tag: 'v1', zip: scriptZip('pend.mod', 1), commit: p.commit });
    const dir = await makeDataDir([record('pend.mod', p.repo, 'pending')]);
    const r = await run(gh, dir);
    expect(r.report.requests).toMatchObject([{ id: 'pend.mod', kind: 'submit', ok: false }]);
    expect((await readStatus(dir)).modules['pend.mod']!.request).toMatchObject({ ok: false, issues: [{ code: 'manifest-kind-mismatch', severity: 'error' }] });
  });

  it('enforces the download size cap before downloading', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const rel = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    rel.assets[0]!.size = 200 * 1024 * 1024;
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.seen[String(rel.id)]).toMatchObject({ ok: false, code: 'zip-too-large' });
    expect(gh.downloads.size).toBe(0);
  });

  it('retries transient download failures on the next run without recording them', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const rel = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    gh.failingAssets.add(rel.assets[0]!.id);
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const r1 = await run(gh, dir);
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(r1.report.modules[0]!.releases[0]!.result).toBe('retry');
    expect(m.seen[String(rel.id)]).toBeUndefined();
    expect(m.health.status).toBe('error'); // never succeeded yet

    gh.failingAssets.clear();
    await run(gh, dir, {}, later(60_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v1');
    expect(m.health.status).toBe('ok');
  });
});

describe('sync: mutable fields and channels', () => {
  it('refreshes name/body/prerelease and recomputes stable/prerelease', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const r1 = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const r2 = gh.addRelease(repo, { tag: 'v2-beta', zip: moduleZip('demo.mod', 2), commit, prerelease: true });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v1');
    expect(m.prerelease!.tag).toBe('v2-beta');

    // Author promotes the beta and edits the notes of v1.
    r2.prerelease = false;
    r1.body = 'edited notes';
    r1.name = 'Renamed';
    await run(gh, dir, {}, later(60_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v2-beta');
    expect(m.prerelease).toBeNull();
    expect(m.releases.find((r) => r.tag === 'v1')).toMatchObject({ body: 'edited notes', name: 'Renamed' });
    expect(gh.downloads.size).toBe(2); // nothing re-downloaded
  });

  it('drops deleted releases; deleting the stable one falls back to the newest older locked release', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit });
    await run(gh, dir, {}, later(30_000));
    expect((await readLock(dir)).modules['demo.mod']!.stable!.tag).toBe('v2');

    repo.releases.shift(); // delete v2 (the stable release)
    await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v1'); // still listed, with the older release
    expect(m.releases.map((r) => r.tag)).toEqual(['v1']);
    expect([m.maxVersionCode, m.maxStableVersionCode]).toEqual([2, 2]);
    expect(m.health.status).toBe('ok');
    expect(m.health.message).toMatch(/^stable-fallback: .* listing the older v1 \(versionCode 1\) until a release with a versionCode above 2/);
    expect((await readStatus(dir)).modules['demo.mod']).toMatchObject({ stable: { tag: 'v1', versionCode: 1 }, maxVersionCode: 2 });

    // Re-using the deleted versionCode is rejected; a higher one becomes stable again.
    const reuse = gh.addRelease(repo, { tag: 'v2b', zip: moduleZip('demo.mod', 2, 'other build'), commit });
    await run(gh, dir, {}, later(90_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.seen[String(reuse.id)]).toMatchObject({ ok: false, code: 'version-not-newer' });
    expect(m.stable!.tag).toBe('v1');
    gh.addRelease(repo, { tag: 'v3', zip: moduleZip('demo.mod', 3), commit });
    await run(gh, dir, {}, later(120_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v3');
    expect(m.health.message).toBeNull();
  });

  it('hidden only when no non-prerelease release is left; demoting the stable one makes it the prerelease', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const v2 = gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit });
    await run(gh, dir, {}, later(30_000));

    v2.prerelease = true; // demoted
    await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable!.tag, m.prerelease!.tag]).toEqual(['v1', 'v2']);
    expect(m.health.message).toMatch(/^stable-fallback:/);

    repo.releases.length = 0; // everything deleted
    await run(gh, dir, {}, later(90_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable, m.prerelease, m.releases]).toEqual([null, null, []]);
    expect([m.maxVersionCode, m.maxStableVersionCode]).toEqual([2, 2]);
    expect(m.health.message).toMatch(/^stable-unavailable: .* no older release is left/);
  });

  it('tracks stable independently, including multiple releases after a newer CI build', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v5', zip: moduleZip('demo.mod', 5), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    gh.addRelease(repo, { tag: 'ci', zip: moduleZip('demo.mod', 7, 'beta'), commit, prerelease: true });
    gh.addRelease(repo, { tag: 'v6', zip: moduleZip('demo.mod', 6), commit });
    const old = gh.addRelease(repo, { tag: 'late', zip: moduleZip('demo.mod', 5), commit });
    await run(gh, dir, {}, later(30_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable!.tag, m.prerelease!.tag, m.maxVersionCode, m.maxStableVersionCode]).toEqual(['v6', 'ci', 7, 6]);
    expect(m.seen[String(old.id)]?.code).toBe('version-not-newer');
    gh.addRelease(repo, { tag: 'v7', zip: moduleZip('demo.mod', 7), commit });
    await run(gh, dir, {}, later(60_000));
    expect((await readLock(dir)).modules['demo.mod']).toMatchObject({ stable: { tag: 'v7' }, prerelease: null, maxStableVersionCode: 7 });
  });

  it('repairs a previously rejected stable on forced sync after a same-code CI build', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'ci-7982', zip: moduleZip('demo.mod', 7982, '2.2.2'), commit, prerelease: true });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const stable = gh.addRelease(repo, { tag: 'v2.2.3', zip: moduleZip('demo.mod', 7982, '2.2.3'), commit });
    const lock = await readLock(dir);
    lock.modules['demo.mod']!.seen[String(stable.id)] = { checkedAt: T0.toISOString(), ok: false, code: 'version-not-newer' };
    await writeFile(join(dir, 'sources.lock.json'), serializeLock(lock));
    await run(gh, dir, { module: 'demo.mod' }, later(60_000));
    expect((await readLock(dir)).modules['demo.mod']).toMatchObject({ stable: { tag: 'v2.2.3' }, prerelease: null, maxStableVersionCode: 7982 });
  });
});

describe('sync: releases list reads never unpublish (issue #1)', () => {
  const listPath = /^\/repositories\/\d+\/releases$/;
  const lockedTags = (m: { releases: { tag: string }[] }) => m.releases.map((r) => r.tag);

  async function listed() {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    const v1 = gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const v2 = gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit });
    await run(gh, dir, {}, later(10_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable!.tag, lockedTags(m)]).toEqual(['v2', ['v2', 'v1']]);
    return { gh, repo, commit, v1, v2, dir };
  }

  it.each([
    ['an empty body', ''],
    ['a JSON object', '{"message":"weird"}'],
    ['a non-JSON body', '<html>oops</html>'],
  ])('a 200 releases list with %s fails the read and keeps the lock', async (_label, raw) => {
    const { gh, dir } = await listed();
    const before = (await readLock(dir)).modules['demo.mod']!;
    gh.failures.push({ method: 'GET', match: listPath, status: 200, raw });
    const { report } = await run(gh, dir, {}, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(report.modules[0]).toMatchObject({ releasesList: 'failed', health: 'stale' });
    expect(m.health.message).toMatch(/^github-unavailable: malformed GitHub response while listing releases/);
    expect([m.stable, m.releases]).toEqual([before.stable, before.releases]);
  });

  it('a 200 empty list does not delete releases that still exist; the lookup by id decides', async () => {
    const { gh, v1, v2, dir } = await listed();
    gh.failures.push({ method: 'GET', match: listPath, status: 200, body: [], times: 1 });
    const { report } = await run(gh, dir, {}, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable!.tag, lockedTags(m), m.health.message]).toEqual(['v2', ['v2', 'v1'], null]);
    expect(report.modules[0]!.releasesListInfo).toMatchObject({ status: 200, count: 0 });
    expect(report.modules[0]!.missingReleases).toEqual([
      { releaseId: v2.id, tag: 'v2', result: 'present' },
      { releaseId: v1.id, tag: 'v1', result: 'present' },
    ]);
    expect(report.changed).toEqual([]);
  });

  it('a short list still refreshes mutable fields from the lookup (a release turned into a draft is dropped)', async () => {
    const { gh, repo, v2, dir } = await listed();
    v2.name = 'Renamed';
    gh.failures.push({ method: 'GET', match: listPath, status: 200, body: [], times: 1 });
    await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable).toMatchObject({ tag: 'v2', name: 'Renamed' });
    repo.releases.find((r) => r.id === v2.id)!.draft = true;
    gh.failures.push({ method: 'GET', match: listPath, status: 200, body: [], times: 1 });
    await run(gh, dir, {}, later(90_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v1');
    expect(lockedTags(m)).toEqual(['v1']);
  });

  it('a failing lookup keeps the release and retries; a 404 deletes it', async () => {
    const { gh, repo, v2, dir } = await listed();
    repo.releases.shift(); // v2 really deleted
    gh.failures.push({ method: 'GET', match: /^\/repositories\/\d+\/releases\/\d+$/, status: 502, times: 3 });
    const { report } = await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(report.modules[0]!.missingReleases).toEqual([{ releaseId: v2.id, tag: 'v2', result: 'unknown' }]);
    expect(m.stable!.tag).toBe('v2');
    expect(m.health).toMatchObject({ status: 'stale', message: expect.stringMatching(/^release-retry: could not confirm/) });
    await run(gh, dir, {}, later(90_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v1');
    expect(m.health.message).toMatch(/^stable-fallback:/);
  });

  it('a 304 never deletes anything', async () => {
    const { gh, dir } = await listed();
    gh.failures.push({ method: 'GET', match: listPath, status: 304, raw: '', times: 1 });
    const { report } = await run(gh, dir, {}, later(60_000));
    // Without If-None-Match the client treats 304 as an error (it is not 2xx): the read fails, nothing changes.
    expect(report.modules[0]!.releasesList).toBe('failed');
    expect((await readLock(dir)).modules['demo.mod']!.stable!.tag).toBe('v2');
  });

  it('Sync now restores previously accepted releases dropped from the lock, without a new versionCode', async () => {
    const { gh, v1, v2, dir } = await listed();
    // The state left behind by the bad sync: releases emptied, stable null, marks and seen kept.
    const lock = await readLock(dir);
    const before = structuredClone(lock.modules['demo.mod']!);
    Object.assign(lock.modules['demo.mod']!, { stable: null, prerelease: null, releases: [] });
    await writeFile(join(dir, 'sources.lock.json'), serializeLock(lock));

    await run(gh, dir, {}, later(60_000)); // a plain run does not re-examine seen releases
    expect((await readLock(dir)).modules['demo.mod']!.stable).toBeNull();

    const downloads = gh.downloads.size;
    const { report } = await run(gh, dir, { module: 'demo.mod' }, later(90_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect([m.stable!.tag, lockedTags(m), m.maxVersionCode, m.maxStableVersionCode, m.health.message]).toEqual(['v2', ['v2', 'v1'], 2, 2, null]);
    expect(m.stable).toEqual(before.stable);
    expect(m.releases).toEqual(before.releases);
    expect(m.seen[String(v1.id)]).toMatchObject({ ok: true });
    expect(report.modules[0]!.releases.map((r) => [r.tag, r.result])).toEqual([
      ['v1', 'accepted'],
      ['v2', 'accepted'],
    ]);
    expect(gh.checkRuns.filter((c) => c.external_id === `release:${v2.id}`).at(-1)!.output.title).toBe('v2 (2) restored');
    expect(gh.downloads.size).toBe(downloads); // same asset ids, downloaded again
    expect(gh.downloads.get(v2.assets[0]!.id)).toBe(2);
  });

  it('restore keeps the recorded result when re-validation fails, and ignores releases older than the locked ones', async () => {
    const { gh, repo, v2, dir } = await listed();
    const lock = await readLock(dir);
    const ml = lock.modules['demo.mod']!;
    // Only v2 dropped; v1 (older) still locked -> v2 is newer than everything locked and qualifies.
    Object.assign(ml, { stable: null, releases: ml.releases.filter((r) => r.tag === 'v1') });
    await writeFile(join(dir, 'sources.lock.json'), serializeLock(lock));
    repo.assetBytes.set(v2.assets[0]!.id, moduleZip('demo.mod', 2, 'tampered')); // digest no longer matches
    const { report } = await run(gh, dir, { module: 'demo.mod' }, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(report.modules[0]!.releases.map((r) => [r.tag, r.result])).toEqual([['v2', 'rejected']]);
    expect(m.seen[String(v2.id)]).toMatchObject({ ok: true });
    expect([m.stable!.tag, lockedTags(m)]).toEqual(['v1', ['v1']]); // falls back, v2 stays out
  });
});

describe('sync: installation and content failures', () => {
  it('missing installation keeps the last lock and marks it stale', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);
    const before = (await readLock(dir)).modules['demo.mod']!;

    gh.installations.delete(repo.id);
    const { report } = await run(gh, dir, {}, later(60_000));
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.health).toMatchObject({ status: 'stale', installation: 'missing', lastSuccessAt: T0.toISOString() });
    expect(m.installationId).toBeNull();
    expect(m.stable).toEqual(before.stable);
    expect(m.content).toEqual(before.content);
    expect(report.modules[0]).toMatchObject({ health: 'stale', installation: 'missing', changed: true });

    gh.installations.set(repo.id, 777);
    await run(gh, dir, {}, later(120_000));
    expect((await readLock(dir)).modules['demo.mod']!.health).toMatchObject({ status: 'ok', installation: 'present' });
  });

  it('content failure keeps previous good content (stale) and checks the bad commit once', async () => {
    const gh = new FakeGitHub();
    const { repo, commit: good } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit: good });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await run(gh, dir);

    const bad = gh.commit(repo, { ...goodContent('demo.mod'), 'README.md': undefined as never, 'module.yaml': manifestYaml('demo.mod') });
    delete repo.commits[bad]!['README.md'];
    const r = await run(gh, dir, {}, later(60_000));
    let m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.content!.commit).toBe(good);
    expect(m.health.status).toBe('stale');
    expect(m.health.message).toContain('manifest-path-missing');
    expect(m.stable!.tag).toBe('v1');
    expect(r.report.modules[0]!.content).toMatchObject({ commit: bad, ok: false, check: 'created' });
    const runs = gh.checkRuns.filter((c) => c.external_id === `content:${bad}`);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.conclusion).toBe('failure');
    expect(runs[0]!.output.summary).toContain('#manifest-path-missing');

    // Same bad commit on the next run: no duplicate check run.
    const r2 = await run(gh, dir, {}, later(120_000));
    expect(r2.report.modules[0]!.content!.check).toBe('exists');
    expect(gh.checkRuns.filter((c) => c.external_id === `content:${bad}`)).toHaveLength(1);

    // New releases still use the last valid manifest.
    gh.addRelease(repo, { tag: 'v2', zip: moduleZip('demo.mod', 2), commit: bad });
    await run(gh, dir, {}, later(180_000));
    m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.stable!.tag).toBe('v2');
    expect(m.health.status).toBe('stale');
  });

  it('rejects a manifest whose id differs from the record', async () => {
    const gh = new FakeGitHub();
    const { repo } = setupRepo(gh, 'demo.mod');
    gh.commit(repo, { ...goodContent('demo.mod'), 'module.yaml': manifestYaml('other.mod') });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir);
    const m = (await readLock(dir)).modules['demo.mod']!;
    expect(m.content).toBeNull();
    expect(m.health.status).toBe('error');
    expect(report.modules[0]!.content!.issues.map((i) => i.code)).toContain('manifest-id-mismatch');
  });

  it('owner change freezes the module', async () => {
    const gh = new FakeGitHub();
    const { repo } = setupRepo(gh, 'demo.mod');
    repo.ownerId = 12345;
    const dir = await makeDataDir([record('demo.mod', { ...repo, ownerId: 9 })]);
    await run(gh, dir);
    expect((await readLock(dir)).modules['demo.mod']!.health.message).toContain('owner-changed');
  });
});

describe('sync: data dir handling', () => {
  it('skips broken records; pending records get no lock entry but a validated request in status.json', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const p = setupRepo(gh, 'pend.mod', 202);
    const old = gh.addRelease(p.repo, { tag: 'v0', zip: moduleZip('pend.mod', 1), commit: p.commit, immutable: false, publishedAt: '2026-01-01T00:00:00Z' });
    const pr = gh.addRelease(p.repo, { tag: 'v1', zip: moduleZip('pend.mod', 2), commit: p.commit });
    const dir = await makeDataDir([record('demo.mod', repo), record('pend.mod', p.repo, 'pending')]);
    await writeFile(join(dir, 'modules', 'broken.yaml'), 'id: broken\nstatus: nope\n');
    await writeFile(join(dir, 'modules', 'bad-yaml.yaml'), 'id: [\n');

    const r1 = await run(gh, dir);
    expect(r1.report.invalidRecords.map((r) => r.file).sort()).toEqual(['modules/bad-yaml.yaml', 'modules/broken.yaml']);
    expect(r1.report.modules.map((m) => m.id)).toEqual(['demo.mod']);
    expect(r1.report.requests).toMatchObject([{ id: 'pend.mod', kind: 'submit', ok: true, revalidated: true }]);
    expect((await readLock(dir)).modules['pend.mod']).toBeUndefined();
    const st = (await readStatus(dir)).modules['pend.mod']!;
    expect(st).toMatchObject({ repositoryId: 202, fullName: 'demo/pend.mod', health: 'ok', installation: 'present', lastSuccessAt: null, stable: null, contentCommit: p.commit });
    expect(st.request).toMatchObject({ submissionId: 'abcdefghij', repositoryId: 202, ok: true, latestTag: 'v1', issues: [], checkedAt: T0.toISOString(), releaseId: pr.id });
    // Check Runs on the requested repository: content + the release that would become stable (not the old one).
    expect(gh.checkRuns.filter((c) => c.repo === 'demo/pend.mod').map((c) => [c.external_id, c.conclusion])).toEqual([
      [`content:${p.commit}`, 'success'],
      [`release:${pr.id}`, 'success'],
    ]);
    expect(gh.checkRuns.find((c) => c.external_id === `release:${old.id}`)).toBeUndefined();

    // Unchanged: deduped (no download, no checks, status file untouched).
    const downloads = gh.downloads.size;
    const checks = gh.checkRuns.length;
    const r2 = await run(gh, dir, {}, later(60_000));
    expect(r2.report.requests[0]!.revalidated).toBe(false);
    expect(r2.report.statusChanged).toEqual([]);
    expect([gh.downloads.size, gh.checkRuns.length]).toEqual([downloads, checks]);

    // Sync now (--module): forced re-check with fresh Check Runs; same result keeps checkedAt.
    const r3 = await run(gh, dir, { module: 'pend.mod' }, later(120_000));
    expect(r3.report.requests[0]!.revalidated).toBe(true);
    expect(gh.checkRuns.length).toBe(checks + 2);
    expect((await readStatus(dir)).modules['pend.mod']!.request!.checkedAt).toBe(T0.toISOString());

    // A new commit that breaks module.yaml -> request not ok, status changes.
    gh.commit(p.repo, { ...goodContent('pend.mod'), 'module.yaml': 'schemaVersion: 1\nid: pend.mod\n' });
    const r4 = await run(gh, dir, {}, later(180_000));
    expect(r4.report.statusChanged).toEqual(['pend.mod']);
    const st4 = (await readStatus(dir)).modules['pend.mod']!;
    expect(st4).toMatchObject({ health: 'error', request: { ok: false, checkedAt: later(180_000).toISOString() } });
    expect(st4.request!.issues.map((i) => i.code)).toContain('manifest-schema');
  });

  it('fails globally on a bad policy', async () => {
    const gh = new FakeGitHub();
    const dir = await makeDataDir([], { 'policy.yaml': 'schemaVersion: 2\n' });
    await expect(run(gh, dir)).rejects.toBeInstanceOf(FatalError);
  });

  it('fails globally on an auth failure', async () => {
    const gh = new FakeGitHub();
    const { repo } = setupRepo(gh, 'demo.mod');
    gh.tokenStatus = 401;
    const dir = await makeDataDir([record('demo.mod', repo)]);
    await expect(run(gh, dir)).rejects.toBeInstanceOf(FatalError);
  });

  it('dry-run creates no check runs and writes no lock', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);
    const { report } = await run(gh, dir, { mode: 'dry-run' });
    expect(gh.checkRuns).toHaveLength(0);
    expect(report.lockWritten).toBe(false);
    expect(report.modules[0]!.stable).toEqual({ tag: 'v1', versionCode: 1 });
    await expect(readFile(join(dir, 'sources.lock.json'))).rejects.toThrow();
  });
});

describe('sync: commit to the data repo', () => {
  it('merges only touched modules into the remote lock, preserves concurrent Portal commits', async () => {
    const gh = new FakeGitHub();
    const { repo, commit } = setupRepo(gh, 'demo.mod');
    gh.addRelease(repo, { tag: 'v1', zip: moduleZip('demo.mod', 1), commit });
    const dir = await makeDataDir([record('demo.mod', repo)]);

    // Remote already has an entry for another module that this run does not sync.
    const otherEntry = { marker: 'kept verbatim' };
    gh.seedData({ 'sources.lock.json': JSON.stringify({ schemaVersion: 1, modules: { 'zzz.other': otherEntry } }), 'modules/demo.mod.yaml': 'x' });
    // A Portal commit lands between our read and our ref update (first attempt fails, second succeeds).
    let raced = false;
    gh.beforeRefUpdate = () => {
      if (raced) return false;
      raced = true;
      gh.pushData({ 'modules/new.mod.yaml': 'portal wrote this' });
      return true;
    };

    const { report } = await run(gh, dir, { mode: 'commit' });
    expect(report.commit).toBe(gh.dataRepo.head);
    const remote = JSON.parse(gh.dataFile('sources.lock.json')!);
    expect(remote.modules['zzz.other']).toEqual(otherEntry);
    expect(remote.modules['demo.mod'].stable.tag).toBe('v1');
    expect(gh.dataFile('modules/new.mod.yaml')).toBe('portal wrote this');
    expect(gh.dataFile('modules/demo.mod.yaml')).toBe('x');
    const msg = gh.dataRepo.commits.get(gh.dataRepo.head)!.message;
    expect(msg).toMatch(/^sync: demo\.mod\n\n/);
    expect(msg).toContain('Action: sync\n');
    // Canonical serialization: sorted keys, 2-space indent, trailing newline.
    expect(gh.dataFile('sources.lock.json')!.endsWith('}\n')).toBe(true);

    // Unchanged second run: no commit.
    const head = gh.dataRepo.head;
    const r2 = await run(gh, dir, { mode: 'commit' }, later(60_000));
    expect(r2.report.commit).toBeNull();
    expect(gh.dataRepo.head).toBe(head);
  });

  it('serializeLock is stable regardless of key order', () => {
    const a = serializeLock({ schemaVersion: 1, modules: {} });
    expect(a).toBe('{\n  "modules": {},\n  "schemaVersion": 1\n}\n');
  });
});
