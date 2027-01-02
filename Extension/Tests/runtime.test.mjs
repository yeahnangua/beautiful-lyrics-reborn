import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createAccessTokenProvider, getPlatformToken } from '../Spices/Spicetify/Services/AccessToken.ts';
import { LyricsSessionError } from '../Spices/Spicetify/Services/LyricsSession.ts';
import { lyricsOrigin } from '../Spices/AutoUpdate/LyricsOrigin.ts';
import { getTrackIsrc, resolveTrackIsrc } from '../Spices/Spicetify/Services/TrackInformation.ts';
import { Abortable, CreateAbortScope, Delay } from '../../Universal/Modules/Async.ts';
import { Revision } from '../../Universal/Modules/Revision.ts';
import { compileWithStyles, injectStyles } from '../Spices/Build/Styles.mjs';
import { Maid } from '../../Universal/Modules/Maid.ts';
import { Signal } from '../../Universal/Modules/Signal.ts';

const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const token = () => ({accessToken:'valid',expiresAtTime:Date.now()+60000,tokenType:'Bearer'});
const fast = {timeoutMs:10,retryDelayMs:1};
const read = path => readFile(new URL(path,import.meta.url),'utf8');
const evaluate = (source, mocks, result) => { mocks={BeginLyricsMeasurement(){},EmitMetric(){},ResolveTrackIsrc:async()=>undefined,...lyricsFetch,...mocks};return new Function(...Object.keys(mocks), stripTypeScriptTypes(source, { mode: "transform" }).replace(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm,'').replace(/\bexport\s+/g,'') + `\nreturn ${result};`)(...Object.values(mocks)); };
let lyricsFetch;
lyricsFetch = evaluate(await read('../Spices/Spicetify/Services/Player/LyricsFetch.ts'),
  { Abortable, CreateAbortScope, Delay, LyricsSessionError }, '({RequestLyrics,LyricsFailureReason,LyricsLoadError})');
const lyricsLoader = source => source.slice(source.indexOf('let lyricsController:'),source.indexOf('export const RetrySongLyricsIfMissing'));

test('token shares in-flight work, retries once, and reuses valid cache', async () => {
 let calls=0; const ready=deferred();
 const get=createAccessTokenProvider(async()=>{if(++calls===1) throw new Error('temporary'); return ready.promise;},()=>undefined,fast);
 const a=get(); assert.equal(get(),a); await new Promise(r=>setTimeout(r,3)); ready.resolve(token());
 assert.equal(await a,'valid'); assert.equal(await get(),'valid'); assert.equal(calls,2);
});
test('final token failure clears pending request and permits recovery',async()=>{
 let fail=true,calls=0; const get=createAccessTokenProvider(async()=>{calls++;if(fail)throw Error('offline');return token();},()=>undefined,fast);
 await assert.rejects(get(),/offline/); assert.equal(calls,2);fail=false;assert.equal(await get(),'valid');assert.equal(calls,3);
});
test('hanging token attempts time out and a later request can recover',async()=>{
 let hung=true,calls=0;const get=createAccessTokenProvider(()=>{calls++;return hung?new Promise(()=>{}):Promise.resolve(token());},()=>undefined,fast);
 await assert.rejects(get(),/timed out/);assert.equal(calls,2);hung=false;assert.equal(await get(),'valid');
});
test('resolver fallback and expired token rejection',async()=>{
 const get=createAccessTokenProvider(async()=>{throw Error('Resolver not found');},token,fast);assert.equal(await get(),'valid');
 const expired=createAccessTokenProvider(async()=>({...token(),expiresAtTime:0}),()=>undefined,fast);await assert.rejects(expired(),/expired/);
});
test('cancelling one token waiter does not cancel the shared token',async()=>{
 const pending=deferred();const get=createAccessTokenProvider(()=>pending.promise,()=>undefined,{...fast,timeoutMs:100});
 const controller=new AbortController();const one=Abortable(controller.signal,get);const two=get();controller.abort();await assert.rejects(one);pending.resolve(token());assert.equal(await two,'valid');
});
test('deadline includes stalled body read and teardown cancels outstanding work',async()=>{
 const scope=CreateAbortScope(5);await assert.rejects(Abortable(scope.Signal,()=>new Promise(()=>{})),{name:'TimeoutError'});scope.Destroy();
 const parent=new AbortController();const child=CreateAbortScope(1000,parent.signal);const waiting=Abortable(child.Signal,()=>new Promise(()=>{}));parent.abort();await assert.rejects(waiting);child.Destroy();
});
const meta={inputs:{main:{imports:[{path:'first'},{path:'second'}]},first:{imports:[]},second:{imports:[]}},outputs:{bundle:{entryPoint:'main'}}};
test('CSS waits for build discovery and delayed styles in import order',async()=>{
 const first=deferred(),second=deferred(),styles=new Map();let done=false;
 const compiled=compileWithStyles(async()=>{await Promise.resolve();styles.set('second',second.promise);styles.set('first',first.promise);return {metafile:meta};},styles).then(value=>{done=true;return value;});
 second.resolve('B');await new Promise(r=>setTimeout(r,2));assert.equal(done,false);first.resolve('A');assert.equal((await compiled).css,'A\nB');
});
test('CSS and build errors reject instead of publishing incomplete output',async()=>{
 await assert.rejects(compileWithStyles(async()=>{throw Error('build failed');},new Map()),/build failed/);
 const css=deferred();const result=compileWithStyles(async()=>({metafile:meta}),new Map([['first',css.promise]]));css.reject(Error('sass failed'));await assert.rejects(result,/sass failed/);
});
test('CSS injection preserves template literals, backslashes and quotes as text',()=>{
 const css='a::after{content:"` ${globalThis.pwned=true} \\\\ \\""}\n';let appended;
 new Function('document',injectStyles('a"b',css))({createElement:()=>({}),body:{appendChild:x=>appended=x}});
 assert.equal(appended.textContent,css);assert.equal(appended.id,'a"b');assert.equal(globalThis.pwned,undefined);
});
test('out-of-order searches, close and destroy invalidate pending callbacks',async()=>{
 const revision=new Revision();let rendered=[];const old=deferred(),fresh=deferred();
 const render=async p=>{const current=revision.Begin();const value=await p;if(current())rendered.push(value);};
 const a=render(old.promise),b=render(fresh.promise);fresh.resolve('new');await b;old.resolve('old');await a;assert.deepEqual(rendered,['new']);
 const late=deferred();const c=render(late.promise);revision.Invalidate();late.resolve('closed');await c;assert.deepEqual(rendered,['new']);
 const reopened=revision.Begin();assert.equal(reopened(),true);revision.Destroy();assert.equal(reopened(),false);assert.equal(revision.Begin()(),false);
});
test('actual lyric transform preserves original words, overlapping timing, and interludes',async()=>{
 const source=await read('../Spices/Spicetify/Services/Player/LyricUtilities.ts');
 const transform=evaluate(source,{franc:()=> 'arb'},'TransformProviderLyrics');
 const vocal=(text,start,end)=>({Type:'Vocal',Text:text,StartTime:start,EndTime:end,OppositeAligned:false});
 const input={Type:'Line',StartTime:3,EndTime:12,Content:[vocal('原文',3,9),vocal('translation',3,5),vocal('next',11,12)]};
 const output=await transform(input);assert.equal(output.NaturalAlignment,'Right');assert.equal(input.Content.length,3);
 assert.deepEqual(output.Content.filter(x=>x.Type==='Interlude'),[{Type:'Interlude',StartTime:0,EndTime:2.75},{Type:'Interlude',StartTime:9,EndTime:10.75}]);
 assert.deepEqual((await transform(output)).Content,output.Content);assert.deepEqual((await transform({...input,Content:[]})).Content,[]);
 assert.equal((await transform({Type:'Static',Lines:[{Text:'中文'}]})).Lines[0].Text,'中文');
});

