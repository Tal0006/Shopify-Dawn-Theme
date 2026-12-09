
import {createHash} from 'node:crypto';
// Error-code contract. Every code the public /api/v1 routes can return is listed here; the storefront
// maps each one in sections/group-delivery.liquid, and tests/contract.test.ts keeps both sides aligned.
export const PUBLIC_ERROR_CODES=['INVALID_INPUT','INVALID_LOCATION','INVALID_CART','INVALID_CONTACT','INVALID_PRICE','INVALID_CART_TOTAL',
 'CART_UNAVAILABLE','SHOPIFY_UNAVAILABLE','GROUP_NOT_FOUND','GROUP_CLOSED','GROUP_FULL','GROUP_LIMIT','LOCATION_OUTSIDE_GROUP',
 'ALREADY_JOINED','MEMBER_AUTH_REQUIRED','RATE_LIMITED','INVALID_HOST','INVALID_ORIGIN','NOT_FOUND','BODY_TOO_LARGE','SERVICE_UNAVAILABLE',
 'INVALID_AREA','INVALID_COORDINATES','EMPTY_CART_CANNOT_UPDATE_PLEDGE','WITHDRAW_CONFIRMATION_REQUIRED',
 'INVALID_OR_EXPIRED_CODE','TOO_MANY_ATTEMPTS','RECOVERY_UNAVAILABLE',
 // Card reservation (Cardcom) and pledge consent.
 'CARD_RESERVATION_REQUIRED','PAYMENT_UNAVAILABLE','CONSENT_REQUIRED','PLEDGE_AMOUNT_CHANGED','RESERVATION_NOT_FOUND','CARD_DATA_NOT_ACCEPTED','CHARGE_IN_PROGRESS',
 // Order lifecycle (migration 018): paid or delivered orders are locked; another order is a separate, explicit request.
 'ORDER_LOCKED','ORDER_EXISTS_IN_CYCLE','DUPLICATE_REQUEST','ORDER_CONFIRMATION_REQUIRED'] as const;
// Merchant-only /admin codes; never shown on the storefront.
export const ADMIN_ERROR_CODES=['LOGIN_FAILED','ADMIN_AUTH_REQUIRED','CSRF_REQUIRED','INVALID_CONTENT_TYPE','APPROVAL_NOT_ALLOWED','AREA_EXISTS','AREA_NOT_FOUND','MEMBER_NOT_FOUND',
 'INVALID_OPERATIONAL_STATUS','OPERATIONAL_TRANSITION_NOT_ALLOWED','COMPLETION_CONFIRMATION_REQUIRED',
 // Business finance (/admin/system).
 'INVALID_TRANSACTION','TRANSACTION_NOT_FOUND','TRANSACTION_EXISTS','DELETE_CONFIRMATION_REQUIRED','RECURRING_OCCURRENCE','RECURRING_INACTIVE','OPS_MANAGED',
 // Renewal of expired groups (src/renewals.ts).
 'INVALID_RECONFIRMATION','PRICE_CHANGED','RENEWAL_NOT_ALLOWED','ALREADY_ACTIVE_ELSEWHERE','CURRENT_GROUP_EXISTS','CARD_GROUP_REQUIRES_CUSTOMER','RECONFIRMATION_REQUIRED','REOPEN_CONFIRMATION_REQUIRED','RENEWAL_CHANGED',
 // Order lifecycle and cycle split (src/orders.ts).
 'INVALID_PAYMENT_RECORD','PAYMENT_ALREADY_RECORDED','SPLIT_NOT_ALLOWED','SPLIT_STATE_CHANGED','SPLIT_CONFIRMATION_REQUIRED','RESTORE_SOURCE_INVALID','TRANSFER_CONFLICT','NO_PAYMENT_RECORD','RELEASE_NOT_ALLOWED',
 // Shopify Draft Order invoices (src/draft-invoices.ts; owner only, behind DRAFT_INVOICES_ENABLED).
 'INVOICES_DISABLED','INVALID_INVOICE_REQUEST','INVOICE_NOT_ALLOWED','INVOICE_NOT_FOUND','INVOICE_PENDING','INVOICE_OPEN','ORDER_ALREADY_PAID','SHIPPING_DIFFERS','SHIPPING_NOT_SET','SHIPPING_LOCKED','INVOICE_HAS_PAYMENT'] as const;
