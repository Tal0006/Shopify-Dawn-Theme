// Owner section of the group page for Shopify invoices (src/draft-invoices.ts): the group's shipping amount, issuing
// invoices, each order's latest invoice with its status and deadline, copying a payable link, a manual status check and
// cancellation. No inline script: copying uses the shared [data-copy] handler of /admin/app.js; every form works
// without JavaScript, and its submit button disables itself once (data-once).
import {escape,notice,time} from './admin.js';

const money=(agorot:number)=>new Intl.NumberFormat('he-IL',{style:'currency',currency:'ILS'}).format(agorot/100);
const csrfField=(csrf:string)=>'<input type="hidden" name="csrf" value="'+escape(csrf)+'">';

export const INVOICE_STATUS_LABELS:Record<string,string>={CREATING:'בתהליך יצירה',OPEN:'פתוחה לתשלום',PAID:'שולמה',DELETING:'בביטול',DELETED:'בוטלה',FAILED:'לא נוצרה',REVIEW:'דורשת בדיקה'};
// Why an invoice waits for the owner. Never presented as unpaid: money may already have been taken.
export const REVIEW_LABELS:Record<string,string>={
 MULTIPLE_DRAFTS:'נמצאה יותר מטיוטה אחת ב־Shopify לאותה חשבונית.',CREATE_UNCONFIRMED:'לא ניתן לאשר שהטיוטה נוצרה ב־Shopify.',
 ORDER_CHANGED:'ההזמנה או הקבוצה השתנו מאז הוצאת החשבונית.',DRAFT_REFERENCE:'הטיוטה ב־Shopify אינה מסומנת כמצופה.',DRAFT_STATE:'הטיוטה כבר הושלמה בזמן היצירה.',
 CURRENCY_MISMATCH:'המטבע ב־Shopify אינו שקל.',LINES_MISMATCH:'המוצרים או הכמויות ב־Shopify שונים מההזמנה.',TAX_MISMATCH:'המחירים ב־Shopify אינם כוללים מע״מ.',
 PRICE_MISMATCH:'מחירי המוצרים ב־Shopify כעת שונים מסכום ההזמנה שאושר.',SHIPPING_MISMATCH:'שורת המשלוח ב־Shopify שונה מדמי המשלוח של הקבוצה.',
 TOTAL_MISMATCH:'הסכום הכולל ב־Shopify שונה מהצפוי.',DRAFT_NOT_READY:'הטיוטה ב־Shopify עוד לא מוכנה.',NO_INVOICE_URL:'Shopify לא החזיר קישור לתשלום.',
 DRAFT_ID_IN_USE:'הטיוטה כבר משויכת לחשבונית אחרת.',DRAFT_MISSING:'הטיוטה נמחקה ב־Shopify שלא דרך המערכת.',MULTIPLE_ORDERS:'נמצאה יותר מהזמנה אחת ב־Shopify לאותה חשבונית.',
 TEST_ORDER:'התשלום הוא הזמנת בדיקה של Shopify.',ORDER_CANCELLED:'ההזמנה ב־Shopify בוטלה.',ORDER_NOT_PAID:'ההזמנה ב־Shopify עוד לא שולמה במלואה.',
 PAID_TOTAL_MISMATCH:'הסכום ששולם ב־Shopify שונה מסכום החשבונית.',DUPLICATE_PAYMENT:'להזמנה כבר רשום תשלום אחר. ייתכן תשלום כפול.',
 ORDER_WITHDRAWN:'שולם עבור הזמנה שבוטלה.',MANUAL_PAYMENT:'ההזמנה סומנה ב־Shopify כשולמה ידנית, בלי תשלום מקוון. יש לוודא שהכסף התקבל בפועל.',
 PAYMENT_GATEWAY_UNVERIFIED:'התשלום עבר דרך ספק תשלום שאינו ברשימה המאושרת (DRAFT_INVOICE_PAYMENT_GATEWAYS). יש לבדוק ב־Shopify.',
 PAYMENT_UNVERIFIED:'לא ניתן לאמת מהעסקאות ב־Shopify שהסכום התקבל במלואו. יש לבדוק ב־Shopify.',DUPLICATE_TRANSACTION:'נמצאו ב־Shopify עסקאות בסכום גבוה מהחשבונית. ייתכן חיוב כפול.',
 PAYMENT_ADJUSTED:'בהזמנה ב־Shopify יש החזר כספי. יש לבדוק ב־Shopify.',ORDER_ID_IN_USE:'הזמנת Shopify כבר משויכת לחשבונית אחרת.',ORDER_MISMATCH:'נמצאה הזמנת Shopify אחרת מזו שנרשמה.'};