test('actual player empty-state handler clears state and keeps one cancellable startup task',async()=>{
 const source=await read('../Spices/Spicetify/Services/Player/mod.ts');
 const handler=source.slice(source.indexOf('let startupAttempts ='),source.indexOf('// Make sure that this is a Song and not any other type of track'))+'}\n';
 for(const data of [null,{}, {item:null}]){
  const fired=[];const signals=Object.fromEntries(['SongChangedSignal','SongContextChangedSignal','IsPlayingChangedSignal','IsLikedChangedSignal'].map(k=>[k,{Fire:()=>fired.push(k)}]));
  const get=evaluate('let Song={},Timestamp=20,IsPlaying=true,SongContext={},HasIsLikedLoaded=false,IsLiked=true;'+handler+'OnSongChange();',{SpotifyPlayer:{data},PlayerMaid:{Clean(){}},LoadSongDetails:()=>fired.push('details'),LoadSongLyrics:()=>fired.push('lyrics'),...signals},'({Song,Timestamp,IsPlaying,SongContext,HasIsLikedLoaded,IsLiked})');
  assert.deepEqual(get,{Song:undefined,Timestamp:0,IsPlaying:false,SongContext:undefined,HasIsLikedLoaded:true,IsLiked:false});assert.equal(fired.length,6);
 }
 const tasks=new Map();const handlerFn=evaluate(handler,{SpotifyPlayer:{data:undefined},PlayerMaid:{Clean:k=>tasks.delete(k),Give:(v,k)=>tasks.set(k,v)},Defer:fn=>fn,Timeout:(_seconds,fn)=>fn},'OnSongChange');
 for(let i=0;i<4;i++)handlerFn();assert.equal(tasks.size,1);for(let i=0;i<50;i++)handlerFn();assert.equal(tasks.size,0);
});

test('dynamic background stops when hidden and releases each view',async()=>{
 const source=await read('../Source/LyricViews/Shared.ts');const frames=new Map(),listeners=new Map(),renderers=[];let id=0;
 class Element {classList={add(){},remove(){}};clientWidth=500;clientHeight=500;isConnected=true;prepend(){}remove(){}}
 class Observer {observe(){}disconnect(){}}
 const document={hidden:false,addEventListener:(key,fn)=>listeners.set(key,fn),removeEventListener:key=>listeners.delete(key)};
 class Renderer {canvas=new Element();destroyed=false;constructor(){renderers.push(this)}resize(){}setImage(){}render(){assert.equal(this.destroyed,false)}destroy(){this.destroyed=true}}
 const store={Items:{CardLyricsVisible:true,PlaybarDetailsHidden:true},SaveChanges(){}};
 const shared=evaluate(source,{BackgroundRenderer:Renderer,Signal,seedrandom:()=>()=>0,Song:undefined,SongContext:undefined,SongChanged:new Signal(),SongContextChanged:new Signal(),GetInstantStore:()=>store,Image:class{decode(){return new Promise(()=>{})}},ResizeObserver:Observer,IntersectionObserver:Observer,document,requestAnimationFrame:fn=>{frames.set(++id,fn);return id},cancelAnimationFrame:id=>frames.delete(id)},'({ApplyDynamicBackground,update:()=>{Blurred_CovertArt={};CoverArtBlurred.Fire()}})');
 for(let cycle=0;cycle<10;cycle++){
  const cleanup=[];const maid={Give(value){cleanup.push(value);return value}};shared.ApplyDynamicBackground(new Element(),maid);
  assert.equal(frames.size,1);document.hidden=true;listeners.get('visibilitychange')();assert.equal(frames.size,0);
  document.hidden=false;listeners.get('visibilitychange')();assert.equal(frames.size,1);
  shared.update();for(const value of cleanup){if(typeof value==='function')value();else if(value?.Disconnect)value.Disconnect();else value?.disconnect?.()}
  assert.equal(frames.size,0);assert.equal(listeners.size,0);
 }
 assert.ok(renderers.every(r=>r.destroyed));
});

test('permanent authentication errors do not retry',async()=>{
 let calls=0;const get=createAccessTokenProvider(async()=>{calls++;throw Object.assign(Error('forbidden'),{status:403});},()=>undefined,fast);
 await assert.rejects(get(),/forbidden/);assert.equal(calls,1);
});

test('playlist bridge ignores stale track mutations, bounds metadata and cancels closed views', async () => {
 const source = await read('../Source/LyricViews/Page/PlaylistBridge.ts');
 const Bridge = evaluate(source, { Abortable, CreateAbortScope }, 'PlaylistBridge');
 let track = 'track:first'; const pending = [], added = [], details = [];
 const bridge = new Bridge({
   list: async () => [{Type:'Folder',Uri:'folder',Name:'Folder'}, {Type:'Playlist',Uri:'read-only',CanAddTo:false}, {Type:'Playlist',Uri:'editable',CanAddTo:true}],
   details: () => { const p=deferred(); details.push(p); return p.promise; },
   contents: () => { const p=deferred(); pending.push(p); return p.promise; },
   add: async (_, tracks) => { added.push(tracks); }, create: async () => {},
 }, () => track);
 assert.equal((await bridge.List('', '')).length, 2);
 const stale = bridge.Add('playlist', track); await Promise.resolve(); track = 'track:second'; pending.shift().resolve({Items:[]});
 await assert.rejects(stale, /Track changed/); assert.deepEqual(added, []);
 const current = bridge.Add('playlist', track); await Promise.resolve(); pending.shift().resolve({Items:[]}); await current;
 assert.deepEqual(added, [['track:second']]);
 const duplicate = bridge.Add('playlist', track); await Promise.resolve(); pending.shift().resolve({Items:[{uri:track}]}); await duplicate;
 assert.equal(added.length, 1);
 const queued = Array.from({length:9},(_,i)=>bridge.Details('playlist:'+i));
 await Promise.resolve(); assert.equal(details.length, 6);
 const settled = Promise.allSettled(queued); bridge.Destroy();
 assert.ok((await settled).every(result=>result.status==='rejected'));
 await assert.rejects(bridge.Add('playlist', track));
});

