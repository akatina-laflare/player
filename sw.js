/* Studio Player: service worker minimo per installare l'app (computer e Android) e aprirla subito.
   L'apertura normale usa la copia salvata, senza aspettare la rete; intanto ne cerca una più nuova.
   Gli aggiornamenti li applica il player stesso (?u=versione), e gli indirizzi con parametri passano sempre dalla rete.
   Audio e servizi cloud non passano di qui. */
const C='studio-shell-v2';
const ver=t=>+((t.match(/const APP_VER='(\d+)'/)||[])[1]||0);
/* salva la pagina solo se è valida e non più vecchia di quella che c'è */
async function keep(res){if(!res||!res.ok)return;const t=await res.clone().text(),v=ver(t);if(!v)return;const c=await caches.open(C),o=await c.match('./');if(o&&ver(await o.text())>v)return;await c.put('./',res)}
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['./','manifest.webmanifest','icon-192.png','icon-512.png'])).catch(()=>{}))});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(n=>n.startsWith('studio-shell-')&&n!==C).map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const r=e.request;if(r.mode!=='navigate')return;const u=new URL(r.url),home=new URL('./',self.location).pathname;
  if(u.pathname!==home&&u.pathname!==home+'index.html')return;
  const net=()=>fetch(r).then(res=>{e.waitUntil(keep(res.clone()));return res});
  const saved=()=>caches.open(C).then(c=>c.match('./'));
  if(u.search){e.respondWith(net().catch(()=>saved().then(m=>m||Response.error())));return}
  e.respondWith(saved().then(m=>{if(!m)return net();e.waitUntil(fetch(home,{cache:'no-cache'}).then(keep).catch(()=>{}));return m}))});