export const INVOICE_ERRORS:Record<string,string>={
 INVOICES_DISABLED:'חשבוניות Shopify אינן פעילות או ש־Shopify אינו זמין כרגע. לא בוצע שינוי.',
 INVALID_INVOICE_REQUEST:'הפרטים אינם תקינים (דמי משלוח עד 1,000 ₪, מועד תשלום בין שעה ל־14 ימים, וסימון האישור). לא בוצע שינוי.',
 INVOICE_NOT_ALLOWED:'לא ניתן להוציא חשבונית להזמנה הזו: הקבוצה אינה מאושרת, המשלוח הושלם, או שההזמנה אינה פעילה ופתוחה. לא בוצע שינוי.',
 INVOICE_NOT_FOUND:'החשבונית לא נמצאה. לא בוצע שינוי.',INVOICE_PENDING:'יצירת החשבונית עוד לא אושרה ב־Shopify. יש לבדוק שוב בעוד כמה דקות. לא בוצע שינוי.',
 ORDER_ALREADY_PAID:'להזמנה כבר רשום תשלום. לא נוצרה חשבונית.',SHIPPING_DIFFERS:'דמי המשלוח שונים מהחשבוניות הקיימות בקבוצה. לא בוצע שינוי.',
 SHIPPING_NOT_SET:'יש לקבוע קודם את דמי המשלוח של הקבוצה. לא נוצרה חשבונית.',SHIPPING_LOCKED:'לקבוצה כבר יש חשבוניות, ולכן לא ניתן לשנות את דמי המשלוח. לא בוצע שינוי.',
 MEMBER_NOT_FOUND:'הלקוח לא נמצא בקבוצה. לא בוצע שינוי.',
 INVOICE_HAS_PAYMENT:'לחשבונית משויכת הזמנה ב־Shopify, וייתכן שהתשלום התקבל. היא לא בוטלה; יש לבדוק את ההזמנה ב־Shopify. לא בוצע שינוי.'};
export const INVOICE_NOTICES:Record<string,string>={shipping_set:'דמי המשלוח של הקבוצה נשמרו.',shipping_unchanged:'דמי המשלוח כבר היו בדיוק כך. לא בוצע שינוי.',
 issued:'הבקשה הושלמה. מצב כל חשבונית מופיע בטבלה; קישור מוצג רק לחשבונית פתוחה לתשלום.',checked:'המצב נבדק מול Shopify ועודכן.',
 cancelled:'החשבונית בוטלה או נמצאת בביטול. אם התגלה תשלום, הוא נרשם ולא בוטל.'};