test('cache template migration fills missing view settings and preserves stored offsets',async()=>{
 const source=await read('../Spices/Spicetify/Services/Cache.ts');const data=new Map([
 ['view',JSON.stringify({Version:1,Items:{CardLyricsVisible:true}})],
 ['offset',JSON.stringify({Version:1,Items:{Songs:{abc:0.4}}})]
 ]);
 const get=evaluate(source,{IsDevelopment:false,localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)}},'GetInstantStore');
 const view=get('view',1,{CardLyricsVisible:false,PlaybarDetailsHidden:false});assert.deepEqual(view.Items,{CardLyricsVisible:true,PlaybarDetailsHidden:false});view.SaveChanges();
 assert.deepEqual(get('offset',1,{Songs:{}}).Items,{Songs:{abc:0.4}});
});

test('both lyric snapshot stores invalidate old selections and prioritize the ten-minute Unison TTL', async () => {
 const entries = new Map(), stores = [];
 const start = new Date(2026, 10, 13, 23, 56, 37, 123).getTime();
 let now = start;
 class ClockDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
 }
 const getStore = evaluate(await read('../Spices/Spicetify/Services/Cache.ts'), {
  IsDevelopment: false, Date: ClockDate,
  caches: { open: async name => ({
   match: async path => entries.has(name + path) ? Response.json(entries.get(name + path)) : undefined,
   put: async (path, response) => { entries.set(name + path, await response.json()); },
  }) },
 }, 'GetExpireStore');
 const player = await read('../Spices/Spicetify/Services/Player/mod.ts');
 const storeDefinitions = player.slice(player.indexOf('const ProviderLyricsStore ='), player.indexOf('export const ClearLyricsCache'));
 evaluate(storeDefinitions, {
  GetExpireStore(name, version, expiration, forceNewData) {
   assert.equal(version, 15);
   assert.deepEqual(expiration, { Duration: 2, Unit: 'Days' });
   entries.set(name + '/track', { CacheVersion: 13, ExpiresAt: start + 86_400_000,
    Content: { Type: 'Static', Lines: [{ Text: 'previous selection' }] } });
   const store = getStore(name, version, expiration, forceNewData);
   stores.push({ name, version, store });
   return store;
  },
 }, 'undefined');
 assert.deepEqual(stores.map(({ name }) => name), ['Player_ProviderLyrics', 'Player_TransformedLyrics']);
 assert.equal(stores[0].version, stores[1].version);
 const expiration = evaluate(player.slice(player.indexOf('const UnisonLyricsExpiration'), player.indexOf('export let SongProviderLyrics')), {}, 'LyricsCacheExpiration');
 const unison = { provider: 'unison', source: 'unison', songId: 'dQw4w9WgXcQ',
  submitter: { id: 'key-id', username: 'Contributor', url: 'https://unison.betterlyrics.org/curator/key-id' } };
 const plain = { Type: 'Static', Lines: [{ Text: 'current selection' }] };
 const syllable = { Type: 'Syllable', StartTime: 0, EndTime: 1, Content: [], Attribution: { provider: 'betterlyrics', source: 'betterlyrics' } };
 const cases = [
  [plain, new Date(2026, 10, 15).getTime()],
  [false, new Date(2026, 10, 15).getTime()],
  [syllable, new Date(2026, 11, 13).getTime()],
  ...['Static', 'Line', 'Syllable'].map(Type => [{ ...(Type === 'Static' ? plain : { Type, StartTime: 0, EndTime: 1, Content: [] }), Attribution: unison }, start + 600_000]),
 ];
 for (const { name, version, store } of stores) {
  now = start;
  assert.equal(await store.GetItem('track'), undefined);
  for (const [lyrics, expiresAt] of cases) {
   now = start;
   const snapshot = lyrics && name === 'Player_TransformedLyrics' ? { ...lyrics, Language: 'eng', NaturalAlignment: 'Left' } : lyrics;
   await store.SetItem('track', snapshot, expiration(snapshot));
   assert.deepEqual(entries.get(name + '/track'), { CacheVersion: version, ExpiresAt: expiresAt, Content: snapshot });
   now = expiresAt - 1;
   assert.deepEqual(await store.GetItem('track'), snapshot);
   now = expiresAt + 1;
   assert.equal(await store.GetItem('track'), undefined);
  }
 }
});

test('minute cache defaults preserve time of day while calendar units retain their original boundaries', async () => {
 const start = new Date(2026, 10, 13, 23, 56, 37, 123).getTime(), entries = new Map();
 class ClockDate extends Date {
  constructor(...args) { super(...(args.length ? args : [start])); }
  static now() { return start; }
 }
 const getStore = evaluate(await read('../Spices/Spicetify/Services/Cache.ts'), {
  IsDevelopment: false, Date: ClockDate,
  caches: { open: async name => ({
   put: async (path, response) => { entries.set(name + path, await response.json()); },
  }) },
 }, 'GetExpireStore');
 for (const [Unit, Duration, expiresAt] of [
  ['Minutes', 10, new Date(2026, 10, 14, 0, 6, 37, 123).getTime()],
  ['Days', 2, new Date(2026, 10, 15).getTime()],
  ['Weeks', 2, new Date(2026, 10, 27).getTime()],
  ['Months', 1, new Date(2026, 11, 13).getTime()],
 ]) {
  const store = getStore(Unit, 1, { Unit, Duration });
  await store.SetItem('track', 'lyrics');
  assert.equal(entries.get(Unit + '/track').ExpiresAt, expiresAt);
 }
});


test('desktop AuthorizationAPI fallback handles clients without Session credentials', async () => {
 const platform = {Session: {}, AuthorizationAPI: {getState: async () => ({token: {accessToken: 'desktop', accessTokenExpirationTimestampMs: Date.now()+60000}})}};
 const get=createAccessTokenProvider(async()=>{throw Error('Resolver not found');},()=>getPlatformToken(platform),fast);
 assert.equal(await get(),'desktop');
 assert.equal((await getPlatformToken({Session:{accessToken:'legacy',accessTokenExpirationTimestampMs:Date.now()+60000}})).accessToken,'legacy');
 assert.equal(await getPlatformToken({Session:{}}),undefined);
});

test('lyric transform carries provenance unchanged while retaining the original snapshot', async()=>{
 const transform=evaluate(await read('../Spices/Spicetify/Services/Player/LyricUtilities.ts'),{franc:()=> 'eng'},'TransformProviderLyrics');
 const input={Type:'Line',StartTime:3,EndTime:4,Source:{Provider:'netease',Transport:'direct',TrackId:'123'},RequestId:'request-a',LyricsHash:'hash-a',RetrievedAt:'2026-09-30T00:00:00Z',Content:[{Type:'Vocal',Text:'word',StartTime:3,EndTime:4,OppositeAligned:false}]};
 const saved=structuredClone(input), output=await transform(input);
 for(const key of ['Source','RequestId','LyricsHash','RetrievedAt'])assert.deepEqual(output[key],input[key]);
 assert.deepEqual(input,saved);assert.equal(output.Content[0].Type,'Interlude');
});

