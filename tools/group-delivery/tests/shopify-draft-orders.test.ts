// Unit tests for the Shopify Draft Orders client (src/shopify-draft-orders.ts). Shopify is a fake transport: no network,
// no database, no customer data. Every id, amount and link below is synthetic.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ShopifyDraftOrders,ShopifyDraftOrderError,draftReferenceTag,paymentEvidence,TX_READ,type DraftInvoiceInput} from '../src/shopify-draft-orders.js';

const NOW=Date.parse('2026-12-09T10:00:00Z');
const GROUP='11111111-2222-4333-8444-555555555555';
const REF='a1b2c3d4e5f6a7b8c9d0';
const TAG='gd-draft-'+REF;
const DRAFT='gid://shopify/DraftOrder/9001';
const INVOICE='https://example.myshopify.com/1234/invoices/synthetic0secret0token';
const ok=(body:any,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
const scopes=(...handles:string[])=>({data:{currentAppInstallation:{accessScopes:handles.map(handle=>({handle}))}}});
const draftNode=(over:any={})=>({id:DRAFT,name:'#D17',status:'OPEN',ready:true,invoiceUrl:INVOICE,completedAt:null,reserveInventoryUntil:'2026-12-10T10:00:00Z',taxesIncluded:true,
 tags:['group-delivery','group:'+GROUP,TAG],totalPriceSet:{shopMoney:{amount:'153.0',currencyCode:'ILS'}},subtotalPriceSet:{shopMoney:{amount:'138.00'}},
 totalTaxSet:{shopMoney:{amount:'23.34'}},totalShippingPriceSet:{shopMoney:{amount:'15.00'}},
 shippingLine:{title:'משלוח קבוצתי',custom:true,originalPriceSet:{shopMoney:{amount:'15.00'}}},
 lineItems:{nodes:[{quantity:2,variant:{id:'gid://shopify/ProductVariant/11'},originalUnitPriceSet:{shopMoney:{amount:'10.00'}}},
  {quantity:1,variant:{id:'gid://shopify/ProductVariant/12'},originalUnitPriceSet:{shopMoney:{amount:'118.00'}}}]},order:null,...over});
const paidOrder={id:'gid://shopify/Order/5001',name:'#1050',test:false,displayFinancialStatus:'PAID',cancelledAt:null,
 totalPriceSet:{shopMoney:{amount:'153.00',currencyCode:'ILS'}},totalOutstandingSet:{shopMoney:{amount:'0.00'}},
 transactions:[{id:'gid://shopify/OrderTransaction/7001',kind:'SALE',status:'SUCCESS',gateway:'checkout-gateway',manualPaymentGateway:false,test:false,amountSet:{shopMoney:{amount:'153.00',currencyCode:'ILS'}}}]};
const TX={id:'gid://shopify/OrderTransaction/7001',kind:'SALE',status:'SUCCESS',gateway:'checkout-gateway',manual:false,test:false,agorot:15300n,currency:'ILS'};
const input=(over:Partial<DraftInvoiceInput>={}):DraftInvoiceInput=>({reference:REF,groupPublicId:GROUP,areaName:'אזור בדיקה',
 lines:[{variantId:'gid://shopify/ProductVariant/11',quantity:2},{variantId:'gid://shopify/ProductVariant/12',quantity:1}],
 shipping:{title:'משלוח קבוצתי',agorot:1500n},reserveInventoryUntil:new Date(NOW+24*3600_000),...over});

type Sent={operation:string;variables:any;token:string};
// A fake Shopify: answers by operation name with a queue of handlers (or a default), recording every request.
function fakeShopify(handlers:Record<string,((v:any)=>Response|Promise<Response>)[]|((v:any)=>Response|Promise<Response>)>,opts:{token?:()=>string}={}){
 const sent:Sent[]=[];let invalidated=0;
 const http=(async(_url:any,init:any)=>{
  const body=JSON.parse(init.body),operation=/(?:query|mutation) (\w+)/.exec(body.query)![1];
  sent.push({operation,variables:body.variables,token:init.headers['X-Shopify-Access-Token']});
  const h=handlers[operation];
  const next=Array.isArray(h)?h.shift():h;
  if(!next)throw Error('unexpected operation '+operation);
  return next(body.variables,);
 }) as any;
 const auth={accessToken:async()=>opts.token?opts.token():'shpat_synthetic_token_0000',invalidate(){invalidated++;}} as any;
 const client=new ShopifyDraftOrders({domain:'example.myshopify.com',clientId:'client-id-test',clientSecret:'client-secret-not-real-0000',version:'2026-10'},http,200,auth,()=>NOW);
 return {client,sent,get invalidated(){return invalidated;},ops:()=>sent.map(s=>s.operation)};
}
const withScope=(extra:Record<string,any>={})=>({GroupDeliveryDraftScopes:()=>ok(scopes('read_products','write_orders','write_draft_orders')),...extra});
const kind=(k:string,ambiguous?:boolean)=>(e:any)=>{
 assert.ok(e instanceof ShopifyDraftOrderError,'a ShopifyDraftOrderError');assert.equal(e.kind,k);
 if(ambiguous!==undefined)assert.equal(e.ambiguous,ambiguous,'ambiguous flag for '+k);
 assert.ok(!e.message.includes('secret')&&!e.message.includes('invoices'),'no link or body in the error');return true;
};

test('createDraft sends business data only: variants, fixed custom shipping, reference tags, reservation; no customer data',async()=>{
 const f=fakeShopify(withScope({GroupDeliveryDraftCreate:()=>ok({data:{draftOrderCreate:{draftOrder:draftNode(),userErrors:[]}}})}));
 const out=await f.client.createDraft(input());
 assert.deepEqual(f.ops(),['GroupDeliveryDraftScopes','GroupDeliveryDraftCreate'],'scope check before the mutation');
 const sent=f.sent[1].variables.input;
 assert.deepEqual(Object.keys(sent).sort(),['lineItems','note','reserveInventoryUntil','shippingLine','tags'],'exactly these fields (no email, customer, address)');
 assert.deepEqual(sent.lineItems,[{variantId:'gid://shopify/ProductVariant/11',quantity:2},{variantId:'gid://shopify/ProductVariant/12',quantity:1}],'no prices sent: Shopify prices the variants');
 assert.deepEqual(sent.shippingLine,{title:'משלוח קבוצתי',priceWithCurrency:{amount:'15.00',currencyCode:'ILS'}});
 assert.deepEqual(sent.tags,['group-delivery','group:'+GROUP,TAG]);
 assert.equal(sent.reserveInventoryUntil,'2026-12-10T10:00:00Z');
 assert.ok(!JSON.stringify(sent).includes('@'),'nothing email-like');
 assert.equal(out.state,'CREATED');
 if(out.state!=='CREATED')return;
 const d=out.draft;
 assert.equal(d.id,DRAFT);assert.equal(d.status,'OPEN');assert.equal(d.invoiceUrl,INVOICE);
 assert.equal(d.totalAgorot,15300n,'"153.0" parses as 153.00');assert.equal(d.subtotalAgorot,13800n);assert.equal(d.shippingAgorot,1500n);assert.equal(d.taxAgorot,2334n);
 assert.deepEqual(d.shippingLine,{title:'משלוח קבוצתי',custom:true,agorot:1500n});
 assert.deepEqual(d.lines,[{variantId:'gid://shopify/ProductVariant/11',quantity:2,unitAgorot:1000n},{variantId:'gid://shopify/ProductVariant/12',quantity:1,unitAgorot:11800n}]);
 assert.equal(d.linesTruncated,false);assert.equal(d.order,null);assert.equal(d.currency,'ILS');
});

test('scope: write_draft_orders and read_products are required before any mutation; success is cached, ACCESS_DENIED clears it',async()=>{
 const missing=fakeShopify({GroupDeliveryDraftScopes:()=>ok(scopes('write_orders'))});
 await assert.rejects(missing.client.createDraft(input()),kind('SCOPE_MISSING',false));
 await assert.rejects(missing.client.deleteDraft(DRAFT),kind('SCOPE_MISSING',false));
 assert.deepEqual(missing.ops(),['GroupDeliveryDraftScopes','GroupDeliveryDraftScopes'],'no mutation sent; a failed check is not cached');
 // Regression (production 2026-12-09): without read_products the draft was created but could not be read back.
 const noProducts=fakeShopify({GroupDeliveryDraftScopes:()=>ok(scopes('write_orders','write_draft_orders'))});
 await assert.rejects(noProducts.client.createDraft(input()),kind('SCOPE_MISSING',false));
 assert.deepEqual(noProducts.ops(),['GroupDeliveryDraftScopes'],'no draft created without read_products');
 // ...but deletion (owner cancel, expired deadline) still works: a payable draft is never stranded by a lost read_products.
 const deleteOnly=fakeShopify({GroupDeliveryDraftScopes:()=>ok(scopes('write_orders','write_draft_orders')),
  GroupDeliveryDraftDelete:()=>ok({data:{draftOrderDelete:{deletedId:DRAFT,userErrors:[]}}})});
 assert.deepEqual(await deleteOnly.client.deleteDraft(DRAFT),{state:'DELETED'});
 assert.deepEqual(deleteOnly.ops(),['GroupDeliveryDraftScopes','GroupDeliveryDraftDelete']);
 const writeProducts=fakeShopify({GroupDeliveryDraftScopes:()=>ok(scopes('write_products','write_draft_orders')),
  GroupDeliveryDraftCreate:()=>ok({data:{draftOrderCreate:{draftOrder:draftNode(),userErrors:[]}}})});
 assert.equal((await writeProducts.client.createDraft(input())).state,'CREATED','write_products implies read access');
 const f=fakeShopify(withScope({
  GroupDeliveryDraftCreate:[()=>ok({data:{draftOrderCreate:{draftOrder:draftNode(),userErrors:[]}}}),
   ()=>ok({data:{draftOrderCreate:null},errors:[{message:'denied',extensions:{code:'ACCESS_DENIED'}}]})],
  GroupDeliveryDraftDelete:()=>ok({data:{draftOrderDelete:{deletedId:DRAFT,userErrors:[]}}})}));
 await f.client.createDraft(input());
 await assert.rejects(f.client.createDraft(input()),kind('NOT_EXECUTED',false));
 await f.client.deleteDraft(DRAFT);
 assert.deepEqual(f.ops(),['GroupDeliveryDraftScopes','GroupDeliveryDraftCreate','GroupDeliveryDraftCreate','GroupDeliveryDraftScopes','GroupDeliveryDraftDelete']);
});

test('createDraft userErrors: REJECTED (definitive) with field paths only, never message text',async()=>{
 const f=fakeShopify(withScope({GroupDeliveryDraftCreate:()=>ok({data:{draftOrderCreate:{draftOrder:null,userErrors:[
  {field:['input','lineItems','0','variantId'],message:'Variant gid://shopify/ProductVariant/11 is out of stock'},{field:null,message:'Something'}]}}})}));
 const out=await f.client.createDraft(input());
 assert.deepEqual(out,{state:'REJECTED',code:'DRAFT_REJECTED',fields:['input.lineItems.0.variantId']});
});

test('createDraft ambiguity: timeout, network, 5xx, bad JSON and unknown top-level errors are ambiguous; 429 and pre-execution errors are not',async()=>{
 const cases:[string,(v:any)=>Response|Promise<Response>,string,boolean][]=[
  ['5xx',()=>ok({},502),'HTTP',true],
  ['bad json',()=>new Response('<html>',{status:200}),'INVALID_RESPONSE',true],
  ['no data',()=>ok({}),'INVALID_RESPONSE',true],
  ['missing payload',()=>ok({data:{draftOrderCreate:null}}),'INVALID_RESPONSE',true],
  ['unknown top-level error with data',()=>ok({data:{draftOrderCreate:{draftOrder:draftNode(),userErrors:[]}},errors:[{message:'x',extensions:{code:'INTERNAL_SERVER_ERROR'}}]}),'INVALID_RESPONSE',true],
  ['throttled before execution',()=>ok({data:{draftOrderCreate:null},errors:[{message:'Throttled',extensions:{code:'THROTTLED'}}]}),'NOT_EXECUTED',false],
  ['429',()=>ok({},429),'NOT_EXECUTED',false],
  ['created without our tag',()=>ok({data:{draftOrderCreate:{draftOrder:draftNode({tags:['group-delivery']}),userErrors:[]}}}),'INVALID_RESPONSE',true],
  ['plain http invoice link',()=>ok({data:{draftOrderCreate:{draftOrder:draftNode({invoiceUrl:'http://example.myshopify.com/x'}),userErrors:[]}}}),'INVALID_RESPONSE',true],
  ['completed without order',()=>ok({data:{draftOrderCreate:{draftOrder:draftNode({status:'COMPLETED'}),userErrors:[]}}}),'INVALID_RESPONSE',true],
  ['negative total',()=>ok({data:{draftOrderCreate:{draftOrder:draftNode({totalPriceSet:{shopMoney:{amount:'-1.00',currencyCode:'ILS'}}}),userErrors:[]}}}),'INVALID_RESPONSE',true],
 ];
 for(const [name,handler,expected,ambiguous] of cases){
  const f=fakeShopify(withScope({GroupDeliveryDraftCreate:handler}));
  await assert.rejects(f.client.createDraft(input()),kind(expected,ambiguous),name);
 }
 const network=fakeShopify(withScope({GroupDeliveryDraftCreate:()=>{throw new TypeError('fetch failed');}}));
 await assert.rejects(network.client.createDraft(input()),kind('NETWORK',true));
 const slow=fakeShopify(withScope({GroupDeliveryDraftCreate:()=>new Promise<Response>(()=>{})}));
 // The fake never answers; the client aborts after its 200 ms timeout. The fake ignores the signal, so emulate fetch:
 const realHttp=(slow.client as any).http;
 (slow.client as any).http=(url:any,init:any)=>new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')));realHttp(url,init).then(resolve,reject);});
 await assert.rejects(slow.client.createDraft(input()),kind('TIMEOUT',true));
});

test('401: one fresh token and one retry; a second 401 is AUTH and nothing is repeated beyond that',async()=>{
 let n=0;
 const f=fakeShopify(withScope({GroupDeliveryDraft:[()=>ok({},401),()=>ok({data:{draftOrder:draftNode()}})]}),{token:()=>'shpat_synthetic_token_'+(++n)});
 assert.equal((await f.client.draft(DRAFT))?.id,DRAFT);
 assert.equal(f.invalidated,1);assert.notEqual(f.sent[0].token,f.sent[1].token);
 const g=fakeShopify(withScope({GroupDeliveryDraft:[()=>ok({},401),()=>ok({},401)]}));
 await assert.rejects(g.client.draft(DRAFT),kind('AUTH',false));
 assert.equal(g.sent.length,2);
});

test('notAfter: a mutation whose deadline passed is never put on the wire (NOT_SENT)',async()=>{
 const f=fakeShopify(withScope({}));
 await assert.rejects(f.client.createDraft(input(),NOW-1),kind('NOT_SENT',false));
 await assert.rejects(f.client.deleteDraft(DRAFT,NOW-1),kind('NOT_SENT',false));
 assert.deepEqual(f.ops(),['GroupDeliveryDraftScopes'],'only the read-only scope check was sent');
});

test('invalid input is refused before any request',async()=>{
 const f=fakeShopify(withScope({}));
 const bad:Partial<DraftInvoiceInput>[]=[
  {reference:'SHORT'},{reference:'UPPERCASEREFERENCE1'},{reference:'a'.repeat(32)},{groupPublicId:'not-a-uuid'},{areaName:' '},
  {lines:[]},{lines:[{variantId:'gid://shopify/Product/1',quantity:1}]},{lines:[{variantId:'gid://shopify/ProductVariant/11',quantity:0}]},
  {lines:[{variantId:'gid://shopify/ProductVariant/11',quantity:1.5}]},
  {lines:[{variantId:'gid://shopify/ProductVariant/11',quantity:1},{variantId:'gid://shopify/ProductVariant/11',quantity:1}]},
  {shipping:{title:'',agorot:0n}},{shipping:{title:'x',agorot:-1n}},{shipping:{title:'x',agorot:1500 as any}},
  {reserveInventoryUntil:new Date(NOW)},{reserveInventoryUntil:new Date('invalid')},
 ];
 for(const over of bad)await assert.rejects(f.client.createDraft(input(over)),/Invalid/,JSON.stringify(over,(_k,v)=>typeof v==='bigint'?String(v):v));
 assert.throws(()=>draftReferenceTag('../x'));assert.equal(draftReferenceTag(REF),TAG);assert.ok(TAG.length<=40);
 await assert.rejects(f.client.draft('gid://shopify/Order/1'),/Invalid draft order id/);
 await assert.rejects(f.client.deleteDraft('1'),/Invalid draft order id/);
 assert.equal(f.sent.length,0);
});

test('draft(): payment verification data; null when the draft no longer exists',async()=>{
 const f=fakeShopify({GroupDeliveryDraft:[
  ()=>ok({data:{draftOrder:draftNode({status:'COMPLETED',completedAt:'2026-12-09T11:00:00Z',invoiceUrl:INVOICE,order:paidOrder})}}),
  ()=>ok({data:{draftOrder:null}}),
  ()=>ok({data:{draftOrder:draftNode({id:'gid://shopify/DraftOrder/9002'})}}),
  ()=>ok({data:{draftOrder:draftNode({lineItems:{nodes:[{quantity:1,variant:null,originalUnitPriceSet:{shopMoney:{amount:'5.00'}}}]}})}}),
 ]});
 const paid=await f.client.draft(DRAFT);
 assert.equal(paid?.status,'COMPLETED');
 assert.deepEqual(paid?.order,{id:'gid://shopify/Order/5001',name:'#1050',financialStatus:'PAID',cancelledAt:null,totalAgorot:15300n,outstandingAgorot:0n,test:false,
  transactions:[TX],transactionsTruncated:false});
 assert.equal(await f.client.draft(DRAFT),null,'deleted draft');
 await assert.rejects(f.client.draft(DRAFT),kind('INVALID_RESPONSE',true),'another draft answered');
 assert.deepEqual((await f.client.draft(DRAFT))?.lines,[{variantId:null,quantity:1,unitAgorot:500n}],'a deleted variant stays visible as null');
 assert.ok(f.ops().every(o=>o==='GroupDeliveryDraft'),'reads need no scope round trip');
});

test('findDraftByReference: exact tag only; two matches need the owner (MULTIPLE_MATCHES)',async()=>{
 const f=fakeShopify({GroupDeliveryDraftByReference:[
  ()=>ok({data:{draftOrders:{nodes:[draftNode({tags:['gd-draft-'+REF+'x']}),draftNode()]}}}),
  ()=>ok({data:{draftOrders:{nodes:[]}}}),
  ()=>ok({data:{draftOrders:{nodes:[draftNode(),draftNode({id:'gid://shopify/DraftOrder/9002'})]}}}),
 ]});
 assert.equal((await f.client.findDraftByReference(REF))?.id,DRAFT,'similar tag ignored');
 assert.equal(f.sent[0].variables.query,'tag:'+TAG);
 assert.equal(await f.client.findDraftByReference(REF),null);
 await assert.rejects(f.client.findDraftByReference(REF),kind('MULTIPLE_MATCHES',false));
});

test('deleteDraft: DELETED only with this deletedId; a refusal is reported, never assumed deleted',async()=>{
 const f=fakeShopify(withScope({GroupDeliveryDraftDelete:[
  ()=>ok({data:{draftOrderDelete:{deletedId:DRAFT,userErrors:[]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:null,userErrors:[{field:null,message:'Draft order cannot be deleted while a checkout is in progress.'}]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:null,userErrors:[{field:['id'],message:'Draft order does not exist'}]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:null,userErrors:[{field:null,message:'Completed draft orders cannot be deleted'}]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:null,userErrors:[{field:null,message:'Something else'}]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:'gid://shopify/DraftOrder/1',userErrors:[]}}}),
  ()=>ok({data:{draftOrderDelete:{deletedId:null,userErrors:[]}}}),
  ()=>ok({},503),
 ]}));
 assert.deepEqual(await f.client.deleteDraft(DRAFT),{state:'DELETED'});
 assert.deepEqual(f.sent[1].variables,{input:{id:DRAFT}});
 assert.deepEqual(await f.client.deleteDraft(DRAFT),{state:'REFUSED',code:'CHECKOUT_IN_PROGRESS'});
 assert.deepEqual(await f.client.deleteDraft(DRAFT),{state:'REFUSED',code:'NOT_FOUND'});
 assert.deepEqual(await f.client.deleteDraft(DRAFT),{state:'REFUSED',code:'COMPLETED'});
 assert.deepEqual(await f.client.deleteDraft(DRAFT),{state:'REFUSED',code:'REJECTED'});
 await assert.rejects(f.client.deleteDraft(DRAFT),kind('INVALID_RESPONSE',true),'another id deleted');
 await assert.rejects(f.client.deleteDraft(DRAFT),kind('INVALID_RESPONSE',true),'no id and no error');
 await assert.rejects(f.client.deleteDraft(DRAFT),kind('HTTP',true));
});

test('ordersByReference: orders carrying the reference tag (a payment around a deletion)',async()=>{
 const order={id:'gid://shopify/Order/5001',name:'#1050',test:false,sourceName:'shopify_draft_order',displayFinancialStatus:'PAID',cancelledAt:null,tags:['group-delivery',TAG],
  totalPriceSet:{shopMoney:{amount:'153.00',currencyCode:'ILS'}},transactions:paidOrder.transactions};
 const f=fakeShopify({GroupDeliveryDraftOrders:[
  ()=>ok({data:{orders:{nodes:[order,{...order,id:'gid://shopify/Order/5002',tags:[TAG+'0']}]}}}),
  ()=>ok({data:{orders:{nodes:Array(5).fill(order)}}}),
  ()=>ok({data:{orders:{nodes:[{...order,displayFinancialStatus:7}]}}}),
 ]});
 assert.deepEqual(await f.client.ordersByReference(REF),[{id:'gid://shopify/Order/5001',name:'#1050',financialStatus:'PAID',cancelledAt:null,totalAgorot:15300n,test:false,sourceName:'shopify_draft_order',transactions:[TX],transactionsTruncated:false}]);
 assert.equal(f.sent[0].variables.query,'tag:'+TAG);
 await assert.rejects(f.client.ordersByReference(REF),kind('MULTIPLE_MATCHES',false),'too many to read: never truncated silently');
 await assert.rejects(f.client.ordersByReference(REF),kind('INVALID_RESPONSE',true));
});

test('paymentEvidence: OrderTransactions read exactly; anything unreadable is reported missing, never as paid',()=>{
 const raw=paidOrder.transactions[0];
 assert.deepEqual(paymentEvidence([raw]),{transactions:[TX],transactionsTruncated:false});
 assert.deepEqual(paymentEvidence([{...raw,gateway:null,manualPaymentGateway:true}]).transactions,[{...TX,gateway:null,manual:true}],'manual payments are reported as such');
 for(const missing of [undefined,null,{},'[]'])assert.deepEqual(paymentEvidence(missing),{transactions:null,transactionsTruncated:false},String(missing));
 for(const bad of [{...raw,id:'7001'},{...raw,kind:3},{...raw,manualPaymentGateway:undefined},{...raw,test:'false'},{...raw,amountSet:{shopMoney:{amount:'-1.00',currencyCode:'ILS'}}},
  {...raw,amountSet:{shopMoney:{amount:'1.005',currencyCode:'ILS'}}},{...raw,amountSet:null},{...raw,gateway:5}])
  assert.equal(paymentEvidence([raw,bad]).transactions,null,JSON.stringify(bad));
 assert.deepEqual(paymentEvidence([]),{transactions:[],transactionsTruncated:false});
 const many=[...Array(TX_READ+1)].map((_,i)=>({...raw,id:'gid://shopify/OrderTransaction/'+(8000+i)}));
 const read=paymentEvidence(many);
 assert.equal(read.transactionsTruncated,true);assert.equal(read.transactions!.length,TX_READ);
});