type Order={id:string;email:string;phone:string;amountAgorot:number};
export function invoicesSection(data:{groupPublicId:string;group:{status:string;paymentMode:string;operationalStatus?:string};orders:Order[];
 invoices:{enabled:boolean;reconciling:boolean;shipping:{agorot:number|null;frozen:boolean};invoices:any[]};payHours:number;csrf:string;notice?:string;error?:string;now:Date}){
 const {invoices:list,group}=data;
 if(group.paymentMode!=='NONE'||(!list.enabled&&!list.invoices.length))return '';
 const base='/admin/groups/'+data.groupPublicId+'/invoices';
 const approved=group.status==='APPROVED'&&group.operationalStatus!=='COMPLETED';
 const shipping=list.shipping.agorot;
 // Latest invoice of each order (the list is newest first per order).
 const latest=new Map<string,any>();for(const i of list.invoices)if(!latest.has(i.memberId))latest.set(i.memberId,i);
 const counts:Record<string,number>={};for(const i of latest.values())counts[i.status]=(counts[i.status]??0)+1;
 const shippingForm=list.enabled&&!list.shipping.frozen?'<form method="post" action="'+escape(base+'/shipping')+'" class="inline-form">'+csrfField(data.csrf)+
  '<label>דמי משלוח לכל הזמנה (₪) <input name="shipping" inputmode="decimal" required pattern="[0-9]+([.][0-9]{1,2})?"'+(shipping!==null?' value="'+escape((shipping/100).toFixed(2))+'"':'')+'></label>'+
  '<label class="check renewal-confirm"><input type="checkbox" name="confirm" value="yes" required> אני מאשר/ת את דמי המשלוח הקבועים לקבוצה</label><button class="btn btn--quiet" data-once>שמירת דמי המשלוח</button></form>'
  :'';
 const shippingText='<p>דמי משלוח לכל הזמנה: <strong>'+(shipping===null?'לא נקבעו':escape(money(shipping)))+'</strong>'+(list.shipping.frozen?' · <span class="muted">קבועים, כי לקבוצה כבר יש חשבוניות</span>':'')+'</p>';
 const payField='<label>זמן לתשלום (שעות) <input name="payHours" type="number" min="1" max="336" step="1" value="'+data.payHours+'" required></label>';
 const issueAll=list.enabled&&approved&&shipping!==null?'<form method="post" action="'+escape(base+'/issue')+'" class="inline-form">'+csrfField(data.csrf)+payField+
  '<label class="check renewal-confirm"><input type="checkbox" name="confirm" value="yes" required> להוציא חשבונית לכל הזמנה פעילה שאין לה חשבונית</label><button class="btn btn--primary" data-once>הוצאת חשבוניות לכל ההזמנות</button></form>'
  :'';
 const rows=data.orders.map(o=>{
  const inv=latest.get(o.id);
  const live=inv&&['CREATING','OPEN','DELETING','REVIEW'].includes(inv.status);
  let cell='<span class="muted">אין חשבונית</span>',actions='';
  if(inv){
   const chip=inv.status==='PAID'?'chip chip--pledged':inv.status==='REVIEW'?'chip chip--expired':'chip';
   const deadline=inv.status==='OPEN'||inv.status==='REVIEW'||inv.status==='CREATING'?'<br><span class="muted">לתשלום עד '+time(inv.payBy)+(new Date(inv.payBy).getTime()<=data.now.getTime()?' (עבר)':'')+'</span>':'';
   const review=inv.status==='REVIEW'?'<br><strong>'+escape(REVIEW_LABELS[inv.reviewCode]||inv.reviewCode||'')+'</strong>'+(inv.shopifyOrderId?'<br><span class="muted">הזמנת Shopify: <code dir="ltr">'+escape(String(inv.shopifyOrderId).replace(/^gid:\/\/shopify\/Order\//,''))+'</code>. ייתכן שהתשלום התקבל; יש לבדוק ב־Shopify לפני כל פעולה.</span>':''):'';
   const paid=inv.status==='PAID'&&inv.paidAt?'<br><span class="muted">שולם '+time(inv.paidAt)+'</span>':'';
   cell='<span class="'+chip+'">'+escape(INVOICE_STATUS_LABELS[inv.status]||inv.status)+'</span> · '+escape(money(inv.amountAgorot))+' <span class="muted">(כולל משלוח '+escape(money(inv.shippingAgorot))+')</span>'+deadline+review+paid;
   // The link is a bearer link to pay: shown only while the service says it is payable, for the owner to copy by hand.
   if(inv.invoiceUrl)actions+='<button type="button" class="btn btn--quiet" hidden data-copy="'+escape(inv.invoiceUrl)+'" data-copy-label="קישור התשלום">העתקת קישור התשלום</button>';
   if(live&&list.reconciling)actions+='<form method="post" action="'+escape(base+'/'+inv.invoiceId+'/check')+'" class="inline-form">'+csrfField(data.csrf)+'<button class="btn btn--quiet" data-once>בדיקת מצב מול Shopify</button></form>';
   if(list.reconciling&&(inv.status==='OPEN'||(inv.status==='REVIEW'&&!inv.shopifyOrderId)))actions+='<details class="inline-details"><summary>ביטול החשבונית</summary><form method="post" action="'+escape(base+'/'+inv.invoiceId+'/cancel')+'" class="inline-form">'+csrfField(data.csrf)+
    '<p class="muted">הטיוטה תימחק ב־Shopify והקישור יפסיק לעבוד. אם הלקוח כבר שילם, התשלום יירשם ולא יבוטל. כדי לשנות מועד תשלום: מבטלים, ואחרי שהביטול הושלם מוציאים חשבונית חדשה.</p>'+
    '<label class="check renewal-confirm"><input type="checkbox" name="confirm" value="yes" required> אני מאשר/ת את ביטול החשבונית</label><button class="btn btn--quiet" data-once>ביטול החשבונית</button></form></details>';
  }
  if(!live&&inv?.status!=='PAID'&&list.enabled&&approved&&shipping!==null)actions+='<form method="post" action="'+escape(base+'/members/'+o.id)+'" class="inline-form">'+csrfField(data.csrf)+payField+
   '<button class="btn btn--quiet" data-once>הוצאת חשבונית להזמנה</button></form>';
  return '<tr><td data-label="לקוח"><a href="'+escape('/admin/groups/'+data.groupPublicId+'/members/'+o.id)+'"><span dir="ltr">'+escape(o.email)+'</span> · <span dir="ltr">'+escape(o.phone)+'</span></a></td>'+
   '<td data-label="סכום המוצרים" class="num">'+escape(money(o.amountAgorot))+'</td><td data-label="חשבונית">'+cell+'</td><td data-label="פעולות">'+actions+'</td></tr>';
 }).join('');
 const summary=Object.entries(counts).map(([k,v])=>escape(INVOICE_STATUS_LABELS[k]||k)+': '+v).join(' · ');
 return '<section class="card" aria-labelledby="invoices-title" id="invoices"><h2 id="invoices-title">חשבוניות תשלום ב־Shopify</h2>'+
  (data.notice&&INVOICE_NOTICES[data.notice]?notice('ok',INVOICE_NOTICES[data.notice]):'')+(data.error&&INVOICE_ERRORS[data.error]?notice('error',INVOICE_ERRORS[data.error]):'')+
  (list.enabled?'':notice('error','הוצאת חשבוניות חדשות כבויה. חשבוניות קיימות מוצגות לצורך מעקב.'))+
  '<p class="muted">כל הזמנה מקבלת חשבונית נפרדת: מוצרים במחירי Shopify העדכניים ודמי המשלוח הקבועים של הקבוצה. הקישור נשלח ללקוח ידנית בלבד; המערכת אינה שולחת אימייל או הודעה. תשלום נרשם רק אחרי בדיקה ישירה מול Shopify.</p>'+
  (approved?'':'<p class="muted">חשבוניות יוצאות רק אחרי אישור הקבוצה ולפני השלמת המשלוח.</p>')+shippingText+shippingForm+issueAll+(summary?'<p>'+summary+'</p>':'')+
  '<div class="table-wrap"><table class="table"><thead><tr><th scope="col">לקוח</th><th scope="col">סכום המוצרים</th><th scope="col">חשבונית</th><th scope="col">פעולות</th></tr></thead><tbody>'+rows+'</tbody></table></div></section>';
}