test('feedback captures the current song and lyrics before a song change',async()=>{
 const source=await read('../Source/Modules/LyricsFeedback.ts');
 const capture=source.slice(source.indexOf('export const CaptureLyricsFeedback'),source.indexOf('export const BindLyricsFeedbackButton'));
 const snapshot={Type:'Static',Lines:[{Text:'original'}],Source:{Provider:'spotify',Transport:'direct'},RequestId:'request-a',LyricsHash:'hash-a'};
 const state=evaluate('let Song=initialSong,SongDetails=initialDetails,SongProviderLyrics=original,SongLyrics=displayed,HaveSongLyricsLoaded=true,SongLyricsFromCache=true,Timestamp=10;'+capture,
 {initialSong:{Type:'Streamed',Id:'songA'},initialDetails:{IsLocal:false,Name:'Song A',Artists:[{Name:'Artist A'}]},original:snapshot,displayed:structuredClone(snapshot),SpotifyPlayer:{data:{}},Build:{Version:'5.2.2'},GetBuildId:()=> '0011223344556677',GetLyricsOffset:()=>.2},
 '({capture:CaptureLyricsFeedback,change:()=>{Song={Type:"Streamed",Id:"songB"};SongLyrics.Lines[0].Text="new";SongProviderLyrics=undefined}})');
 snapshot.ReportToken=crypto.randomUUID();
 const captured=state.capture();
 assert.equal(captured.reportToken,snapshot.ReportToken);
 assert.equal(Object.hasOwn(captured.original,'ReportToken'),false);
 state.change();assert.equal(captured.track.id,'songA');assert.equal(captured.extensionBuild,'0011223344556677');assert.equal(captured.original.Lines[0].Text,'original');assert.equal(captured.displayed.Lines[0].Text,'original');assert.equal(captured.playbackPosition,10);assert.equal(captured.lyricsOffset,.2);assert.equal(captured.fromCache,true);assert.equal(state.capture(),undefined);
});

test('actual lyric loader regenerates mismatched transformed caches and never publishes after switching songs', async()=>{
 const source=await read('../Spices/Spicetify/Services/Player/mod.ts');
 const loader=lyricsLoader(source);
 const raw={Type:'Static',Lines:[{Text:'correct'}],RequestId:'A',LyricsHash:'a',Source:{Provider:'spotify',Transport:'direct'}};
 const wrong={...raw,RequestId:'B',Lines:[{Text:'wrong'}]};
 let transforms=0;
 function setup(providerPromise){
  const ready=deferred();
  const state=evaluate('let Song=initialSong,SongLyrics,SongProviderLyrics,SongLyricsFromCache=false,HaveSongLyricsLoaded=false;'+loader,
   {initialSong:{Type:'Streamed',Id:'songA'},PlayerMaid:{Give(){}},SpotifyPlayer:{data:{nextItems:[]}},ProviderLyricsStore:{GetItem:()=>providerPromise},TransformedLyricsStore:{GetItem:async()=>wrong,SetItem:async()=>{}},
    BuildLyricsRequestURL:()=> 'https://example.test/lyrics/songA',TransformProviderLyrics:async value=>{transforms++;return {...structuredClone(value),Language:'eng'}},SongLyricsLoadedSignal:{Fire:()=>ready.resolve()},
    GetSpotifyAccessToken:()=>{throw Error('cache must not fetch')},ResolveAppleMusicId:()=>{},GetCachedLyricsBlock:async()=>undefined,Abortable,CreateAbortScope,LyricsCacheExpiration:()=>{},Delay:()=>{}},
   '({load:LoadSongLyrics,state:()=>({SongLyrics,SongProviderLyrics,SongLyricsFromCache,HaveSongLyricsLoaded}),switch:()=>{Song={Type:"Streamed",Id:"songB"}}})');
  return {...state,ready:ready.promise};
 }
 const loaded=setup(Promise.resolve(raw));loaded.load();await loaded.ready;
 assert.equal(transforms,1);assert.equal(loaded.state().SongLyrics.RequestId,'A');assert.equal(loaded.state().SongLyrics.Lines[0].Text,'correct');assert.deepEqual(loaded.state().SongProviderLyrics,raw);assert.equal(loaded.state().SongLyricsFromCache,true);
 const pending=deferred(),stale=setup(pending.promise);stale.load();stale.switch();pending.resolve(raw);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(stale.state().SongLyrics,undefined);assert.equal(stale.state().SongProviderLyrics,undefined);
});

const flushLyrics = () => new Promise(resolve => setImmediate(resolve));
const prefetchLyrics = id => ({Type:'Static',Lines:[{Text:id}],RequestId:id,LyricsHash:id});
async function setupLyricsPrefetch({queue=['B','C'],cache=new Map(),readCache=id=>Promise.resolve(cache.get(id)),readTransformed=async()=>undefined,resolveIsrc=async()=>null,resolveApple=async()=>null}={}) {
 const code=lyricsLoader(await read('../Spices/Spicetify/Services/Player/mod.ts'));
 const requests=[],published=[],cached=[],cleanup=[],metrics=[];
 const track=id=>({type:'track',isLocal:false,uri:'spotify:track:'+id,name:id,duration:{milliseconds:180000}});
 const player={data:{nextItems:queue.map(track)}};
 const state=evaluate('let Song={Type:"Streamed",Id:"A",Duration:180},SongLyrics,SongProviderLyrics,SongLyricsFromCache=false,HaveSongLyricsLoaded=false;'+code,
  {EmitMetric:(kind,fields)=>metrics.push({kind,...fields}),PlayerMaid:{Give:fn=>cleanup.push(fn)},SpotifyPlayer:player,SpotifyURI:{from:uri=>({id:uri.split(':').at(-1)})},track,
   ProviderLyricsStore:{GetItem:readCache,SetItem:async(id,value)=>{cached.push(id);cache.set(id,value)},DeleteItem:async id=>cache.delete(id)},
   TransformedLyricsStore:{GetItem:readTransformed,SetItem:async()=>{},DeleteItem:async()=>{}},
   BuildLyricsRequestURL:id=>'https://example.test/lyrics/'+id,TransformProviderLyrics:async value=>({...value,Language:'eng'}),
   SongLyricsLoadedSignal:{Fire:()=>published.push(state.state())},GetCachedLyricsBlock:async()=>undefined,
   SpotifyPlatform:{PlatformData:{app_platform:'test'},version:'test'},GetSpotifyAccessToken:async()=> 'token',ResolveAppleMusicId:resolveApple,ResolveTrackIsrc:resolveIsrc,
   FetchLyrics:(url,{signal})=>{const pending=deferred();requests.push({id:new URL(url).pathname.split('/').at(-1),url:new URL(url),signal,resolve:value=>pending.resolve(Response.json(value)),empty:confirmed=>pending.resolve(new Response('',{headers:{'X-Lyrics-Result':confirmed?'none':'unconfirmed'}})),reject:pending.reject});return pending.promise;},
   Abortable,CreateAbortScope,LyricsCacheExpiration:()=>{},Delay:async()=>{}},
  '({prefetch:PrefetchUpcomingLyrics,report:RefreshReportedLyrics,load:(id,queue,refresh)=>{Song=id===undefined?undefined:{Type:"Streamed",Id:id,Duration:180};SpotifyPlayer.data={nextItems:queue.map(track)};LoadSongLyrics(refresh,refresh)},state:()=>({SongLyrics,SongProviderLyrics,SongLyricsFromCache,HaveSongLyricsLoaded})})');
 return {...state,player,requests,published,cached,metrics,destroy:()=>cleanup.forEach(fn=>fn())};
}

