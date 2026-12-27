import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fetchReleaseFile, isReleaseFile } from '../Tasks/ReleaseFiles.mjs';

const source=(await readFile(new URL('../Tasks/PublishRelease.mjs',import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
async function publication(fail, cdnOnly = false){
 const root=path.resolve('publication-fixture'),directory=path.join(root,'Extension/Builds/Release'),files=new Map(),events=[],requests=[];
 const build=code=>{const sha256=digest(code);return {schema:1,version:'5.4.0',file:`beautiful-lyrics-reborn.${sha256.slice(0,16)}.mjs`,sha256}};
 const previous=build('old'),next=build('new');
 files.set(path.join(directory,next.file),Buffer.from('new'));
 files.set(path.join(directory,'latest.json'),Buffer.from(JSON.stringify(next)));files.set(path.join(directory,'beautiful-lyrics-reborn.mjs'),Buffer.from('new loader'));
 let deployments=0;
 const spawnSync=(_bin,args,options={})=>{
  const command=args.join(' ');events.push({command,pointer:JSON.parse(files.get(path.join(directory,'latest.json')).toString()).sha256});
  let stdout='';
  if(command==='rev-parse HEAD')stdout=options.cwd===root?'source':'a'.repeat(40);
  if(command==='ls-remote origin refs/heads/main')stdout='source\trefs/heads/main';
  if(command.startsWith('show HEAD:'))return {status:0,stdout:Buffer.from('old loader')};
  if(command.includes('Server/Tasks/Deploy.mjs')){deployments++;if(fail==='stage'&&deployments===1)return {status:1};}
  if(command.includes('VerifyPublishedRelease.mjs')&&((fail==='cdn'&&command.includes('--cdn-only'))||(fail==='promotion'&&!command.includes('--assets-only'))))return {status:1};
  if(command==='diff --cached --quiet')return {status:1};
  return {status:0,stdout,stderr:''};
 };
 const execute=new AsyncFunction('process','readFile','writeFile','mkdir','cp','readdir','unlink','existsSync','spawnSync','resolve','join','fileURLToPath','createHash','fetchReleaseFile','isReleaseFile',source.replaceAll('import.meta.url',JSON.stringify('file:///fixture/Extension/Tasks/PublishRelease.mjs')));
 const fetchRelease = async url => {
  const request = new URL(url);
  requests.push(request.href);
  if (request.hostname === 'purge.jsdelivr.net') return new Response(null, { status: 200 });
  if (request.pathname === '/Release/latest.json') return Response.json(previous);
  if (request.pathname === '/Release/beautiful-lyrics-reborn.mjs') return new Response('await startReleaseLoader(' + JSON.stringify(previous) + ');');
  if (request.pathname === `/Release/${previous.file}`) return new Response('old');
  return new Response(null, { status: 404 });
 };
 let error;
 try{await execute({execPath: process.execPath, env: {}, argv: cdnOnly ? ["--cdn-only"] : []},async file=>files.get(String(file)),async(file,bytes)=>files.set(String(file),Buffer.from(bytes)),async()=>{},async(from,to)=>files.set(to,files.get(from)),async dir=>[...files.keys()].filter(file=>path.dirname(file)===dir).map(file=>path.basename(file)),async file=>files.delete(file),file=>files.has(file),spawnSync,path.resolve,path.join,()=>root,createHash,fetchRelease,isReleaseFile);}catch(caught){error=caught;}
 return {events,error,previous,next,deployments,requests};
}
test('release downloads send the configured User-Agent verbatim', async t => {
 const agent = 'Mozilla/5.0 Spotify/1.3.14.3042 Safari/537.36';
 t.mock.property(process, 'env', { ...process.env, RELEASE_USER_AGENT: agent });
 const request = t.mock.method(globalThis, 'fetch', async () => new Response());
 await fetchReleaseFile('https://example.org/Release/latest.json', { cache: 'no-store' });
 const [, options] = request.mock.calls[0].arguments;
 assert.equal(new Headers(options.headers).get('User-Agent'), agent);
 assert.equal(options.cache, 'no-store');
});

test('extension and server publish independently', async () => {
 const workflows = new URL('../../.github/workflows/', import.meta.url);
 const extension = await readFile(new URL('build-extension-release.yml', workflows), 'utf8');
 const server = await readFile(new URL('publish-server.yml', workflows), 'utf8');
 assert.doesNotMatch(extension, /docker|Server\/|wrangler deploy|Tasks\/Deploy\.mjs/i);
 assert.match(extension, /PublishRelease\.mjs --cdn-only/);
 assert.doesNotMatch(server, /Extension\/|deno task release/);
 const smoke = server.indexOf('node Server/Tasks/SmokeServer.mjs');
 const push = server.indexOf('docker push "$IMAGE:$GITHUB_SHA"');
 const latest = server.indexOf('docker push "$IMAGE:latest"');
 assert.ok(smoke >= 0 && smoke < push && push < latest);
});

test('publication reads rollback assets and verifies the live release on workers.dev', async () => {
 const result = await publication();
 assert.equal(result.error, undefined);
 const origin = 'https://beautiful-lyrics-reborn-server.1135746060.workers.dev';
 assert.deepEqual(result.requests, [`${origin}/Release/latest.json`, `${origin}/Release/${result.previous.file}`, `${origin}/Release/beautiful-lyrics-reborn.mjs`]);
 const verificationCommands = result.events.map(event => event.command)
  .filter(command => command.startsWith('Extension/Tasks/VerifyPublishedRelease.mjs'));
 assert.equal(verificationCommands.length, 4);
 assert.ok(verificationCommands[0].startsWith(`Extension/Tasks/VerifyPublishedRelease.mjs ${origin} --assets-only`));
 assert.ok(verificationCommands[1].includes('--cdn-only'));
 assert.equal(verificationCommands[2], `Extension/Tasks/VerifyPublishedRelease.mjs ${origin}`);
 assert.equal(verificationCommands[3], 'Extension/Tasks/VerifyPublishedRelease.mjs --cdn-only');
});
test('publication stages assets before pointers and publishes main last',async()=>{
 const result=await publication();assert.equal(result.error,undefined);
 const deploys=result.events.filter(event=>event.command.includes('Server/Tasks/Deploy.mjs'));
 assert.deepEqual(deploys.map(event=>event.pointer),[result.previous.sha256,result.next.sha256]);
 const cdn=result.events.findIndex(event=>event.command.includes('--cdn-only'));
 const promote=result.events.findIndex(event=>event.command.startsWith('Server/Tasks/Deploy.mjs')&&event.pointer===result.next.sha256);
 assert.ok(cdn<promote);assert.equal(result.events.at(-1).command,'push origin HEAD:main');
});
test('failed staging or CDN verification cannot publish a new pointer',async()=>{
 for(const fail of ['stage','cdn']){const result=await publication(fail);assert.ok(result.error);assert.equal(result.deployments,1);assert.ok(!result.events.some(event=>event.command==='push origin HEAD:main'));}
});
test('failed promotion verification deploys the previous pointer again',async()=>{
 const result=await publication('promotion');assert.ok(result.error);
 assert.deepEqual(result.events.filter(event=>event.command.includes('Server/Tasks/Deploy.mjs')).map(event=>event.pointer),[result.previous.sha256,result.next.sha256,result.previous.sha256]);
 assert.ok(!result.events.some(event=>event.command==='push origin HEAD:main'));
});

test('CDN publication updates the CDN and stable loader without a Worker', async () => {
  const result = await publication(undefined, true);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.requests, ['https://purge.jsdelivr.net/gh/yeahnangua/beautiful-lyrics-reborn@releases/Extension/Builds/Release/latest.json']);
  assert.equal(result.deployments, 0);
  const checks = result.events.filter(e => e.command.includes('--cdn-only'));
  assert.equal(checks.length, 2);
  assert.equal(checks[1].command, 'Extension/Tasks/VerifyPublishedRelease.mjs --cdn-only --cdn-commit ' + 'a'.repeat(40));
  assert.equal(result.events.at(-1).command, 'push origin HEAD:main');
});
