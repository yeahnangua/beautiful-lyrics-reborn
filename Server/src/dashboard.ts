import { webTheme } from "./web-theme";

// Compact public statistics page. Detailed aggregates remain available through /stats.
export const dashboardHtml = /* html */ `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>歌词统计 · Beautiful Lyrics Reborn</title>
<style>
  ${webTheme}
  *{box-sizing:border-box}html{background:var(--bg)}body{margin:0;color:var(--ink);font:14px/1.6 var(--font);-webkit-font-smoothing:antialiased;background:radial-gradient(ellipse at 50% 0,#24212a70,transparent 650px);min-height:100vh}[hidden]{display:none!important}h1,h2,p{margin:0}button,a{font:inherit;outline-offset:4px}button:focus-visible,a:focus-visible{outline:2px solid var(--gold)}a{color:var(--muted);text-decoration:none}a:hover{color:var(--gold)}button{cursor:pointer}::selection{background:#6a543a}
  .page{max-width:1000px;margin:0 auto;padding:46px 32px 24px}header{display:flex;justify-content:space-between;align-items:center;gap:24px;margin-bottom:28px}.brand{font-size:12px;letter-spacing:2px;color:var(--gold);margin-bottom:7px}h1{font-size:27px;font-weight:550;letter-spacing:-.7px}.subtitle{font-size:12px;color:var(--muted);margin-top:6px}.ranges{display:flex;gap:3px;padding:4px;background:#1c1e24;border:1px solid var(--line);border-radius:10px;flex-shrink:0}.ranges button{border:0;background:transparent;color:var(--muted);padding:8px 15px;border-radius:6px;font-size:12px;transition:background .2s,color .2s}.ranges button:hover{color:var(--ink)}.ranges button[aria-pressed=true]{background:#eac17c;color:#24201a;font-weight:600}
  .overview{display:grid;grid-template-columns:1.12fr 1fr;border:1px solid var(--line);border-radius:18px;background:linear-gradient(120deg,#202026,#191b20 65%);overflow:hidden;margin-bottom:20px}.distribution{display:flex;align-items:center;gap:27px;padding:32px}.ring{width:184px;height:184px;position:relative;flex-shrink:0}.ring:before{content:'';position:absolute;inset:20px;border-radius:50%;background:#eac17b05;box-shadow:0 0 45px #eac17b0a}.ring svg{width:100%;height:100%;transform:rotate(-90deg);animation:settle 1.2s cubic-bezier(.16,1,.3,1) both;overflow:visible}.ring circle{fill:none;stroke-width:11}.ring .arc{animation:draw 1.1s cubic-bezier(.22,.7,.2,1) both}.ring-center{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;animation:appear 1s .2s both;pointer-events:none}.ring-center strong{font-size:33px;font-weight:500;letter-spacing:-1.4px;font-variant-numeric:tabular-nums}.ring-center span{font-size:12px;color:var(--muted);margin-top:2px}.legend{display:grid;gap:14px;flex:1;min-width:108px}.legend-row{display:grid;grid-template-columns:auto 1fr auto;gap:7px;align-items:center;font-size:12px}.dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex-shrink:0}.legend-row span{color:var(--muted)}.legend-row b{font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
  .numbers{display:grid;grid-template-columns:1fr 1fr;gap:0;padding:24px 24px 24px 0}.number{padding:13px 20px;min-width:0}.number:first-child{grid-column:1/-1}.number:nth-child(-n+3){border-bottom:1px solid var(--line)}.number:nth-child(even){border-right:1px solid var(--line)}.number small{display:block;color:var(--muted);font-size:12px}.number strong{display:block;font-size:27px;line-height:1.4;font-weight:500;letter-spacing:-.7px;margin-top:8px;font-variant-numeric:tabular-nums}.number .empty{font-size:20px;color:var(--muted);letter-spacing:0}.number p{font-size:12px;color:var(--muted);margin-top:4px}
  .bottom{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(0,1fr);align-items:start;gap:20px}.panel{border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);overflow:hidden}.panel-head{display:flex;align-items:center;justify-content:space-between;padding:20px 22px 17px;gap:12px}h2{font-size:14px;font-weight:550}.panel-head span{font-size:12px;color:var(--muted)}.table-wrap{overflow-x:auto;scrollbar-width:thin}table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}th{text-align:right;font-size:12px;font-weight:400;color:var(--muted);padding:8px 10px;background:#ffffff02}td{text-align:right;padding:13px 10px;border-top:1px solid #292c32}th:first-child,td:first-child{text-align:left}.provider{font-weight:500}.transport{display:inline-block;font-size:12px;color:var(--muted);margin-left:6px;padding:1px 5px;border-radius:4px;background:#ffffff05}.success{color:var(--green)}.empty-state{color:var(--muted);padding:26px 22px;font-size:12px}.full-numbers{display:grid;grid-template-columns:1fr 1fr;padding:0 22px 19px;gap:16px}.full-numbers strong{display:block;font-size:27px;font-weight:500;letter-spacing:-.6px;font-variant-numeric:tabular-nums}.full-numbers span{font-size:12px;color:var(--muted)}.modes{border-top:1px solid var(--line);padding:16px 22px}.modes-label{color:var(--muted);font-size:12px;margin-bottom:10px}.mode-tags{display:flex;gap:7px;flex-wrap:wrap}.mode-tag{font-size:12px;padding:4px 8px;border:1px solid #3a3d45;border-radius:5px;color:#c6c8ce;text-transform:capitalize}.mode-tag b{font-size:12px;color:var(--muted);font-weight:400;margin-left:7px}.note{font-size:12px;line-height:1.8;color:var(--muted);margin-top:17px}.note span{color:var(--muted)}footer{display:flex;align-items:center;justify-content:space-between;gap:16px;border-top:1px solid var(--line);margin-top:24px;padding-top:16px;font-size:12px;color:var(--muted)}.state{padding:68px 24px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:var(--radius)}.state button{border:1px solid var(--line);color:var(--ink);background:var(--panel);border-radius:6px;padding:6px 14px;font-size:12px;margin-left:12px}
  @keyframes draw{from{stroke-dasharray:0 500;opacity:0}to{opacity:1}}@keyframes settle{from{transform:rotate(-125deg)}to{transform:rotate(-90deg)}}@keyframes appear{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:translateY(0)}}
  @media(max-width:900px){.distribution{padding:26px 22px;gap:20px}.ring{width:155px;height:155px}.numbers{padding:18px 18px 18px 0}.number{padding:12px 14px}.number strong{font-size:24px}.ring-center strong{font-size:29px}.legend{min-width:100px}}
  @media(max-width:720px){.page{padding:28px 22px 22px}.overview{grid-template-columns:1fr}.distribution{padding:30px;justify-content:center;gap:35px}.ring{width:180px;height:180px}.legend{flex:0 1 160px}.numbers{padding:0 20px 18px;border-top:1px solid var(--line)}.number{padding:20px 16px 14px}.number:nth-child(-n+2){border-bottom:1px solid var(--line)}.bottom{grid-template-columns:1fr;gap:16px}.full-numbers{padding-bottom:16px}.modes{padding:14px 22px}.page h1{font-size:25px}.number strong{font-size:27px}header{flex-wrap:wrap;gap:18px;margin-bottom:22px}.ranges button{padding:7px 16px}footer{align-items:start;line-height:1.8}.note{margin-top:15px}}
  @media(max-width:390px){.page{padding:25px 18px 18px}.distribution{padding:26px 20px;gap:14px}.ring{width:clamp(106px,35vw,142px);height:clamp(106px,35vw,142px)}.legend{min-width:104px;gap:13px}.ring-center strong{font-size:29px}.numbers{padding-left:12px;padding-right:12px}th,td{padding-left:6px;padding-right:6px}td:first-child{white-space:normal}.transport{margin-left:0}}
  .trend{border-top:1px solid var(--line);padding:16px 22px}.trend svg{display:block;width:100%;height:72px}.trend rect{fill:var(--gold)}.trend-range{display:flex;justify-content:space-between;color:var(--muted);font-size:12px;margin-top:5px}
  @media(prefers-reduced-motion:reduce){*,*:before{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<div class="page">
  <header><div><div class="brand">BEAUTIFUL LYRICS REBORN</div><h1>歌词服务统计</h1><p class="subtitle" id="totalLine">正在获取统计…</p></div><div class="ranges" id="ranges" role="group" aria-label="统计时间范围"><button data-days="7" aria-pressed="false">7 天</button><button data-days="30" aria-pressed="true">30 天</button><button data-days="90" aria-pressed="false">90 天</button></div></header>
  <div class="state" id="state" role="status">正在获取统计…</div>
  <main id="main" hidden><div id="details"></div></main>
  <footer><span>匿名汇总 · 采样估算 · 上报可能丢失</span><a href="/stats" target="_blank" rel="noopener">完整数据 ↗</a></footer>
</div>
<script>
  const $=id=>document.getElementById(id);
  const num=value=>Number.isFinite(Number(value))?Number(value):0;
  const count=value=>Math.round(num(value)).toLocaleString('zh-CN');
  const sum=rows=>rows.reduce((n,r)=>n+num(r.count),0);
  const pct=(n,total)=>total>0?(100*n/total).toFixed(1)+'%':'暂无数据';
  const ms=value=>value==null||value===''||!Number.isFinite(Number(value))?'暂无数据':Math.round(Number(value)).toLocaleString('zh-CN')+' ms';
  const node=(tag,text,parent,cls)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;if(parent)parent.append(el);return el;};
  const svgNode=(tag,attrs,parent)=>{const el=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const[key,value]of Object.entries(attrs))el.setAttribute(key,String(value));parent.append(el);return el;};
  function render(data){
    const root=$('details');root.replaceChildren();$('main').hidden=false;$('state').hidden=true;$('totalLine').textContent='近 '+data.days+' 天 · 按 UTC 日期汇总';
    const total=num(data.total),metrics=data.metrics||{},client=metrics.client||[],loads=client.filter(r=>r.kind==='lyrics_load');const hits=sum(loads.filter(r=>r.source==='cache'||r.source==='prefetch'));const latency=(metrics.latency||[]).find(r=>r.kind==='lyrics_display');
    const cacheQueries=(metrics.cache||[]).filter(r=>/^workers-cache-v[1-9][0-9]*$/.test(r.cacheVersion||'')&&r.outcome!=='cancelled'&&['hit','miss','bypass','unknown'].includes(r.cache));
    const serverHits=sum(cacheQueries.filter(r=>r.cache==='hit')),serverTotal=sum(cacheQueries);
    const withLyrics=cacheQueries.filter(r=>r.outcome==='success');
    const positiveRate=pct(sum(withLyrics.filter(r=>r.cache==='hit')),sum(withLyrics));
    const overview=node('section',undefined,root,'overview');overview.setAttribute('aria-label','统计概览');const distribution=node('div',undefined,overview,'distribution');const ring=node('div',undefined,distribution,'ring');const svg=svgNode('svg',{viewBox:'0 0 180 180',role:'img','aria-label':'歌词类型分布'},ring);const radius=72,c=2*Math.PI*radius;
    svgNode('circle',{cx:90,cy:90,r:radius,stroke:'#30323a'},svg);const legend=node('div',undefined,distribution,'legend');let offset=0;
    const keys=['syllable','line','static','none'],names=['逐字歌词','逐行歌词','纯文本','无歌词'],colors=['var(--gold)','var(--blue)','var(--green)','var(--none)'];
    keys.forEach((key,i)=>{const n=total?num(data[key]?.count):0,f=total?n/total:0;if(f>0){const arc=svgNode('circle',{cx:90,cy:90,r:radius,stroke:colors[i],'stroke-dasharray':Math.max(0,f*c-(f<1?4:0))+' '+c,'stroke-dashoffset':-offset,class:'arc'},svg);arc.style.animationDelay=(i*.08)+'s';}offset+=f*c;const row=node('div',undefined,legend,'legend-row');node('i',undefined,row,'dot').style.background=colors[i];node('span',names[i],row);node('b',total?pct(n,total):'—',row);row.title=count(n)+' 次';});
    const center=node('div',undefined,ring,'ring-center');node('strong',total?pct(num(data.syllable?.count),total):'—',center);node('span','逐字占比',center);
    const numbers=node('div',undefined,overview,'numbers');for(const[label,value,note]of[
      ['接口请求',count(total),'含后两首预取'],
      ['客户端缓存',metrics.available?pct(hits,sum(loads)):'暂无数据','本地缓存与预取复用'],
      ['服务端缓存率',metrics.available?pct(serverHits,serverTotal):'暂无数据',metrics.available&&serverTotal>0?'有歌词结果命中 '+positiveRate:'Worker 缓存跨版本累计'],
      ['平均等待',ms(latency?.avgMs),'歌词首次显示'],
      ['平均请求耗时',ms((metrics.latency||[]).find(r=>r.kind==='request')?.avgMs),'服务端处理时间']
    ]){const item=node('div',undefined,numbers,'number');node('small',label,item);node('strong',value,item,value==='暂无数据'?'empty':undefined);node('p',note,item);}
    const bottom=node('div',undefined,root,'bottom');const sources=node('section',undefined,bottom,'panel');const sourceHead=node('div',undefined,sources,'panel-head');node('h2','歌词来源',sourceHead);node('span','不含取消与屏蔽',sourceHead);
    const groups=new Map();for(const row of metrics.providers||[]){const key=row.provider+' / '+row.transport,g=groups.get(key)||{provider:row.provider,transport:row.transport,valid:0,success:0,selected:0};if(['success','none','failed','timeout'].includes(row.outcome))g.valid+=num(row.count);if(row.outcome==='success')g.success+=num(row.count);g.selected+=num(row.selected);groups.set(key,g);}
    const providers=[...groups.values()].filter(g=>g.valid>0).sort((a,b)=>b.selected-a.selected||b.valid-a.valid);const totalSelected=providers.reduce((n,r)=>n+r.selected,0);const providerNames={qqmusic:'QQ 音乐',netease:'网易云音乐',kugou:'酷狗音乐',musixmatch:'Musixmatch',spotify:'Spotify',amlldb:'AMLL DB',lrclib:'LRCLIB',spicylyrics:'Spicy Lyrics',applemusic:'Apple Music','lrc.red':'lrc.red',betterlyrics:'Better Lyrics','betterlyrics-qq':'Better Lyrics QQ','betterlyrics-kugou':'Better Lyrics 酷狗',unison:'Unison'};
    if(!providers.length)node('p','暂无数据',sources,'empty-state');else{const wrap=node('div',undefined,sources,'table-wrap'),table=node('table',undefined,wrap);const head=node('tr',undefined,node('thead',undefined,table));['来源','成功率','采用占比','耗时'].forEach(text=>{node('th',text,head).scope='col';});const body=node('tbody',undefined,table);for(const g of providers){const row=node('tr',undefined,body),cell=node('td',undefined,row);node('span',providerNames[g.provider]||g.provider,cell,'provider');node('span',g.transport==='direct'?'直连':g.transport==='lyrically'?'代理':g.transport,cell,'transport');if(g.provider==='musixmatch')node('span','已停用',cell,'transport');node('td',pct(g.success,g.valid),row,'success');node('td',pct(g.selected,totalSelected),row);const l=(metrics.providerLatency||[]).find(r=>r.provider===g.provider&&r.transport===g.transport);node('td',ms(l?.avgMs),row);}}
    const full=node('section',undefined,bottom,'panel');node('h2','全屏使用',node('div',undefined,full,'panel-head'));const fullNumbers=node('div',undefined,full,'full-numbers');const opens=sum(client.filter(r=>r.kind==='fullscreen_load'&&r.outcome==='success')),sessions=sum(client.filter(r=>r.kind==='session')),first=sum(client.filter(r=>r.kind==='fullscreen_first'));for(const[value,label]of[[metrics.available?count(opens):'—','成功打开次数'],[pct(first,sessions),'首次使用 / 会话']]){const item=node('div',undefined,fullNumbers);node('strong',value==='暂无数据'?'—':value,item);node('span',label,item);}
    const modes=node('div',undefined,full,'modes');node('p','常用模式',modes,'modes-label');const modeMap=new Map();for(const row of client.filter(r=>r.kind==='fullscreen_mode'))modeMap.set(row.mode,(modeMap.get(row.mode)||0)+num(row.count));const list=[...modeMap].sort((a,b)=>b[1]-a[1]).slice(0,3);const tags=node('div',undefined,modes,'mode-tags');if(!list.length)node('span','暂无数据',tags,'subtitle');for(const[mode,n]of list){const tag=node('span',mode,tags,'mode-tag');node('b',count(n),tag);}
    renderFullscreenTrend(full, metrics.trend || [], num(data.days));
    node('p',metrics.available?'服务端缓存率 = 命中 ÷ 缓存查询（含未命中、绕过和未知，排除取消）。来源采用占比按实际回源采用次数计算。全屏使用比例按会话事件估算。':'新增体验统计暂不可用，歌词类型统计仍可查看。',root,'note');
  }
  function renderFullscreenTrend(parent, rows, days) {
    const daily = new Map();
    for (const row of rows) {
      if (row.origin === 'client' && row.kind === 'fullscreen_first') daily.set(row.day,(daily.get(row.day)||0)+num(row.count));
    }
    if (!daily.size || days < 1 || days > 90) return;
    const date = new Date();
    const points = Array.from({length:days}, (_, index) => {
      const day = new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate()+index-days+1)).toISOString().slice(0,10);
      return [day,daily.get(day)||0];
    });
    const peak = Math.max(1,...points.map(([,value])=>value));
    const trend = node('div',undefined,parent,'trend');
    node('p','每日首次使用',trend,'modes-label');
    const chart = svgNode('svg',{viewBox:'0 0 360 72',preserveAspectRatio:'none',role:'img','aria-label':'每日首次打开全屏，最高 '+count(peak)+' 次'},trend);
    const step = 360 / days;
    points.forEach(([day,value],index) => {
      const height = 70 * value / peak;
      const bar = svgNode('rect',{x:index*step,y:72-height,width:step*.78,height},chart);
      svgNode('title',{},bar).textContent=day+' · '+count(value)+' 次';
    });
    const range = node('div',undefined,trend,'trend-range');
    node('span',points[0][0].slice(5),range); node('span',points[days-1][0].slice(5),range);
  }
  let revision=0,controller,currentDays=30;
  async function load(days){const current=++revision;currentDays=days;controller?.abort();controller=new AbortController();$('main').hidden=true;$('state').hidden=false;$('state').textContent='正在获取统计…';try{const response=await fetch('/stats?days='+days,{signal:controller.signal});if(!response.ok)throw Error('unavailable');const data=await response.json();if(current===revision)render(data);}catch{if(current!==revision)return;$('state').textContent='暂时无法获取统计';const retry=node('button','重试',$('state'));retry.addEventListener('click',()=>load(currentDays));}}
  $('ranges').addEventListener('click',event=>{const button=event.target.closest('button');if(!button)return;for(const b of $('ranges').querySelectorAll('button'))b.setAttribute('aria-pressed',String(b===button));load(Number(button.dataset.days));});
  load(30);
</script>
</body>
</html>`;