test('current lyrics and prefetch send the ISRC belonging to each captured song',async()=>{
 const codes={A:'USABC2400001',B:'USABC2400002',C:'USABC2400003'};
 const app=await setupLyricsPrefetch({resolveIsrc:async id=>codes[id],resolveApple:async()=>({id:'123',title:'Apple title'})});
 try {
  app.load('A',['B','C']);await flushLyrics();
  assert.deepEqual(app.requests.map(request=>request.id).sort(),['A','B','C']);
  for(const request of app.requests){
   assert.equal(request.url.searchParams.get('apple_id'),'123');
   assert.equal(request.url.searchParams.get('isrc'),codes[request.id]);
   request.resolve({...prefetchLyrics(request.id),Type:'Syllable',StartTime:0,EndTime:1,Content:[]});
  }
  await flushLyrics();
 } finally {app.destroy();}
});

test('metadata resolvers run in parallel and cancellation prevents a late lyrics request',async()=>{
 const apple=deferred(),isrc=deferred(),started=[];
 const app=await setupLyricsPrefetch({queue:['B'],resolveIsrc:id=>{started.push('isrc:'+id);return isrc.promise},
  resolveApple:url=>{started.push('apple:'+new URL(url).pathname.split('/').at(-1));return apple.promise}});
 try {
  app.prefetch();await flushLyrics();
  assert.deepEqual(started.sort(),['apple:B','isrc:B']);assert.equal(app.requests.length,1);
  apple.resolve(undefined);await flushLyrics();assert.equal(app.requests.length,1);
  app.destroy();isrc.resolve('USABC2400002');await flushLyrics();
  assert.equal(app.requests.length,1);assert.equal(app.requests[0].signal.aborted,true);assert.equal(app.published.length,0);
 } finally {app.destroy();}
});

test('late Apple matching cannot delay initial lyrics and supplements only Apple once',async()=>{
 const apple=deferred();const app=await setupLyricsPrefetch({queue:[],resolveApple:()=>apple.promise});
 try{
  app.load('A',[]);await flushLyrics();assert.equal(app.requests.length,1);
  app.requests[0].resolve(prefetchLyrics('initial'));await flushLyrics();
  assert.equal(app.state().SongLyrics.RequestId,'initial');
  apple.resolve({id:'123',title:'Song'});await flushLyrics();
  assert.equal(app.requests.length,2);assert.equal(app.requests[1].url.searchParams.get('lookup'),'apple');
  app.requests[1].resolve({...prefetchLyrics('improved'),Type:'Syllable',StartTime:0,EndTime:1,Content:[]});await flushLyrics();
  assert.equal(app.state().SongLyrics.RequestId,'improved');assert.equal(app.requests.length,2);
 }finally{app.destroy()}
});

test('a new ISRC and Apple match share one full lookup before caching a miss', async t => {
  const apple = deferred(), cache = new Map();
  const app = await setupLyricsPrefetch({
    queue: [], cache,
    resolveApple: () => apple.promise,
    resolveIsrc: (id, signal) => resolveTrackIsrc(async () => ({
      external_id: [{ type: 'isrc', id: 'USABC2400001' }],
    }), id, signal),
  });
  t.after(app.destroy);
  app.load('A', [], true);
  await flushLyrics();
  assert.equal(app.requests[0].url.searchParams.has('isrc'), false);
  apple.resolve({ id: '123', title: 'Song' });
  app.requests[0].empty(true);
  await flushLyrics();
  const query = app.requests[1].url.searchParams;
  assert.equal(query.get('isrc'), 'USABC2400001');
  assert.equal(query.get('apple_id'), '123');
  assert.equal(query.get('apple_title'), 'Song');
  assert.equal(query.get('refresh'), '1');
  assert.equal(query.has('lookup'), false);
  assert.equal(cache.has('A'), false);
  app.requests[1].resolve({ ...prefetchLyrics('by-isrc'), Type: 'Syllable', Content: [] });
  await flushLyrics();
  app.load('A', []);
  await flushLyrics();
  assert.equal(app.requests.length, 2);
  assert.equal(app.state().SongLyrics.RequestId, 'by-isrc');
  assert.equal(app.state().SongLyricsFromCache, true);
});

test('a fast empty reply waits for the pending ISRC and never repeats an already queried Apple ID', async t => {
  const isrc = deferred(), cache = new Map();
  const app = await setupLyricsPrefetch({
    queue: [], cache, resolveIsrc: () => isrc.promise, resolveApple: async () => ({ id: '123', title: 'Song' }),
  });
  t.after(app.destroy);
  app.load('A', []);
  await flushLyrics();
  assert.equal(app.requests[0].url.searchParams.get('apple_id'), '123');
  app.requests[0].empty(true);
  await flushLyrics();
  assert.equal(app.requests.length, 1);
  assert.equal(cache.has('A'), false);
  isrc.resolve('USABC2400001');
  await flushLyrics();
  const query = app.requests[1].url.searchParams;
  assert.equal(query.get('isrc'), 'USABC2400001');
  assert.equal(query.has('apple_id'), false);
  assert.equal(query.has('lookup'), false);
  app.requests[1].empty(true);
  await flushLyrics();
  assert.equal(app.requests.length, 2);
  assert.equal(cache.get('A'), false);
});

test('only a completed metadata lookup can confirm a miss without an ISRC', async t => {
  for (const outcome of ['timeout', 'offline', 'no-code']) {
    const cache = new Map();
    const lookup = async () => {
      if (outcome === 'timeout') return new Promise(() => {});
      if (outcome === 'offline') throw Error('offline');
      return { external_id: [] };
    };
    const app = await setupLyricsPrefetch({
      queue: [], cache, resolveIsrc: (id, signal) => resolveTrackIsrc(lookup, id, signal, 10),
    });
    t.after(app.destroy);
    app.load('A', []);
    await flushLyrics();
    app.requests[0].empty(true);
    if (outcome === 'timeout') await new Promise(resolve => setTimeout(resolve, 20));
    await flushLyrics();
    assert.equal(app.metrics[0].outcome, 'none');
    assert.equal(cache.has('A'), outcome === 'no-code', outcome);
    assert.equal(app.metrics[0].reason, outcome === 'no-code' ? undefined : 'unconfirmed');
  }
});

