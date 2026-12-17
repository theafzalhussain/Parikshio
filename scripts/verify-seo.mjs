import assert from 'node:assert/strict';
const base=process.argv[2] || 'http://localhost:3000';
const site='https://www.parikshio.tech';
async function get(path){
  const r=await fetch(new URL(path,base),{redirect:'manual',signal:AbortSignal.timeout(30000)});
  assert.equal(r.status,200,path+' status '+r.status);
  if(!['/login','/signup','/forgot-password'].includes(path))assert(!/noindex/i.test(r.headers.get('x-robots-tag')||''),path);
  return r.text();
}
const map=await get('/sitemap.xml');
const urls=[...map.matchAll(/<loc>(.*?)<\/loc>/g)].map(m=>m[1]);
assert.equal(new Set(urls).size,10);
assert.equal(urls.length,10);
assert((await get('/robots.txt')).includes(site+'/sitemap.xml'));
const titles=new Set(), descriptions=new Set(), links=new Set();
for(const url of urls){
  const {origin,pathname}=new URL(url);
  assert.equal(origin,site);
  const html=await get(pathname);
  const title=html.match(/<title>(.*?)<\/title>/)?.[1];
  const desc=html.match(/<meta name="description" content="([^"]+)"/)?.[1];
  assert(title && desc && !titles.has(title) && !descriptions.has(desc),pathname+' metadata');
  titles.add(title);descriptions.add(desc);
  assert.equal((html.match(/<h1[ >]/g)||[]).length,1,pathname+' h1');
  assert(!/<meta name="(?:googlebot|robots)"[^>]*noindex/i.test(html),pathname);
  for(const re of [/<link rel="canonical" href="([^"]+)"/g,/<meta property="og:url" content="([^"]+)"/g]){
    const matches=[...html.matchAll(re)];
    assert.equal(matches.length,1,pathname);
    assert.equal(new URL(matches[0][1]).href,url,pathname);
  }
  const schema=[...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m=>JSON.parse(m[1]));
  if(pathname.startsWith('/guides/'))assert(JSON.stringify(schema).includes('BreadcrumbList'));
  for(const m of html.matchAll(/<a [^>]*href="(\/[^"#?]*)"/g)) links.add(m[1]);
  console.log('OK',pathname,title);
}
for(const url of urls) assert(links.has(new URL(url).pathname),'No inbound link '+url);
for(const p of ['/login','/signup','/forgot-password']){
  assert(/<meta name="robots"[^>]*noindex/.test(await get(p)),p);
}
console.log('SEO checks passed');
