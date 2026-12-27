import { readFile, writeFile, mkdir, cp, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { fetchReleaseFile, isReleaseFile } from './ReleaseFiles.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = join(root, 'Extension/Builds/Release');
const state = join(root, 'Server/.wrangler/publication');
const path = 'Extension/Builds/Release';
const verificationOrigin = 'https://beautiful-lyrics-reborn-server.1135746060.workers.dev';
const releaseBase = new URL('/Release/', verificationOrigin);
const command = (binary, args, cwd = root) => {
  const result = spawnSync(binary, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error || result.status) throw result.error ?? Error(`${binary} failed (${result.status})`);
};
const gitText = (args, cwd = root) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status) throw Error(result.stderr);
  return result.stdout.trim();
};
const sourceHead = gitText(['rev-parse','HEAD']);
if (gitText(['ls-remote','origin','refs/heads/main']).split(/\s/)[0] !== sourceHead) throw Error('Main advanced; rebuild the latest source before publication');
const descriptor = JSON.parse(await readFile(join(directory, 'latest.json'), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const files = [descriptor, descriptor.fullscreen, ...Object.values(descriptor.fullscreen?.assets ?? {})].filter(Boolean);
for (const item of files) {
  if (!isReleaseFile(item.file) || !/^[a-f0-9]{64}$/.test(item.sha256)) throw Error('Invalid release descriptor');
  if (digest(await readFile(join(directory, item.file))) !== item.sha256) throw Error(`Invalid build ${item.file}`);
}
await mkdir(state, { recursive: true });
await writeFile(join(state, 'next.json'), JSON.stringify(descriptor, null, 2) + '\n');
const nextLoader = await readFile(join(directory, 'beautiful-lyrics-reborn.mjs'));
// The Docker image contains the verified release. Only legacy manual deployments
// need to stage and promote assets on the Worker.
const docker = process.argv.includes('--docker');
async function stageWorker() {
  const live = await fetchReleaseFile(new URL('latest.json', releaseBase), { cache: 'no-store', timeoutMs: 20_000 });
  if (!live.ok) throw Error(`Cannot read current publication (${live.status})`);
  const previous = await live.json();
  if (!/^[a-f0-9]{64}$/.test(previous.sha256)) throw Error('Invalid previous publication');
  for (const item of [previous, previous.fullscreen, ...Object.values(previous.fullscreen?.assets ?? {})].filter(Boolean)) {
    if (!isReleaseFile(item.file) || !/^[a-f0-9]{64}$/.test(item.sha256)) throw Error('Invalid previous asset');
    const local = join(directory,item.file);
    if (!existsSync(local)) {
      const response = await fetchReleaseFile(new URL(item.file, releaseBase));
      if(!response.ok)throw Error('Cannot preserve previous asset');
      const bytes=Buffer.from(await response.arrayBuffer());
      if(digest(bytes)!==item.sha256)throw Error('Previous asset checksum mismatch');
      await writeFile(local,bytes);
    }
  }
  await writeFile(join(state, 'previous.json'), JSON.stringify(previous, null, 2) + '\n');

  // New server/assets first, but keep the user-visible pointer at the known-good build.
  const loaderResponse = await fetchReleaseFile(new URL('beautiful-lyrics-reborn.mjs', releaseBase), { cache: 'no-store', timeoutMs: 20_000 });
  if (!loaderResponse.ok) throw Error('Cannot preserve live stable loader');
  const previousLoader = Buffer.from(await loaderResponse.arrayBuffer());
  if (!previousLoader.toString('utf8').includes(`await startReleaseLoader(${JSON.stringify(previous)});`)) throw Error('Live loader and pointer disagree; retry after publication finishes');
  await writeFile(join(directory,'beautiful-lyrics-reborn.mjs'),previousLoader);
  await writeFile(join(directory, 'latest.json'), JSON.stringify(previous, null, 2) + '\n');
  try {
    command(process.execPath, ['Server/Tasks/Deploy.mjs']);
    command(process.execPath, ['Extension/Tasks/VerifyPublishedRelease.mjs', verificationOrigin, '--assets-only', '--expected', join(state, 'next.json')]);
  } finally {
    await writeFile(join(directory,'beautiful-lyrics-reborn.mjs'),nextLoader);
    await writeFile(join(directory, 'latest.json'), JSON.stringify(descriptor, null, 2) + '\n');
  }
  return { previous, previousLoader };
}
const rollback = docker ? undefined : await stageWorker();

const worktree = join(state, 'releases');
if (!existsSync(join(worktree, '.git'))) {
  const remote = gitText(['ls-remote', '--heads', 'origin', 'releases']);
  if (remote) {
    command('git', ['fetch', 'origin', 'releases']);
    command('git', ['worktree', 'add', '--detach', worktree, 'FETCH_HEAD']);
  } else {
    command('git', ['worktree', 'add', '--detach', worktree, 'HEAD']);
    command('git', ['switch', '--orphan', `codex/release-artifacts-${process.pid}`], worktree);
  }
}
const target = join(worktree, path);
await mkdir(target, { recursive: true });
await writeFile(join(worktree,'.gitattributes'),'Extension/Builds/Release/* -text\n');
// This checkout owns only release artifacts; remove obsolete assets from its tree,
// while Git history retains every published immutable version.
const stagedNames = new Set(await readdir(directory));
for (const name of await readdir(target)) {
  if (isReleaseFile(name) && !stagedNames.has(name)) await unlink(join(target,name));
}
for (const name of await readdir(directory)) {
  if (isReleaseFile(name)) await cp(join(directory,name),join(target,name));
}
const commitRelease = message => {
  command('git', ['add', path, '.gitattributes'], worktree);
  const changed = spawnSync('git',['diff','--cached','--quiet'],{cwd:worktree}).status !== 0;
  if (changed) command('git', ['-c','user.name=github-actions[bot]','-c','user.email=41898282+github-actions[bot]@users.noreply.github.com','commit','-m',message],worktree);
  command('git', ['push','origin','HEAD:refs/heads/releases'],worktree);
};
commitRelease(`build: stage immutable assets ${descriptor.sha256.slice(0,16)}`);
command(process.execPath, ['Extension/Tasks/VerifyPublishedRelease.mjs','--assets-only','--cdn-only','--expected',join(state,'next.json')]);
if (rollback) {
  const { previous, previousLoader } = rollback;
  // Atomically switch the assets and pointer together in one Worker deployment.
  try {
   command(process.execPath, ['Server/Tasks/Deploy.mjs', '--skip-migrations']);
   // GitHub runners can receive 403 on the public domains. Use the same CI origin as staging.
   command(process.execPath, ['Extension/Tasks/VerifyPublishedRelease.mjs', verificationOrigin]);
  } catch (error) {
   await writeFile(join(directory,'latest.json'),JSON.stringify(previous,null,2)+'\n');
   await writeFile(join(directory,'beautiful-lyrics-reborn.mjs'),previousLoader);
   try { command(process.execPath,['Server/Tasks/Deploy.mjs','--skip-migrations']); }
   finally { await writeFile(join(directory,'latest.json'),JSON.stringify(descriptor,null,2)+'\n');await writeFile(join(directory,'beautiful-lyrics-reborn.mjs'),nextLoader); }
   throw error;
  }
}
await cp(join(directory,'latest.json'),join(target,'latest.json'));
await writeFile(join(target,'beautiful-lyrics-reborn.mjs'),nextLoader);
commitRelease(`build: publish ${descriptor.version}`);
const verify = ['Extension/Tasks/VerifyPublishedRelease.mjs', '--cdn-only'];
if (docker) {
  // The branch URL can stay cached for hours. Verify the exact commit we pushed
  // and refresh the mutable pointer used by installed loaders.
  verify.push('--cdn-commit', gitText(['rev-parse', 'HEAD'], worktree));
  try {
    const purge = await fetchReleaseFile('https://purge.jsdelivr.net/gh/yeahnangua/beautiful-lyrics-reborn@releases/Extension/Builds/Release/latest.json', { timeoutMs: 15000 });
    if (!purge.ok) throw Error('HTTP ' + purge.status);
    await purge.body?.cancel();
  } catch (error) {
    console.warn('jsDelivr may still cache the previous release pointer:', error.message);
  }
}
command(process.execPath, verify);
// Main keeps the stable Marketplace entry; old hashed files remain for old loaders.
command('git',['add',`${path}/beautiful-lyrics-reborn.mjs`,`${path}/latest.json`]);
if (spawnSync('git',['diff','--cached','--quiet'],{cwd:root}).status !== 0) {
  command('git',['-c','user.name=github-actions[bot]','-c','user.email=41898282+github-actions[bot]@users.noreply.github.com','commit','-m','build: update stable extension loader']);
  command('git',['push','origin','HEAD:main']);
}