test('a cached Apple ID is not queried again for an initial non-syllable result', async t => {
  const app = await setupLyricsPrefetch({ queue: [], resolveApple: async () => ({ id: '123', title: 'Song' }) });
  t.after(app.destroy);
  app.load('A', []);
  await flushLyrics();
  assert.equal(app.requests[0].url.searchParams.get('apple_id'), '123');
  app.requests[0].resolve(prefetchLyrics('already-checked'));
  await flushLyrics();
  assert.equal(app.requests.length, 1);
  assert.equal(app.published.length, 1);
  assert.equal(app.metrics.length, 1);
});

for (const switchFirst of [true, false]) {
  test(`promoted prefetch shows available lines when switching ${switchFirst ? 'before' : 'after'} the initial reply`, async t => {
    const apple = deferred();
    const app = await setupLyricsPrefetch({ queue: ['B'], resolveApple: () => apple.promise });
    t.after(app.destroy);
    app.prefetch();
    await flushLyrics();
    if (switchFirst) app.load('B', []);
    app.requests[0].resolve({ ...prefetchLyrics('lines'), Type: 'Line', Content: [] });
    await flushLyrics();
    if (!switchFirst) {
      assert.equal(app.published.length, 0);
      app.load('B', []);
      await flushLyrics();
    }
    assert.equal(app.state().SongLyrics.RequestId, 'lines');
    assert.equal(app.state().HaveSongLyricsLoaded, true);
    assert.equal(app.metrics.length, 0);
    apple.resolve({ id: '123', title: 'Song' });
    await flushLyrics();
    assert.equal(app.requests.length, 2);
    assert.equal(app.requests[1].url.searchParams.get('lookup'), 'apple');
    if (switchFirst) app.requests[1].resolve({ ...prefetchLyrics('words'), Type: 'Syllable', Content: [] });
    else app.requests[1].empty(true);
    await flushLyrics();
    assert.deepEqual(app.published.map(state => state.SongLyrics.RequestId), switchFirst ? ['lines', 'words'] : ['lines']);
    assert.deepEqual(app.metrics.map(event => event.source), ['prefetch']);
  });
}

test('song details still finish loading when Spotify metadata contains no ISRC',async()=>{
 const source=await read('../Spices/Spicetify/Services/Player/mod.ts');
 const code=source.slice(source.indexOf('const LoadSongDetails ='),source.indexOf('// Handle our Lyrics'));
 const ready=deferred();
 const state=evaluate('let Song={Type:"Streamed",Id:"A"},SongDetails,HaveSongDetailsLoaded=false;'+code,
  {LoadTrackInformation:async()=>({name:'Song',external_id:[],artist:[],album:{gid:'album',artist:[],date:{year:2026}}}),
   getTrackIsrc,FilterSongName:value=>value,SpotifyURI:{hexToId:value=>value},SongDetailsLoadedSignal:{Fire:()=>ready.resolve()}},
  '({load:LoadSongDetails,state:()=>({SongDetails,HaveSongDetailsLoaded})})');
 state.load();await ready.promise;
 assert.equal(state.state().HaveSongDetailsLoaded,true);
 assert.equal(state.state().SongDetails.Name,'Song');
 assert.equal(state.state().SongDetails.ISRC,undefined);
});

test('switching to a pending prefetch reuses it and preserves overlapping upcoming requests',async()=>{
 const app=await setupLyricsPrefetch();
 try {
  app.prefetch();await flushLyrics();assert.deepEqual(app.requests.map(x=>x.id),['B','C']);
  assert.deepEqual(app.metrics,[]);
  app.load('B',['C','D']);await flushLyrics();
  assert.deepEqual(app.requests.map(x=>x.id),['B','C','D']);
  assert.ok(app.requests.every(x=>!x.signal.aborted));
  app.prefetch();await flushLyrics();assert.equal(app.requests.length,3);
  app.requests[0].resolve(prefetchLyrics('B'));await flushLyrics();
  assert.deepEqual(app.cached,['B']);assert.equal(app.published.length,1);
  assert.equal(app.state().SongLyrics.RequestId,'B');assert.equal(app.state().SongLyricsFromCache,false);
  assert.equal(app.metrics.length,1);assert.equal(app.metrics[0].source,'prefetch');
 } finally { app.destroy(); }
});

test('rapid switching cancels obsolete requests, ignores late replies, and teardown cancels all remaining work',async()=>{
 const app=await setupLyricsPrefetch();
 try {
  app.prefetch();await flushLyrics();app.load('B',['C','D']);await flushLyrics();
  app.load('X',['C','E']);await flushLyrics();
  const b=app.requests.find(x=>x.id==='B');assert.equal(b.signal.aborted,true);
  assert.equal(app.requests.filter(x=>x.id==='C').length,1);
  assert.equal(app.requests.find(x=>x.id==='C').signal.aborted,false);
  assert.equal(app.requests.find(x=>x.id==='D').signal.aborted,true);
  b.resolve(prefetchLyrics('B'));await flushLyrics();
  assert.deepEqual(app.cached,[]);assert.deepEqual(app.published,[]);
  app.destroy();await flushLyrics();assert.ok(app.requests.every(x=>x.signal.aborted));
  for(const request of app.requests)request.resolve(prefetchLyrics(request.id));
  await flushLyrics();assert.deepEqual(app.cached,[]);assert.deepEqual(app.published,[]);
  assert.deepEqual(app.metrics,[]);
 } finally { app.destroy(); }
});

test('foreground recovers after a failed prefetch',async()=>{
 const app=await setupLyricsPrefetch({queue:['B']});
 try {
  app.prefetch();await flushLyrics();app.load('B',[]);await flushLyrics();
  assert.equal(app.requests.length,1);app.requests[0].reject(Error('offline'));await flushLyrics();
  assert.equal(app.requests.length,2);app.requests[1].resolve(prefetchLyrics('recovered'));await flushLyrics();
  assert.equal(app.state().SongLyrics.RequestId,'recovered');assert.equal(app.published.length,1);
 } finally { app.destroy(); }
});

test('prefetch misses are reused, with persistent storage reserved for confirmed misses',async()=>{
 for (const confirmed of [false,true]) {
  const cache=new Map(),app=await setupLyricsPrefetch({queue:['B'],cache});
  try {
   app.prefetch();await flushLyrics();app.requests[0].empty(confirmed);await flushLyrics();
   app.load('B',[]);await flushLyrics();
   assert.equal(app.requests.length,1);
   assert.equal(cache.has('B'),confirmed);
   assert.equal(app.metrics.at(-1).outcome,'none');
   assert.equal(app.metrics.at(-1).reason,confirmed?undefined:'unconfirmed');
   app.load('B',[],true);await flushLyrics();
   assert.equal(app.requests.length,2);
   assert.equal(app.requests[1].url.searchParams.get('refresh'),'1');
   app.requests[1].resolve(prefetchLyrics('recovered'));await flushLyrics();
   assert.equal(app.state().SongLyrics.RequestId,'recovered');
  } finally {app.destroy();}
 }
});

