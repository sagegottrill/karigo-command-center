/*WEB-VOUCHER-2UP-V3*/globalThis.__fxPrintVoucher2=async function(d){
  var esc=function(x){return String(x==null?"":x).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]})};
  var staffNo="";
  try{
    var want=String(d.driverName||"").trim().toLowerCase();
    if(want){
      var tok=localStorage.getItem("fleetopsx_token");
      var res=await fetch("/api/drivers",{headers:tok?{Authorization:"Bearer "+tok}:{}});
      var list=res.ok?await res.json():[];
      var hit=(Array.isArray(list)?list:[]).find(function(x){return String(x&&x.name||"").trim().toLowerCase()===want});
      staffNo=hit&&hit.staffId?String(hit.staffId):"";
    }
  }catch(_){}
  var now=new Date(),pad=function(n){return String(n).padStart(2,"0")};
  var printed=pad(now.getDate())+"/"+pad(now.getMonth()+1)+"/"+now.getFullYear()+" "+pad(now.getHours())+":"+pad(now.getMinutes());
  var items=d.items.map(function(it){return "<tr><td>"+esc(it[0])+"</td><td class=n>"+esc(Number(it[1]).toLocaleString("en-NG"))+"</td></tr>"}).join("");
  var pay=d.pay.map(function(p){return "<div><span>"+esc(p[0])+"</span><b>"+esc(p[1]||"Not recorded")+"</b></div>"}).join("");
  var cell=function(l,v){return "<div><span>"+l+"</span><b>"+esc(v||"—")+"</b></div>"};
  var copy=function(label){return "<section class=copy><header><div><div class=co>PETROLINE TRANSPORT LTD</div><div class=t>Official Voucher <b>"+esc(d.ref)+"</b></div></div><div class=lab>"+label+"</div></header>"+
    "<div class=meta>"+cell("Destination",d.dest)+cell("Partner",d.partner)+cell("Customer",d.customer)+cell("Truck Head",d.truck)+cell("Driver",d.driver)+cell("Staff No.",staffNo)+"</div>"+
    "<div class=cols><table><thead><tr><th>Itemized Direct Cost</th><th class=n>Amount (₦)</th></tr></thead><tbody>"+items+"</tbody><tfoot><tr><td>Total Direct Disbursement</td><td class=n>"+esc(d.total)+"</td></tr></tfoot></table>"+
    "<div class=pay><div class=h>Disbursement Details</div>"+pay+(d.by?"<div class=by>Disbursed by "+esc(d.by)+"</div>":"")+"</div></div>"+
    "<div class=sig><div>Disbursing Officer (sign)</div><div>Received by (name &amp; sign)</div><div>Date</div></div>"+
    "<footer>Printed "+printed+" · FleetOpsX</footer></section>"};
  var css="@page{size:A4;margin:8mm}*{box-sizing:border-box}body{margin:0;font:11.5px/1.4 Arial,Helvetica,sans-serif;color:#1B2432}"+
    ".copy{height:135mm;break-inside:avoid;padding:5mm 6mm;border:1px solid #C9CED6;border-radius:3mm;display:flex;flex-direction:column;overflow:hidden}"+
    "header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1.5px solid #1B2432;padding-bottom:2mm}"+
    ".co{font-weight:800;font-size:16px;letter-spacing:.4px}.t{font-size:14px;margin-top:1mm}.lab{border:1.5px solid #1B2432;padding:1.2mm 3.5mm;font-weight:800;font-size:12px;letter-spacing:.6px}"+
    ".meta{display:grid;grid-template-columns:repeat(3,1fr);gap:1.6mm 3mm;margin:2.2mm 0}.meta span,.pay span{display:block;color:#6B7788;font-size:10px;text-transform:uppercase;letter-spacing:.3px}.meta b{font-size:12px}"+
    ".cols{display:grid;grid-template-columns:1.35fr 1fr;gap:4mm;flex:1;align-items:start}table{width:100%;border-collapse:collapse}th,td{padding:.8mm 1.8mm;border-bottom:1px solid #E2E5E9;text-align:left}th{background:#F1F2F4;font-size:11px;text-transform:uppercase}"+
    ".n{text-align:right;font-variant-numeric:tabular-nums}tfoot td{font-weight:800;font-size:13px;border-top:1.5px solid #1B2432;border-bottom:none}"+
    ".pay .h{font-weight:800;font-size:12px;text-transform:uppercase;margin-bottom:1.5mm}.pay>div{margin-bottom:1.4mm}.pay b{font-size:13px}.by{font-size:11.5px;color:#41556B}"+
    ".sig{display:grid;grid-template-columns:1.2fr 1.2fr .8fr;gap:5mm;margin-top:3mm}.sig div{border-top:1px solid #1B2432;padding-top:1mm;font-size:11px;color:#41556B}"+
    "footer{font-size:9.5px;color:#8896A6;margin-top:1.5mm;text-align:right}"+
    ".cut{height:8mm;display:flex;align-items:center;gap:2mm;color:#8896A6;font-size:8.5px}.cut:before,.cut:after{content:'';flex:1;border-top:1.5px dashed #8896A6}";
  var html="<!doctype html><html><head><meta charset=utf-8><title>Voucher "+esc(d.ref)+"</title><style>"+css+"</style></head><body>"+copy("ACCOUNTS COPY")+"<div class=cut>✂ cut here</div>"+copy("DEPARTMENT COPY")+"</body></html>";
  var fr=document.createElement("iframe");fr.style.cssText="position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0";document.body.appendChild(fr);
  var doc=fr.contentWindow.document;doc.open();doc.write(html);doc.close();
  setTimeout(function(){try{fr.contentWindow.focus();fr.contentWindow.print()}finally{setTimeout(function(){fr.remove()},1500)}},250);
};