// Cancellation requests (POST /api/v1/cancellations; sections/cancellation-request.liquid maps them). Kept apart from
// PUBLIC_ERROR_CODES, which is the Group Delivery section's contract.
export const CANCELLATION_ERROR_CODES=['INVALID_CANCELLATION','CANCELLATION_UNAVAILABLE','CANCELLATION_REQUEST_NOT_FOUND','CANCELLATION_TRANSITION_NOT_ALLOWED','CANCELLATION_PURGED'] as const;
// Every code the public cancellation endpoint can answer (the storefront form must map each one).
export const CANCELLATION_ENDPOINT_CODES=['INVALID_CANCELLATION','CANCELLATION_UNAVAILABLE','INVALID_INPUT','INVALID_ORIGIN','INVALID_HOST','RATE_LIMITED','BODY_TOO_LARGE','SERVICE_UNAVAILABLE','CARD_DATA_NOT_ACCEPTED','NOT_FOUND'] as const;
// Post-purchase feedback (POST /api/post-purchase-feedback, called by the Thank you page checkout UI extension).
export const FEEDBACK_ERROR_CODES=['INVALID_FEEDBACK','FEEDBACK_UNAVAILABLE','FEEDBACK_AUTH_REQUIRED'] as const;
export type ErrorCode=typeof PUBLIC_ERROR_CODES[number]|typeof ADMIN_ERROR_CODES[number]|typeof CANCELLATION_ERROR_CODES[number]|typeof FEEDBACK_ERROR_CODES[number];
// details: optional safe integers only (e.g. a re-validated amount in agorot), serialized next to code and message.
export class ApiError extends Error {constructor(public status:number,public code:ErrorCode, message='לא ניתן להשלים את הבקשה. יש לבדוק את הפרטים ולנסות שוב.',public details?:Record<string,number>){super(message)}}
export const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const fail=(code:ErrorCode='INVALID_INPUT'):never=>{throw new ApiError(400,code)};
export function text(value:unknown,min:number,max:number):string{
 if(typeof value!=='string'||value.trim().length<min||value.trim().length>max) return fail();
 return value.trim();
}
export function agorot(value:unknown):bigint{
 if(typeof value!=='string'||!/^\d{1,7}(?:\.\d{1,2}0*)?$/.test(value))throw new ApiError(422,'INVALID_PRICE');
 const [whole,fraction='']=value.split('.');
 return BigInt(whole)*100n+BigInt(fraction.slice(0,2).padEnd(2,'0'));
}
// A server-resolved delivery area: the only grouping boundary for searches and joins.
export interface AreaPlace {areaName:string;key:string;areaId:string}
// Shared normalization for locality keys, area slugs and aliases (migrations/002 seeds use the same form).
export const localityKey=(name:string)=>name.normalize('NFKC').toLocaleLowerCase().replace(/[\s'״׳.()-]+/g,' ').trim();
export function placeName(value:unknown):string{
 const name=text(value,2,60);
 if(!/^[\p{L}\p{M}\s'״׳.()-]+$/u.test(name)||!localityKey(name))return fail('INVALID_LOCATION');
 return name;
}
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function areaReference(value:unknown):string{
 if(typeof value!=='string'||!UUID.test(value))throw new ApiError(400,'INVALID_AREA','האזור שנבחר אינו זמין. בחרו אזור מהרשימה.');
 return value;
}
// Nearest-area lookups only: validated, never rounded into storage because they are never stored.
export function coordinates(body:any){
 const lat=body?.latitude,lng=body?.longitude;
 if(typeof lat!=='number'||typeof lng!=='number'||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)throw new ApiError(400,'INVALID_COORDINATES');
 return {lat,lng};
}
export function distance(a:{lat:number;lng:number},b:{lat:number;lng:number}):number{
 const rad=(v:number)=>v*Math.PI/180;
 const h=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2;
 return 6371*2*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))));
}
export function center(points:{lat:number;lng:number}[]){
 const xyz=points.reduce((s,p)=>{const lat=p.lat*Math.PI/180,lng=p.lng*Math.PI/180;return [s[0]+Math.cos(lat)*Math.cos(lng),s[1]+Math.cos(lat)*Math.sin(lng),s[2]+Math.sin(lat)]},[0,0,0]);
 return {lat:Math.atan2(xyz[2],Math.hypot(xyz[0],xyz[1]))*180/Math.PI,lng:Math.atan2(xyz[1],xyz[0])*180/Math.PI};
}
export interface Line {variantId:string;quantity:number}
export function lines(value:any):Line[]{
 if(!Array.isArray(value)||!value.length||value.length>30)return fail('INVALID_CART');
 const ids=new Set<string>();
 return value.map(line=>{
  const raw=String(line?.variantId||'');
  const variantId=/^[1-9]\d{0,19}$/.test(raw)?'gid://shopify/ProductVariant/'+raw:raw;
  if(!/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/.test(variantId)||ids.has(variantId)||!Number.isInteger(line.quantity)||line.quantity<1||line.quantity>100)return fail('INVALID_CART');
  ids.add(variantId);return {variantId,quantity:line.quantity};
 });
}
export const publicId=(value:any)=>{if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value))return fail();return value};
export function contact(body:any){
 const email=text(body?.email,3,254).toLowerCase(),phone=text(body?.phone,8,24).replace(/[\s()-]/g,'');
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!/^\+?\d{8,15}$/.test(phone))return fail('INVALID_CONTACT');
 // Normalize Israeli local/international phone formats to the same duplicate key.
 return {email,phone:/^0\d{8,9}$/.test(phone)?'+972'+phone.slice(1):phone.replace(/^(?:00)?972(?=\d{8,9}$)/,'+972')};
}
// Card data never enters this service: card entry happens only on Cardcom's hosted page. Any public request body that
// carries a card-like field name, or a string that looks like a card number (13-19 digits passing Luhn), is refused
// before any handler runs, so it is never stored, logged or forwarded. Phone and *Id fields are exempt from the digit
// check (phones are validated as phones; Shopify variant ids are long numbers).
const CARD_KEYS=/^(card.*|.*card(number|num|no)|pan|cvv2?|cvc2?|cid|track[12]?|magstripe|expir.*|exp(month|year|date)|mmyy|securitycode)$/i;
const luhn=(digits:string)=>{let sum=0;for(let i=0;i<digits.length;i++){let d=Number(digits[digits.length-1-i]);if(i%2){d*=2;if(d>9)d-=9;}sum+=d;}return sum%10===0;};
export function containsCardData(value:unknown,depth=0,key=''):boolean{
 if(depth>6)return false;
 if(typeof value==='string'){
  // Phones, and ids such as 14-digit Shopify variant ids, are not card numbers.
  if(/^(phone|tel)$/i.test(key)||/id$/i.test(key))return false;
  const digits=value.replace(/[\s-]/g,'');
  return /^\d{13,19}$/.test(digits)&&luhn(digits);
 }
 if(Array.isArray(value))return value.some(item=>containsCardData(item,depth+1,key));
 if(value&&typeof value==='object')return Object.entries(value).some(([k,v])=>CARD_KEYS.test(k.replace(/[_\s-]/g,''))||containsCardData(v,depth+1,k));
 return false;
}