test('report reloads the matching rendition without losing lyrics or replacing a newer song', async t => {
  const reported = { ...prefetchLyrics('reported'), Source: { Provider: 'spotify' } };
  const cache = new Map([['A', reported], ['B', prefetchLyrics('B')]]);
  const app = await setupLyricsPrefetch({ queue: [], cache });
  t.after(app.destroy);
  app.load('A', []);
  await flushLyrics();
  assert.equal(await app.report('A', 'netease', 'Static'), 'saved');
  assert.equal(app.requests.length, 0);
  const change = app.report('A', 'spotify', 'Static');
  await flushLyrics();
  assert.equal(cache.has('A'), false);
  assert.equal(app.state().SongLyrics.RequestId, 'reported');
  app.requests[0].resolve({ ...prefetchLyrics('changed'), Source: { Provider: 'netease' } });
  assert.equal(await change, 'switched');
  assert.equal(app.state().SongLyrics.RequestId, 'changed');
  const pending = app.report('A', 'netease', 'Static');
  await flushLyrics();
  app.load('B', []);
  await flushLyrics();
  app.requests[1].resolve(reported);
  assert.equal(await pending, 'saved');
  assert.equal(app.state().SongLyrics.RequestId, 'B');
});

test('a failed ISRC supplement keeps the reported fallback for playback and caching', async t => {
  const isrc = deferred(), cache = new Map();
  const app = await setupLyricsPrefetch({ queue: [], cache, resolveIsrc: () => isrc.promise });
  t.after(app.destroy);
  app.load('A', []);
  await flushLyrics();
  const fallback = { ...prefetchLyrics('reported'), ReportFallback: true };
  app.requests[0].resolve(fallback);
  await flushLyrics();
  isrc.resolve('USABC2400001');
  await flushLyrics();
  assert.equal(app.requests[1].url.searchParams.get('isrc'), 'USABC2400001');
  app.requests[1].reject(new Error('offline'));
  await flushLyrics();
  assert.equal(app.state().SongLyrics.RequestId, 'reported');
  assert.deepEqual(cache.get('A'), fallback);
});

test('reported lyrics stay visible when the server only has a fallback', async t => {
  const reported = { ...prefetchLyrics('reported'), Source: { Provider: 'spotify' } };
  const app = await setupLyricsPrefetch({ queue: [], cache: new Map([['A', reported]]) });
  t.after(app.destroy);
  app.load('A', []);
  await flushLyrics();
  const change = app.report('A', 'spotify', 'Static');
  await flushLyrics();
  app.requests[0].resolve({ ...reported, ReportFallback: true });
  assert.equal(await change, 'kept');
  assert.equal(app.state().SongLyrics.RequestId, 'reported');
});

test('forced refresh cancels a live prefetch and bypasses both lyric snapshots', async t => {
  const cache = new Map(), reads = [];
  const app = await setupLyricsPrefetch({
    queue: ['B'], cache,
    readTransformed: async id => { reads.push(id); return prefetchLyrics('stale'); },
  });
  t.after(app.destroy);
  app.prefetch();
  await flushLyrics();
  cache.set('B', prefetchLyrics('stale'));
  app.load('B', [], true);
  await flushLyrics();
  assert.equal(app.requests[0].signal.aborted, true);
  assert.equal(app.requests[1].url.searchParams.get('refresh'), '1');
  app.requests[1].resolve({ ...prefetchLyrics('fresh'), Type: 'Syllable', Content: [] });
  await flushLyrics();
  app.requests[0].resolve(prefetchLyrics('late'));
  await flushLyrics();
  assert.deepEqual(reads, []);
  assert.equal(cache.get('B').RequestId, 'fresh');
  assert.equal(app.state().SongLyrics.RequestId, 'fresh');
});

test('a promoted cache hit shares the pending read and retains its cache provenance', async t => {
  const gate = deferred(), reads = [];
  const app = await setupLyricsPrefetch({
    queue: ['B'], readCache: id => { reads.push(id); return gate.promise; },
  });
  t.after(app.destroy);
  app.prefetch();
  app.load('B', []);
  gate.resolve(prefetchLyrics('cached'));
  await flushLyrics();
  assert.deepEqual(reads, ['B']);
  assert.equal(app.state().SongLyricsFromCache, true);
  assert.equal(app.metrics[0].source, 'cache');
  assert.deepEqual(app.requests, []);
});

test('pending cache reads deduplicate repeated queue items and can be promoted or cancelled before fetching',async()=>{
 const gate=deferred(),reads=[];
 const app=await setupLyricsPrefetch({queue:['B','B'],readCache:id=>{reads.push(id);return gate.promise}});
 try {
  app.prefetch();app.prefetch();assert.deepEqual(reads,['B']);
  app.load('B',[]);await flushLyrics();gate.resolve(undefined);await flushLyrics();
  assert.deepEqual(app.requests.map(x=>x.id),['B']);
  app.requests[0].resolve(prefetchLyrics('B'));await flushLyrics();assert.equal(app.published.length,1);
 } finally { app.destroy(); }
 const cancelled=deferred(),stopped=await setupLyricsPrefetch({queue:['B'],readCache:()=>cancelled.promise});
 stopped.prefetch();stopped.destroy();cancelled.resolve(undefined);await flushLyrics();assert.deepEqual(stopped.requests,[]);
 const cached=await setupLyricsPrefetch({queue:['B'],cache:new Map([['B',prefetchLyrics('B')]])});
 try {
  cached.prefetch();await flushLyrics();cached.load('B',[]);await flushLyrics();
  assert.deepEqual(cached.requests,[]);assert.equal(cached.state().SongLyricsFromCache,true);
  assert.equal(cached.metrics[0].source,'cache');
 } finally { cached.destroy(); }
});

test('source policy matches platform and actual type across transports and refreshes unknown provenance',async()=>{
 const code=await read('../Spices/Spicetify/Services/Player/LyricsPolicy.ts');
 const blocked=evaluate(code,{Abortable,CreateAbortScope},'CachedLyricsBlock');
 for(const Type of ['Syllable','Line','Static'])for(const Transport of ['direct','lyrically']){
  const raw={Type,Source:{Provider:'netease',Transport}},rules=[{provider:'netease',lyricsType:Type}];
  assert.equal(blocked(raw,rules),'manual');
  assert.equal(blocked(raw,[{...rules[0],kind:'auto'}]),'auto');
  assert.equal(blocked(raw,[{provider:'qqmusic',lyricsType:Type}]),undefined);
  assert.equal(blocked(raw,[{provider:'netease',lyricsType:Type==='Line'?'Syllable':'Line'}]),undefined);
  assert.equal(blocked({Type},rules),'manual');assert.equal(blocked({Type},[]),undefined);
 }
});

