// Group Delivery Shopify invoice in real headless Chrome: the shopper of an approved group without cards sees the
// order's invoice state in Hebrew, and the payment link only while the service reports it payable (https only, before
// the deadline). The real section markup and assets/group-delivery.js against a fake service; no external request.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {spawn}=require('node:child_process');const {test}=require('node:test');const assert=require('node:assert/strict');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const root=path.join(__dirname,'..');

test('Group Delivery Shopify invoice for the shopper',{timeout:180000},async t=>{
 const exe=process.env.CHROME_PATH||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
 if(!fs.existsSync(exe)){t.skip('Chrome not installed (set CHROME_PATH)');return;}
 const tr=JSON.parse(fs.readFileSync(path.join(root,'locales/he.default.json'),'utf8').replace(/^\s*\/\*[\s\S]*?\*\//,''));
 const g=tr.group_delivery;
 const raw=fs.readFileSync(path.join(root,'sections/group-delivery.liquid'),'utf8');
 const escape=value=>String(value).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
 const labels=Object.fromEntries(Object.entries(g.status).map(([key,value])=>[key.toUpperCase(),value]));
 const errorKeys=Object.fromEntries(raw.match(/assign group_errors = '([^']+)'/)[1].split(',').map(entry=>entry.split(':')));
 const errors=Object.fromEntries(Object.entries(errorKeys).map(([code,key])=>[code,g[key]]));
 const css=raw.match(/{% stylesheet %}([\s\S]*?){% endstylesheet %}/)[1]+fs.readFileSync(path.join(root,'snippets/product-discovery-styles.liquid'),'utf8').match(/{% stylesheet %}([\s\S]*?){% endstylesheet %}/)[1];
 const theme=['theme.css','storefront.css'].map(file=>fs.readFileSync(path.join(root,'assets',file),'utf8')).join('');
 let origin='';
 const markup=()=>raw.slice(raw.indexOf('<fankee-group-delivery'),raw.indexOf('</fankee-group-delivery>')+25)
  .replace(/<script type="application\/json" data-group-labels>[\s\S]*?<\/script>/,'<script type="application/json" data-group-labels>'+JSON.stringify(labels)+'</script>')
  .replace(/<script type="application\/json" data-group-errors>[\s\S]*?<\/script>/,'<script type="application/json" data-group-errors>'+JSON.stringify(errors)+'</script>')
  .replace(/{{ group_delivery_service_url \| escape }}/g,origin+'/')
  .replace(/{{ routes.cart_url }}/g,'/he/cart').replace(/{{ routes.cart_add_url }}/g,'/he/cart/add').replace(/{{ section.id }}/g,'fixture').replace(/{{ request.locale.iso_code }}/g,'he').replace(/{{ shop.domain \| escape }}/g,'example-store.test').replace(/{{ shop.permanent_domain \| escape }}/g,'example.myshopify.com').replace(/{{ request.host \| escape }}/g,'example-store.test')
  .replace(/{{ '([^']+)' \| t[^}]*}}/g,(_m,key)=>escape(key.split('.').reduce((a,k)=>a[k],tr).replace('{{ area }}','__AREA__').replace('{{ count }}','__COUNT__').replace('{{ amount }}','__AMOUNT__').replace('{{ target }}','__TARGET__').replace('{{ old_price }}','__OLD__').replace('{{ new_price }}','__NEW__').replace('{{ old_quantity }}','__OLD__').replace('{{ new_quantity }}','__NEW__').replace('{{ quantity }}','__QUANTITY__').replace('{{ shipping }}','__SHIPPING__').replace('{{ deadline }}','__DEADLINE__')))
  .replace(/{%-?[\s\S]*?-?%}/g,'');
 const page=()=>'<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+theme+css+'</style>'+
  '<script>addEventListener("pageshow",e=>{window.__pageshows=(window.__pageshows||[]).concat(e.persisted)});</script></head><body><main>'+markup()+'</main><p><a id="away" href="/other">דף אחר</a></p><script src="/assets/group-delivery.js" defer></script></body></html>';

 // Fake service: one group (APPROVED or OPEN) and one member; the invoice read answers whatever the test sets.
 const ID='cccccccc-0000-4000-8000-000000000001',TOKEN='5'.repeat(64);
 const line={variantId:'101',title:'אבקת כביסה',quantity:1,storedUnitAgorot:1590,currentUnitAgorot:1590,available:true,restorableQuantity:1,maxAvailableQuantity:100,priceChanged:false,reason:'AVAILABLE'};
 const state={requests:[],status:'APPROVED',invoice:{status:200,body:{invoice:null}},member:{status:'PLEDGED',pledgedTotalAgorot:1590,cartCheck:'OK',cart:[line]}};
 const group=()=>({publicId:ID,areaName:'אשדוד',status:state.status,participantCount:3,currency:'ILS',thresholdAgorot:50000,pledgedTotalAgorot:52000,remainingAmountAgorot:0,progressPercent:100,expiresAt:'2050-01-01T00:00:00.000Z'});
 const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');let body='';req.on('data',c=>body+=c);req.on('end',()=>{
   const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type+';charset=utf-8'});res.end(typeof data==='string'?data:JSON.stringify(data));};
   if(url.pathname.startsWith('/api/v1/'))state.requests.push(req.method+' '+url.pathname);
   if(url.pathname==='/'||url.pathname==='/pages/group-delivery')return send(200,page(),'text/html');
   if(url.pathname==='/assets/group-delivery.js')return send(200,fs.readFileSync(path.join(root,'assets/group-delivery.js'),'utf8'),'text/javascript');
   if(url.pathname==='/he/cart.js')return send(200,{currency:'ILS',total_price:1590,items:[{variant_id:101,quantity:1,properties:{}}]});
   if(url.pathname==='/api/v1/areas')return send(200,{areas:[{publicId:'6f1a2c00-0002-4a00-8000-0000000000a2',name:'אשדוד'}]});
   const token=(req.headers.authorization||'').replace('Bearer ','');
   if(url.pathname==='/api/v1/groups/'+ID)return send(200,{group:group()});
   if(url.pathname==='/api/v1/groups/'+ID+'/member')return token===TOKEN?send(200,{member:state.member}):send(401,{code:'MEMBER_AUTH_REQUIRED'});
   if(url.pathname==='/api/v1/groups/'+ID+'/member/invoice')return token===TOKEN?send(state.invoice.status,state.invoice.body):send(401,{code:'MEMBER_AUTH_REQUIRED'});
   send(404,{code:'NOT_FOUND'});
  });
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
 const prefix='fankee-group-delivery:'+origin+':receipt:';
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'fankee-orders-'));
 let chrome,stderr='';const sockets=new Set();
 try{
  chrome=spawn(exe,['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-extensions','about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']});
  chrome.stderr.on('data',b=>stderr+=b.toString());chrome.on('error',()=>{});
  for(let i=0;i<100&&!/DevTools listening on (ws:\/\/[^\s]+)/.test(stderr);i++)await sleep(100);
  const debug='http://'+new URL(stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)[1]).host;
  // One tab = one CDP connection; tabs can be closed and reopened (a real "close and reopen").
  const openTab=async(width=1280)=>{
   const target=await(await fetch(debug+'/json/new?about:blank',{method:'PUT'})).json();
   const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));sockets.add(ws);
   let id=0;const pending=new Map();
   ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}});
   const call=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
   const ev=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails).slice(0,400));return r.result.value;};
   const wait=async(expression,ms=8000)=>{const end=Date.now()+ms;while(Date.now()<end){try{if(await ev(expression))return;}catch{}await sleep(30);}throw Error('Timeout: '+expression);};
   await call('Page.enable');
   // Geolocation answered by a stub (coarse Ashdod coordinates); the service suggests the area.
   await call('Page.addScriptToEvaluateOnNewDocument',{source:'Object.defineProperty(navigator,"geolocation",{configurable:true,value:{getCurrentPosition(ok){ok({coords:{latitude:31.8,longitude:34.65}});}}});'});
   await call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<768});
   const ready='!!window.widget&&widget.areas?.length>0&&!widget.hasAttribute("aria-busy")';
   const go=async(p='/pages/group-delivery')=>{await call('Page.navigate',{url:origin+p});await wait('document.readyState==="complete"');if(p!=='/other'){await ev('window.widget=document.querySelector("fankee-group-delivery")');await wait(ready);}};
   const close=async()=>{ws.close();sockets.delete(ws);await fetch(debug+'/json/close/'+target.id);};
   return {call,ev,wait,go,close,ready,size:w=>call('Emulation.setDeviceMetricsOverride',{width:w,height:900,deviceScaleFactor:1,mobile:w<768})};
  };
  let tab=await openTab(375);
  await tab.go();
  const key=prefix+ID;
  await tab.ev('localStorage.setItem('+JSON.stringify(key)+','+JSON.stringify(JSON.stringify({publicId:ID,memberToken:TOKEN,savedAt:Date.now()}))+')');
  const view=()=>tab.ev(`(()=>{const box=widget.querySelector("[data-member-invoice]"),link=widget.querySelector("[data-member-invoice-link]");
   return {box:!box.hidden&&!widget.querySelector("[data-member]").hidden,text:widget.querySelector("[data-member-invoice-text]").textContent,link:!link.hidden,href:link.getAttribute("href"),
    height:link.hidden?0:link.getBoundingClientRect().height,dir:getComputedStyle(box).direction}})()`);
  const show=async(invoice,{status=200,group='APPROVED'}={})=>{
   state.status=group;state.invoice={status,body:invoice};state.requests=[];
   await tab.go();
   await tab.wait('widget.group?.publicId==='+JSON.stringify(ID)+'&&!widget.querySelector("[data-mine]").hidden');
   if(group==='APPROVED')await tab.wait('widget.member&&widget.member.invoice!==undefined&&!widget.member.invoiceLoading');
   await sleep(50);
   return view();
  };
  const future=new Date(Date.now()+30*3600000).toISOString(),past=new Date(Date.now()-60000).toISOString();
  const URL_OK='https://example-store.test/12345/invoices/abcdef';
  const base={amountAgorot:64000,shippingAgorot:1500,payBy:future};

  await t.test('OPEN and payable: amount, shipping and deadline, one accessible pay link (RTL, 44px target)',async()=>{
   const v=await show({invoice:{...base,status:'OPEN',invoiceUrl:URL_OK}});
   assert.equal(v.box,true);assert.equal(v.link,true);assert.equal(v.href,URL_OK);
   assert.ok(v.text.includes('640')&&v.text.includes('15'),v.text);assert.ok(!v.text.includes('__'),v.text);
   assert.ok(v.height>=44,'touch target '+v.height);assert.equal(v.dir,'rtl');
   assert.equal(await tab.ev('widget.querySelector("[data-member-invoice-link]").textContent.trim()'),g.invoice_pay);
   assert.equal(await tab.ev('widget.querySelector("[data-member-invoice-link]").getAttribute("rel")'),'noopener noreferrer');
   assert.equal(state.requests.filter(r=>r.endsWith('/member/invoice')).length,1,'read once');
  });
  await t.test('the store myshopify.com domain is accepted too',async()=>{
   const v=await show({invoice:{...base,status:'OPEN',invoiceUrl:'https://example.myshopify.com/1/invoices/x'}});
   assert.deepEqual([v.link,v.href],[true,'https://example.myshopify.com/1/invoices/x']);
  });
  await t.test('every other state: its Hebrew sentence and never a link',async()=>{
   const cases=[['ON_HOLD',g.invoice_on_hold],['PAID',g.invoice_paid],['PENDING',g.invoice_pending],['REVIEW',g.invoice_review],['EXPIRED',g.invoice_expired],['CANCELLED',g.invoice_cancelled]];
   for(const [status,text] of cases){
    const v=await show({invoice:{...base,status}});
    assert.deepEqual([v.box,v.link,v.text],[true,false,text],status);
   }
   // OPEN whose deadline passed in the meantime: no link, the expired sentence.
   const late=await show({invoice:{...base,status:'OPEN',invoiceUrl:URL_OK,payBy:past}});
   assert.deepEqual([late.box,late.link,late.text],[true,false,g.invoice_expired]);
  });
  await t.test('unsafe or malformed answers show nothing; failures keep the receipt; open groups never ask',async()=>{
   for(const invoice of [{...base,status:'OPEN',invoiceUrl:'http://example-store.test/i'},{...base,status:'OPEN',invoiceUrl:'javascript:alert(1)'},{...base,status:'OPEN'},
    {...base,status:'UNPAID'},{...base,status:'OPEN',invoiceUrl:'https://user:pw@example-store.test/i'},{...base,status:'OPEN',invoiceUrl:'https://evil.example/invoices/x'},{...base,status:'OPEN',invoiceUrl:'https://example-store.test:8443/i'},{...base,status:'PAID',amountAgorot:-1}]){
    const v=await show({invoice});
    assert.deepEqual([v.box,v.link],[false,false],JSON.stringify(invoice));
   }
   const none=await show({invoice:null});assert.equal(none.box,false);
   const down=await show({code:'SERVICE_UNAVAILABLE'},{status:503});
   assert.equal(down.box,false);
   assert.ok(await tab.ev('localStorage.getItem('+JSON.stringify(key)+')!==null'),'receipt kept');
   state.status='OPEN';state.requests=[];await tab.go();
   await tab.wait('widget.group?.publicId==='+JSON.stringify(ID)+'&&!widget.querySelector("[data-mine]").hidden');await sleep(200);
   assert.equal(state.requests.filter(r=>r.endsWith('/member/invoice')).length,0,'no invoice read for an open group');
   assert.equal((await view()).box,false);
  });
  await tab.close();
 }finally{
  for(const ws of sockets)try{ws.close();}catch{}
  try{chrome?.kill();}catch{}
  await new Promise(r=>server.close(r));
  for(let i=0;i<20;i++){try{fs.rmSync(profile,{recursive:true,force:true});break;}catch{await sleep(150);}}
 }
});