test('actual policy query handles errors, validates payloads, and bounds stalled bodies to two seconds',async()=>{
 const code=await read('../Spices/Spicetify/Services/Player/LyricsPolicy.ts');
 const raw={Type:'Syllable',Source:{Provider:'qqmusic',Transport:'direct'}};
 const query=fetch=>evaluate(code,{fetch,Abortable,CreateAbortScope,lyricsOrigin},'GetCachedLyricsBlock');
 const parent=new AbortController();
 let requests=0;
 const good=query(async(url,options)=>{requests++;assert.equal(url,'https://lyrics.txw.qzz.io/lyrics-policy/songA');assert.equal(options.cache,'no-store');assert.equal(options.headers,undefined);return Response.json({blocks:[{provider:'qqmusic',lyricsType:'Syllable'}]})});
 assert.equal(await good('songA',raw,parent.signal),'manual');assert.equal(requests,1);
 for(const fetch of [async()=>{throw Error('offline')},async()=>new Response('',{status:503}),async()=>new Response('',{status:404}),async()=>Response.json({}),async()=>Response.json({blocks:[{provider:'qqmusic',lyricsType:'bad'}]})]){
  assert.equal(await query(fetch)('songA',raw,parent.signal),undefined);
 }
 const start=performance.now();let signal;
 assert.equal(await query(async(_url,options)=>{signal=options.signal;return {ok:true,json:()=>new Promise(()=>{})}})('songA',raw,parent.signal),undefined);
 assert.equal(signal.aborted,true);assert.ok(performance.now()-start>=1900);assert.ok(performance.now()-start<3500);
 const cancelled=new AbortController();const pending=query(()=>new Promise(()=>{}))('songA',raw,cancelled.signal);cancelled.abort();await assert.rejects(pending,{name:'AbortError'});
});

test('actual loader removes only blocked track caches, retains unaffected/restored caches, and ignores late policy replies',async()=>{
 const code=await read('../Spices/Spicetify/Services/Player/mod.ts');
 const loader=lyricsLoader(code);
 const policyCode=await read('../Spices/Spicetify/Services/Player/LyricsPolicy.ts');
 const raw={Type:'Syllable',StartTime:0,EndTime:1,Content:[],Source:{Provider:'qqmusic',Transport:'direct'},RequestId:'old',LyricsHash:'oldhash'};
 const fresh={Type:'Line',StartTime:0,EndTime:1,Content:[],Source:{Provider:'netease',Transport:'lyrically'},RequestId:'new',LyricsHash:'newhash'};
 function setup(blocks, replacement=Response.json(fresh)){
  const ready=deferred(),deleted=[],requests=[],cached=[],transforms=[];
  const fetch=async(url,options)=>{
   requests.push(url);
   if(url.includes('/lyrics-policy/'))return {ok:true,json:async()=>({blocks:await blocks})};
   assert.equal(options.headers['X-Spotify-App-Platform'],'Win32_x86_64');return replacement;
  };
  const shouldRefresh=evaluate(policyCode,{fetch,Abortable,CreateAbortScope,lyricsOrigin},'GetCachedLyricsBlock');
  const state=evaluate('let Song=initialSong,SongLyrics,SongProviderLyrics,SongLyricsFromCache=false,HaveSongLyricsLoaded=false;'+loader,
   {initialSong:{Type:'Streamed',Id:'songA'},PlayerMaid:{Give(){}},SpotifyPlayer:{data:{nextItems:[]}},GetCachedLyricsBlock:shouldRefresh,FetchLyrics:fetch,
    ProviderLyricsStore:{GetItem:async()=>structuredClone(raw),DeleteItem:async id=>{deleted.push('raw:'+id)},SetItem:async(id,value)=>{cached.push(value)}},
    TransformedLyricsStore:{GetItem:async()=>({...raw,Language:'eng'}),DeleteItem:async id=>{deleted.push('transformed:'+id)},SetItem:async()=>{}},
    BuildLyricsRequestURL:()=> 'https://lyrics.txw.qzz.io/lyrics/songA',TransformProviderLyrics:async value=>{transforms.push(value);return {...structuredClone(value),Language:'eng'}},SongLyricsLoadedSignal:{Fire:()=>ready.resolve()},
    SpotifyPlatform:{PlatformData:{app_platform:'Win32_x86_64'},version:'test'},GetSpotifyAccessToken:async()=> 'token',ResolveAppleMusicId:async()=>undefined,
    Abortable,CreateAbortScope,LyricsCacheExpiration:()=>{},Delay:async()=>{}},
   '({load:LoadSongLyrics,state:()=>({SongLyrics,SongProviderLyrics,SongLyricsFromCache}),switch:()=>{Song={Type:"Local",Id:"songB"};LoadSongLyrics()}})');
  return {...state,ready:ready.promise,deleted,requests,cached,transforms};
 }
 const blocked=setup([{provider:'qqmusic',lyricsType:'Syllable'}]);blocked.load();await blocked.ready;assert.equal(blocked.state().SongLyricsFromCache,true);await flushLyrics();
 assert.deepEqual(blocked.deleted,['raw:songA','transformed:songA']);assert.equal(blocked.state().SongLyricsFromCache,false);assert.equal(blocked.state().SongLyrics.RequestId,'new');assert.deepEqual(blocked.cached,[fresh]);assert.equal(blocked.transforms.length,1);
 for(const rules of [[],[{provider:'qqmusic',lyricsType:'Line'}],[{provider:'netease',lyricsType:'Syllable'}]]){
  const retained=setup(rules);retained.load();await retained.ready;await flushLyrics();assert.deepEqual(retained.deleted,[]);assert.equal(retained.requests.length,1);assert.equal(retained.transforms.length,0);assert.equal(retained.state().SongLyricsFromCache,true);
 }
 for (const kind of ['auto', 'manual']) {
  const empty = new Response('', { headers: { 'X-Lyrics-Result': 'none' } });
  const app = setup([{provider:'qqmusic',lyricsType:'Syllable',kind}], empty);
  app.load();
  await app.ready;
  await flushLyrics();
  assert.equal(app.requests.length, 2);
  assert.equal(app.state().SongLyrics?.RequestId, kind === 'auto' ? 'old' : undefined);
  if (kind === 'auto') assert.deepEqual(app.cached, []);
 }
 const late=deferred(),stale=setup(late.promise);stale.load();await new Promise(resolve=>setImmediate(resolve));stale.switch();late.resolve([{provider:'qqmusic',lyricsType:'Syllable'}]);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(stale.state().SongProviderLyrics,undefined);assert.deepEqual(stale.deleted,[]);
});

test('explicit lyrics retry immediately publishes loading and clears stale provenance on failure', async () => {
  const app = await setupLyricsPrefetch({ queue: [] });
  try {
    app.load('A', [], true);
    assert.equal(app.published.length, 1);
    assert.equal(app.published[0].HaveSongLyricsLoaded, false);
    assert.equal(app.published[0].SongProviderLyrics, undefined);
    await flushLyrics();
    app.requests[0].reject(Error('offline'));
    await flushLyrics();
    assert.equal(app.state().HaveSongLyricsLoaded, true);
    assert.equal(app.state().SongProviderLyrics, undefined);
  } finally { app.destroy(); }
});
