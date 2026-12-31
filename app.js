const deriveChargingArea=(source,value,guns)=>{
 if(!Number.isFinite(value)||value<=0||!Number.isFinite(guns)||guns<=0)return null;
 return source==='unit'
  ?{unit:value,area:Number((value*guns).toPrecision(15))}
  :{unit:value/guns,area:value};
};

// Inverse target only: keep demand and the average saving per shifted kWh fixed.
const gunMarginTarget=(daily,row,guns)=>{
 const goal=100,eps=1e-8,shift=(row.shiftedKwh||0)/365,ceiling=row.storagePotentialKwh/365;
 const rate=daily.storage>0&&shift>0?daily.storage/shift:0;
 const steps=[];
 let fee=Math.min(.25,daily.unitFee),factor=1;
 const margin=()=> (daily.gross+(fee-daily.unitFee)*daily.kwh+(factor-1)*daily.storage)/guns;
 const record=label=>steps.push({label,fee,shift:shift*factor,storage:daily.storage*factor,margin:margin()});
 const start=margin();
 record(daily.unitFee>.25?'按上限计算':'当前');
 while(margin()<goal-eps){
  if(fee<.25&&daily.kwh>0){
   fee=Math.min(.25,fee+.10);
   record('调服务费');
   if(margin()>=goal-eps)break;
  }
  if(rate&&Number.isFinite(ceiling)&&shift*factor<ceiling-eps){
   const next=Math.min(factor*1.1,ceiling/shift);
   const label=next<factor*1.1-eps?'至循环上限':'转移电量 +10%';
   factor=next;
   record(label);
  }else if(fee>=.25||!daily.kwh)break;
 }
 const missing=goal*guns-daily.gross-(fee-daily.unitFee)*daily.kwh;
 const need=missing>eps*guns?missing:0;
 const short=Math.max(0,goal-margin());
 return {fee,steps,need,short,shift,ceiling,rate,extraKwh:rate?need/rate:null,
  requiredStorage:daily.storage+need,projected:margin(),met:short<eps,already:start>=goal-eps};
};

const chargingOnlyModel=(report,area,year=1)=>{
 const {x,costs,rows}=report;
 const guns=x.fastGuns+x.slowGuns;
 if(!Number.isFinite(area)||area<=0||area>x.siteArea||guns<=0||!rows.length)return null;
 const share=area/x.siteArea;
 const otherInvest=costs.other??0;
 const fixed=costs.transformer+costs.guns+costs.pv+costs.steel+costs.battery+costs.lounge+costs.grid;
 const annual=rows.map(y=>{
  const loss=y.baseCost-y.electricityIncome;
  const power=y.pvGain+y.storageGain-loss;
  return {service:y.serviceIncome,pv:y.pvGain,storage:y.storageGain,loss,power,gross:y.serviceIncome+power};
 });
 function scenario(ratio){
  const civil=costs.civil*ratio, other=otherInvest*ratio, invest=fixed+civil+other;
  let cumulative=-invest,payback=invest===0?0:null;
  let balance=rows[0].vat?.opening||0;
  if(x.vatMode==='credit')balance=Math.max(0,balance-(costs.civil-civil)*x.vatWorks/(100+x.vatWorks)*x.vatEligible/100);
  const years=rows.map((y,i)=>{
   const rent=y.landCost*ratio;
   const oldInsurance=y.opBreakdown?.propertyInsurance;
   const ops=oldInsurance===undefined?y.ops:y.ops-oldInsurance+invest/1000;
   const replacement=y.replacementCost;
   const brand=y.brand??0,carLife=y.carLife??0;
   let tax=y.tax;
   if(x.vatMode==='credit'&&y.vat){
    const v=y.vat,due=v.output-v.gridInput-v.rentInput*ratio-v.replacementInput-balance;
    balance=Math.max(0,-due);
    tax=Math.max(0,due)*1.12;
   }
   const actual=annual[i].gross+brand+carLife-rent-ops-tax;
   const net=actual-replacement;
   if(payback===null&&net>0&&cumulative+net>=0)payback=i-cumulative/net;
   cumulative+=net;
   return {...annual[i],rent,ops,tax,brand,carLife,actual,replacement,net,cumulative};
  });
  return {fixed,civil,other,invest,payback,rows:years,rentTotal:years.reduce((sum,y)=>sum+y.rent,0)};
 }
 const full=scenario(1),compact=scenario(share);
 // Use the same first crossing and fractional-year convention as the main report.
 let target85=null;
 if(full.rows.length>=9){
  const achieved=full.payback!==null&&full.payback<=8.5;
  const gap=achieved?0:Math.max(0,-full.rows[7].cumulative-full.rows[8].net/2);
  target85={gap,annual:gap/8.5};
 }
 // Close the cumulative cash gap at the compact plan's fractional payback date.
 const years=compact.payback,investGap=full.invest-compact.invest;
 let parity=null;
 if(years>0){
  let rent=0,ops=0,tax=0;
  full.rows.forEach((row,i)=>{
   const weight=Math.min(1,Math.max(0,years-i));
   rent+=(row.rent-compact.rows[i].rent)*weight;
   ops+=(row.ops-compact.rows[i].ops)*weight;
   tax+=(row.tax-compact.rows[i].tax)*weight;
  });
  const gap=Math.max(0,investGap+rent+ops+tax);
  parity={years,rent,ops,tax,gap,annual:gap/years};
 }
 // Year-eight cash balance is linear in site area with proportional rent and insurance.
 const variableInvestment=costs.civil+otherInvest;
 const variable8=full.rows.slice(0,8).reduce((sum,y,i)=>sum+y.rent+(rows[i].opBreakdown?.propertyInsurance===undefined?0:variableInvestment/1000),variableInvestment);
 const limit8=full.rows.length>=8&&variable8>0?x.siteArea*(1+full.rows[7].cumulative/variable8):null;
 const index=Math.min(rows.length,Math.max(1,Math.floor(year)||1))-1;
 const selected=compact.rows[index],daily={};
 for(const key of ['service','pv','storage','loss','power','gross','rent','ops','tax','brand','carLife','actual'])daily[key]=selected[key]*10000/365;
 daily.perGun=daily.gross/guns;
 daily.actualPerGun=daily.actual/guns;
 daily.kwh=rows[index].annualLoad/365;
 daily.unitFee=x.serviceFee;
 return {area,areaOther:x.siteArea-area,areaPerSpace:area/guns,share,guns,full,compact,daily,projectInvest:costs.total,investGap:costs.total-compact.invest,otherInvest,
  gunGoal:gunMarginTarget(daily,rows[index],guns),
  limit8,parity,target85,civilSaved:full.civil-compact.civil,rentSaved:full.rows[0].rent-compact.rows[0].rent};
};

// Only the selected year's daily indicators and comparison totals belong in the dialog.
const chargingSummary=(report,area,year)=>{
 const result=chargingOnlyModel(report,area,year);
 if(!result)return null;
 const {full,compact,daily,projectInvest,investGap,areaOther,share,gunGoal,parity,target85,civilSaved,rentSaved}=result;
 const summary=({civil,other,invest,payback,rentTotal,rows})=>({civil,other,invest,payback,rentTotal,firstRent:rows[0].rent});
 return {full:summary(full),compact:summary(compact),year9Balance:compact.rows[8]?.cumulative,
  daily,projectInvest,investGap,areaOther,share,gunGoal,parity,target85,civilSaved,rentSaved};
};

(()=>{
 let latest,dialog,areaInput,unitInput,yearInput,body,fit,areaSource='total';
 let pending,revision=0;
 function cancelComparison(){
  clearTimeout(pending);
  revision++;
 }
 const num=(v,d=0)=>new Intl.NumberFormat('zh-CN',{minimumFractionDigits:d,maximumFractionDigits:d}).format(v);
 const pay=o=>o.payback===null?'未回本':num(o.payback,2)+' 年';
 const yuan=(v,d=0)=>num(v,d)+' 元';
 const wan=v=>num(v,1)+' 万元';
 const sqm=v=>num(v, Number.isInteger(v)?0:1)+' ㎡';
 function goalView(r){
  const g=r.gunGoal,d=r.daily;
  const fee=v=>v.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:4});
  const status=g.already?'已达标':g.met?'按当前度电收益估算可达标':'仍差 '+yuan(g.short,2)+'/枪/日';
  const reason=!g.need?'无需提高储能收益':!g.rate?'无可用储能增效，无法折算':!Number.isFinite(g.ceiling)?'缺少循环上限数据':!g.met?'已达循环上限':'按每轮增加 10% 试算';
  const extra=g.extraKwh>0?'至少增加 '+num(g.extraKwh,1)+' 度/日（'+num(g.extraKwh/g.shift*100,2)+'%）':reason;
  const row=s=>'<tr><td>'+s.label+'</td><td>'+fee(s.fee)+'</td><td>'+num(s.shift,1)+'</td><td>'+num(s.storage,2)+'</td><td>'+num(s.margin,2)+'</td></tr>';
  return `<article class="cc-cell cc-goal">
   <div class="cc-goal-title"><h3>单枪运营毛利目标 · 100 元/天</h3><b>${status}</b></div>
   <div class="cc-goal-list">
    <div>试算服务费<strong>${fee(g.fee)} 元/度</strong><small>${d.unitFee>.25?'原服务费超过上限，按 0.25 元试算':'当前 '+fee(d.unitFee)+' 元/度 · 上限 0.25 元'}</small></div>
    <div>储能每天至少增收<strong>${yuan(g.need,2)}</strong><small>储能日增效 ${num(d.storage,2)} → ${num(g.requiredStorage,2)} 元</small></div>
    <div>所需日转移电量<strong>${g.extraKwh>0?num(g.shift+g.extraKwh,1)+' 度':g.need?'无法折算':'无需增加'}</strong><small>${extra}</small></div>
    <div>试算单枪运营毛利<strong>${yuan(g.projected,2)}</strong><small>${g.need?reason:'按试算服务费计算'}${g.need&&g.rate&&Number.isFinite(g.ceiling)?' · 上限 '+num(g.ceiling,1)+' 度/日':''}</small></div>
   </div>
   <details><summary>查看试算过程</summary><div class="cc-steps"><table><thead><tr><th>调整项</th><th>服务费（元/度）</th><th>日转移电量（度）</th><th>储能日增效（元）</th><th>单枪日毛利（元）</th></tr></thead><tbody>${g.steps.map(row).join('')}</tbody></table></div>
   <small>每轮先将服务费上调 0.10 元/度，最高 0.25 元；仍未达标，再将上轮转移电量提高 10%，不超过当前模式的循环上限。按所选年份的日均充电量和储能每度收益不变估算，实际放电还受分时负荷和设备功率限制。试算不改主表。</small></details>
  </article>`;
 }
 const kpi=(name,value,extra='',className='')=>`<article class="cc-cell ${className}"><h3>${name}</h3><strong>${value}</strong>${extra}</article>`;
 function init(){
  const button=document.createElement('button');
  button.type='button';button.id='chargingCompareOpen';button.textContent='充电逻辑比选';
  button.setAttribute('aria-haspopup','dialog');
  document.querySelector('.top-actions').insertBefore(button,document.getElementById('exportScreenshotBtn'));
  dialog=document.createElement('dialog');dialog.id='chargingCompare';dialog.setAttribute('aria-labelledby','cc-title');
  dialog.innerHTML=`
   <style>
   #chargingCompare{--cc-orange:#f46b25;--cc-warm:#fff0e4;--cc-warm-ink:#9d370b;--cc-blue:#315b9f;--cc-cool:#edf3fc;--cc-line:#dce4ed;--cc-muted:#53627a;width:min(1020px,calc(100% - 28px));max-height:calc(100dvh - 28px);border:1px solid var(--cc-line);border-radius:8px;background:#f7f8fb;color:#19273b;padding:0;box-shadow:0 16px 48px #17243935;overflow:auto}
   #chargingCompare::backdrop{background:#17243980}
   #chargingCompareOpen{border-color:#efad8b;background:#fff1e8;color:#9d370b;font-weight:700}
   #chargingCompareOpen:hover{background:#ffdfcc}
   .cc-header{display:flex;justify-content:space-between;align-items:center;gap:12px;background:white;border-bottom:1px solid var(--cc-line);border-top:4px solid var(--cc-orange);padding:12px 22px;position:sticky;top:0;z-index:1}
   .cc-header h2{margin:0;font-size:20px}.cc-main{padding:16px 22px 20px}
   .cc-areahead,.cc-legend,.cc-break div{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
   .cc-areahead h3,.cc-cell h3{margin:0;font-size:13px}.cc-areahead label{display:flex;align-items:center;gap:8px;margin:0;color:var(--cc-muted);font-size:13px}.cc-areahead input{width:110px}
   .cc-areahead .cc-unit input{border-color:#efad8b;background:var(--cc-warm);color:var(--cc-warm-ink);font-weight:700}
   .cc-year{font-size:12px;color:var(--cc-muted)}.cc-year select{width:auto;margin-left:6px;padding:3px 7px}
   .cc-bar{height:26px;margin:12px 0 7px;display:flex;overflow:hidden;border-radius:5px;background:var(--cc-cool)}
   .cc-used{background:var(--cc-orange)}.cc-unused{background:repeating-linear-gradient(135deg,#e1eaf9 0 7px,#c7d8f0 7px 10px)}
   .cc-legend{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:start;font-size:12px;color:var(--cc-muted)}.cc-legend i{display:inline-block;width:11px;height:10px;border-radius:2px;margin-right:5px}
   .cc-legend > div{min-width:0}.cc-legend > div:first-child b{color:var(--cc-warm-ink)}.cc-legend > div:last-child{text-align:right;color:var(--cc-blue)}.cc-legend small{display:block;font-size:12px}
   .cc-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin-top:13px}
   .cc-goal{grid-column:1/-1}.cc-goal-title{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
   .cc-goal-title b,.cc-goal-list strong{color:var(--cc-warm-ink)}
   .cc-goal-list{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin:16px 0;font-size:13px}
   .cc-goal-list small,.cc-goal details small{color:var(--cc-muted);line-height:1.6}
   .cc-goal summary{cursor:pointer;font-size:13px;color:var(--cc-blue)}
   .cc-steps{overflow:auto;margin:8px 0}.cc-steps table{width:100%;font-size:12px;border-collapse:collapse;white-space:nowrap}
   .cc-steps :is(td,th){text-align:right;padding:8px;border-bottom:1px solid var(--cc-line)}.cc-steps :is(td,th):first-child{text-align:left}
   @media(max-width:800px){.cc-goal-list{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}}
   .cc-cell{padding:12px;background:white;border:1px solid var(--cc-line);border-radius:7px;min-width:0}
   .cc-cell strong{display:block;font-size:22px;line-height:1.3;margin-top:7px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
   .cc-pay,.cc-gun{grid-column:span 2}.cc-pay strong{font-size:27px}.cc-gun{align-content:start}.cc-gun strong{font-size:25px;color:var(--cc-warm-ink)}
   .cc-dual{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.cc-dual > div{min-width:0}.cc-dual small{line-height:1.4}
   .cc-scope{padding:8px 9px;border-radius:4px;background:var(--cc-warm);color:var(--cc-warm-ink)}
   .cc-project{background:var(--cc-cool);color:var(--cc-blue)}
   .cc-pairline{margin-top:5px}.cc-pairline > div{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:2px 7px;font-size:12px}
   .cc-split{grid-column:1/-1;margin-top:1px;color:var(--cc-muted);font-size:12px}
   .cc-rent{grid-column:1/-1}.cc-rent > h3{margin-bottom:6px}.cc-rent strong{font-size:19px;margin-top:4px}.cc-actual{border-color:#efb898;background:#fff6ef}
   .cc-cell small{display:block;margin-top:5px;font-size:12px}.cc-break{margin-top:6px;padding-top:5px;border-top:1px solid var(--cc-line);font-size:12px}.cc-break span{font-variant-numeric:tabular-nums}
   .cc-warn{padding:8px 10px;background:#fff0e0;border-left:3px solid #ab602c;color:#713c19}
   @media(max-width:690px){.cc-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cc-pay,.cc-gun{grid-column:1/-1}}
   @media(max-width:520px){.cc-header,.cc-main{padding-left:12px;padding-right:12px}.cc-cell{padding:9px}.cc-cell strong{font-size:18px}.cc-pay strong,.cc-gun strong{font-size:22px}.cc-legend{grid-template-columns:repeat(2,minmax(0,1fr))}.cc-legend > div:last-child{grid-column:1/-1;text-align:left}}
   </style>
   <header class="cc-header"><h2 id="cc-title">充电逻辑比选</h2><label class="cc-year">测算年份<select id="cc-year"></select></label><form method="dialog"><button type="submit" aria-label="关闭充电逻辑比选">×</button></form></header>
   <div class="cc-main"><div class="cc-areahead"><h3>场地面积拆分</h3><label class="cc-unit">单车位面积（㎡/位） <input id="cc-unit" type="number" min="0" step="any" inputmode="decimal" title="按一枪一位折算"></label><label>充电区面积（㎡） <input id="cc-area" type="number" min="0" step="any" inputmode="decimal"></label></div>
   <div id="cc-body" aria-live="polite"></div></div>`;
  document.getElementById('appShell').append(dialog);
  areaInput=dialog.querySelector('#cc-area');unitInput=dialog.querySelector('#cc-unit');body=dialog.querySelector('#cc-body');
  yearInput=dialog.querySelector('#cc-year');
  dialog.addEventListener('close',cancelComparison);
  if(window.siteFit){
   areaInput.previousSibling.textContent='经济面积（㎡） ';
   unitInput.previousSibling.textContent='单枪综合面积（㎡/枪） ';
   fit=window.siteFit(dialog,paint);
  }
  latest.rows.forEach((_,i)=>yearInput.add(new Option('第 '+(i+1)+' 年',i+1)));
  yearInput.addEventListener('change',paint);
  areaInput.addEventListener('input',()=>{areaSource='total';paint()});
  unitInput.addEventListener('input',()=>{areaSource='unit';paint()});
  button.addEventListener('click',()=>{
   if(areaInput.value===''&&areaSource==='total'&&latest.x.siteArea>0)areaInput.value=Math.min(6000,latest.x.siteArea);
   paint();dialog.showModal();
  });
 }
 function paint(){
  cancelComparison();
  if(!latest)return;
  const total=latest.x.siteArea;
  const guns=latest.x.fastGuns+latest.x.slowGuns;
  const benchmark=fit?.prepare(latest.x);
  if(benchmark?.auto)areaSource='total';
  const sourceInput=areaSource==='unit'?unitInput:areaInput;
  const linked=deriveChargingArea(areaSource,sourceInput.valueAsNumber,guns);
  const area=linked?.area;
  if(areaSource==='unit')areaInput.value=Number.isFinite(area)?area:'';
  else unitInput.value=linked?Number(fit?linked.unit.toFixed(2):linked.unit.toPrecision(8)):'';
  if(!fit)areaInput.max=total;
  const selectedArea=fit?Math.min(area,total):area,year=Number(yearInput.value);
  const show=result=>paintResult(benchmark,area,total,guns,result);
  if(!(selectedArea>0&&selectedArea<=total&&guns>0))return show(null);
  if(!latest.chartOnly)return show(chargingSummary(latest,selectedArea,year));
  const token=revision;
  fit?.paint(benchmark.info,latest.x,area,null,null);
  body.textContent='正在测算…';
  pending=setTimeout(async()=>{
   try{
    const data=await api('calculate-charging',{input:sensitivityInput({result:latest}),area:selectedArea,year});
    if(token===revision)show(data);
   }catch(error){
    if(token===revision)body.textContent=error.message;
   }
  },250);
 }
 function paintResult(benchmark,area,total,guns,r){
  if(fit&&guns>0&&total>0&&area>total){
   const actual=r;
   fit.paint(benchmark.info,latest.x,area,null,actual.target85);
   body.innerHTML='<div class="cc-grid">'+kpi('实际项目总投入',wan(actual.projectInvest))+kpi('实际项目回本',pay(actual.full))+kpi('实际首年租金',wan(actual.full.firstRent))+kpi('单枪运营毛利',yuan(actual.daily.perGun,2))+goalView(actual)+'</div>';return;
  }
  fit?.paint(benchmark.info,latest.x,area,r,r?.target85);
  if(!r){body.innerHTML='<p class="cc-warn">'+(guns<=0?'请先在原页面填写充电枪数。':total<=0?'请先在原页面填写计租总面积。':fit?'请输入大于零的有效面积。':'充电区面积应大于 0，且不超过计租总面积 '+sqm(total)+'。')+'</p>';return;}
  const {daily:d,compact,full}=r;
  const pct=num(r.share*100,1),otherPct=num((1-r.share)*100,1);
  const areaLabel=`充电区 ${sqm(area)}，非充电区 ${sqm(r.areaOther)}`;
  const gap=r.year9Balance;
  const areaFacts=`<div class="cc-bar" role="img" aria-label="${areaLabel}"><span class="cc-used" style="width:${r.share*100}%"></span><span class="cc-unused" style="width:${(1-r.share)*100}%"></span></div>
   <div class="cc-legend"><div><i class="cc-used"></i>充电区 <b>${sqm(area)}</b> · ${pct}%<small>充电区基础建设费 <b>${wan(compact.civil)}</b></small></div>
   <div><i class="cc-unused"></i>非充电区 <b>${sqm(r.areaOther)}</b> · ${otherPct}%<small>非充电区基础建设费 <b>${wan(r.civilSaved)}</b></small></div>
   <div>合计 <b>${sqm(total)}</b><small>总基础建设费 <b>${wan(full.civil)}</b></small></div></div>`;
  const fees=`<div class="cc-break"><div>光伏增效 <span>${yuan(d.pv)}</span></div><div>储能增效 <span>${yuan(d.storage)}</span></div><div>减：基准电损 <span>${yuan(d.loss)}</span></div></div>`;
  const columns=(left,right,contrast=false)=>[left,right].map(([label,value,note],i)=>'<div'+(contrast?' class="cc-scope'+(i?' cc-project':'')+'"':'')+'><h3>'+label+'</h3><strong>'+value+'</strong>'+note+'</div>').join('');
  const pair=(name,left,right,cls)=>'<article class="cc-cell cc-dual '+cls+'" aria-label="'+name+'">'+columns(left,right)+'</article>';
  const compare=`<article class="cc-cell cc-pay cc-dual" aria-label="回本与投资对比">${columns(
   ['充电区回本',pay(compact),'<div class="cc-pairline"><div>充电区总投入 <b>'+wan(compact.invest)+'</b></div></div>'],
   ['全面积回本（同口径）',pay(full),'<div class="cc-pairline"><div>项目总投入 <b>'+wan(r.projectInvest)+'</b></div></div>'],true)}
   <div class="cc-split">投入差额 <b>${wan(r.investGap)}</b> · 非充电区土建 ${wan(r.civilSaved)} ＋ 其他成本分摊 ${wan(full.other-compact.other)}</div>
   ${gap<-.00001?`<div class="cc-split">第 9 年末资金缺口 <b>${wan(-gap)}</b></div>`:''}</article>`;
  const rent=`<article class="cc-cell cc-rent"><h3>租金对比 · ${latest.rows.length} 年测算期</h3><div class="cc-dual">${columns(
   ['充电区首年租金',wan(compact.firstRent),'<small>测算期累计：'+wan(compact.rentTotal)+'</small>'],
   ['全站首年租金',wan(full.firstRent),'<small>测算期累计：'+wan(full.rentTotal)+'</small>'],true)}</div></article>`;
  const service=`<div class="cc-break"><div>日充电量 <span>${num(d.kwh)} 度</span></div><div>单度服务费 <span>${new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:4}).format(d.unitFee)} 元/度</span></div></div>`;
  const deductions=`<div class="cc-break"><div>加：品牌收入 <span>${yuan(d.brand)}</span></div><div>加：车生活收入 <span>${yuan(d.carLife)}</span></div><div>减：租金 <span>${yuan(d.rent)}</span></div><div>减：运维 <span>${yuan(d.ops)}</span></div><div>减：税费 <span>${yuan(d.tax)}</span></div></div>`;
  const finance=`<div class="cc-grid">${compare}
   ${pair('单枪日毛利',['单枪运营毛利',yuan(d.perGun,2),'<small>每枪每天 · 服务费及电费收益</small>'],['单枪实际毛利',yuan(d.actualPerGun,2),'<small>每枪每天 · 含配套收入，已扣租金、运维和税费</small>'],'cc-gun')}
   ${goalView(r)}
   ${kpi('每日服务费收入',yuan(d.service),service)}
   ${kpi('每日电费收益',yuan(d.power),fees,'cc-energy')}
   ${kpi('每日场站运营毛利',yuan(d.gross),'<small>服务费 ＋ 电费收益</small>')}
   ${kpi('每日场站实际毛利',yuan(d.actual),deductions,'cc-actual')}${rent}</div>`;
  body.innerHTML=fit?finance.replaceAll('非充电区土建','超出部分土建').replaceAll('充电区','经济方案').replace('全面积回本（同口径）','实际方案回本')+'<div class="sf-reference">经济方案土建 '+wan(compact.civil)+' · 实际土建 '+wan(full.civil)+' ｜ 日毛利按经济方案计算。租金、其他成本按面积分摊，品牌和车生活收入不变。</div>':areaFacts+finance;
 }
 window.paintChargingOnly=report=>{
  latest=report;
  if(!dialog)init();
  document.getElementById('chargingCompareOpen').disabled=false;
  if(dialog.open)paint();
 };
 window.clearChargingOnly=()=>{
  cancelComparison();
  if(body)body.replaceChildren();
  latest=null;
  if(dialog?.open)dialog.close();
  const button=document.getElementById('chargingCompareOpen');
  if(button)button.disabled=true;
 };
})();

const HOUR_LABELS=Array.from({length:24},(_,i)=>`${i}-${i+1}`);
const HOUR_SHARE_KEYS=HOUR_LABELS.map((_,i)=>`hourShare${i}`);
const MONTH_DAYS=[31,28,31,30,31,30,31,31,30,31,30,31];
const MODEL_DEFAULTS={};
const PROVINCE_CONFIGS={};
    const PROVINCE_NAMES = {
      jiangsu: "江苏",
      zhejiang: "浙江",
      chongqing: "重庆",
      guangdong: "广东",
      sichuan: "四川",
      anhui: "安徽",
      hunan: "湖南",
      shanghai: "上海"
    };

PROVINCE_NAMES.hubei="湖北·武汉（试算）";
    const fmt = (n, d = 1) => Number.isFinite(n) ? n.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d }) : "-";
    const wan = n => `${fmt(n, 1)}`;
    const yuanToWan = n => n / 10000;
    const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
    const provinceConfig = x => PROVINCE_CONFIGS[x.province] || PROVINCE_CONFIGS.jiangsu;


    function getInputs() {
      const inputs = Object.fromEntries([...document.querySelectorAll("input[data-key]")].map(input => [input.dataset.key, Number(input.value) || 0]));
      const selects = Object.fromEntries([...document.querySelectorAll("select[data-key]")].map(select => [select.dataset.key, select.value]));
      return { ...MODEL_DEFAULTS, ...inputs, ...selects, monthlyLoad:Number(document.getElementById("loadProfile").value),...(selects.province==="hubei"?{wuhanSummer:Number(document.getElementById("wuhanSummer").value)}:{}) };
    }


    function hourShares(x) {
      const hasManualShares = HOUR_SHARE_KEYS.some(key => Object.prototype.hasOwnProperty.call(x, key));
      const manualShares = HOUR_SHARE_KEYS.map(key => Math.max(Number(x[key]) || 0, 0));
      const defaultShares = provinceConfig(x).hourShares.map(v => Math.max(v, 0));
      const raw = hasManualShares && manualShares.some(value => value > 0) ? manualShares : defaultShares;
      const total = raw.reduce((a, b) => a + b, 0) || 1;
      return raw.map(v => v / total);
    }

    function monthlyShares(x) {
      if (!x.monthlyLoad) return null;
      const cfg = provinceConfig(x);
      return x.monthlyLoad === 1 ? cfg.monthly : cfg.altMonthly[x.monthlyLoad];
    }

    function updateHourShareStatus() {
      const totalEl = document.getElementById("hourShareTotal");
      if (!totalEl) return;
      const values = HOUR_SHARE_KEYS.map(key => {
        const input = document.querySelector(`input[data-key="${key}"]`);
        return Math.max(Number(input?.value) || 0, 0);
      });
      const total = values.reduce((sum, value) => sum + value, 0);
      const isExact = Math.abs(total - 100) < 0.005;
      totalEl.classList.toggle("warn", !isExact);
      totalEl.textContent = total <= 0
        ? "合计0%，测算使用本省默认比例"
        : isExact
          ? `合计${fmt(total, 2)}%`
          : `合计${fmt(total, 2)}%，测算时归一为100%`;
    }

    function resetHourShares(shouldRender = true, mode = 1) {
      const province = document.querySelector('select[data-key="province"]')?.value || "jiangsu";
      const profile = document.getElementById("loadProfile");
      if (profile) profile.value = String(mode);
      const curves = profile && mode ? monthlyShares({province, monthlyLoad:mode}) : null;
      const defaults = curves?.[Number(document.getElementById("hourBandMonth")?.value)] || provinceConfig({province}).hourShares;
      HOUR_SHARE_KEYS.forEach((key, index) => {
        const input = document.querySelector(`input[data-key="${key}"]`);
        if (input) input.value = Number(defaults[index] || 0).toFixed(6);
      });
      updateHourShareStatus();
      if (shouldRender) render();
    }


    function applyProvinceDefaults() {
      const x = getInputs();
      showWuhan(x.province,0); const prices = provinceConfig(x).prices;
      Object.entries(prices).forEach(([key, value]) => {
        const input = document.querySelector(`input[data-key="${key}"]`);
        if (input) input.value = value;
      });
      const opDefaults = {
        lightingCount: 1,
        networkCount: 1,
        barrierCount: 1,
        storeManagerCount: ["zhejiang", "guangdong", "anhui", "hunan"].includes(x.province) ? 1 : 0,
        cleaningCount: 1,
        dayManagerCount: 0,
        nightManagerCount: 0,
        septicCleanCount: 0,
        contingencyCount: 1,
        interconnectRate: 0,
        interconnectUnitFee: 0.15
      };
      Object.entries(opDefaults).forEach(([key, value]) => {
        const input = document.querySelector(`input[data-key="${key}"]`);
        if (input) input.value = value;
      });
      resetHourShares(false);
    }

    function setCashDetailsVisible(visible) {
      document.getElementById("cashTitle").textContent=visible?"20 年现金流量表":"20 年累计净现金流";
      for(const id of ["cashSummary","cashEvents","cashTable"])document.getElementById(id).hidden=!visible;
      if(!visible)for(const id of ["cashSummary","cashEvents","cashRows"])document.getElementById(id).replaceChildren();
    }

    function cashFlowEvents(r) {
      const events=new Map();
      let previous=-r.costs.total, recoveries=0;
      for(const y of r.rows){
        if(!Number.isFinite(y.cumulative))break;
        if(previous<0 && y.cumulative>=0){
          const elapsed=y.year-1+(-previous)/(y.cumulative-previous);
          const name=++recoveries===1?"首次回本":"第 "+recoveries+" 次回本";
          events.set(y.year,{name,elapsed,when:fmt(elapsed,2)+" 年",detail:name+" "+fmt(elapsed,2)+" 年（约第 "+Math.ceil(elapsed*12-1e-9)+" 个月）"});
        }else if(previous>=0 && y.cumulative<0 && recoveries){
          const reason=y.replacementCost>0?"设备更换支出 "+fmt(y.replacementCost,2)+" 万元，":"";
          events.set(y.year,{negative:true,name:"累计转负",when:"缺口 "+fmt(-y.cumulative,2)+" 万",
            detail:"第 "+y.year+" 年"+reason+"年末累计缺口 "+fmt(-y.cumulative,2)+" 万元"});
        }
        previous=y.cumulative;
      }
      return {events,recoveries};
    }

    function drawCashCurve(r,events,slide=false) {
      const chart=slide?document.createElement("canvas"):document.getElementById("cashCurve");
      // The slide uses its own editable title and year-end balance above the plot.
      if(slide){chart.width=2000;chart.height=496;}
      const ctx=chart.getContext("2d");
      const series=[-r.costs.total,...r.rows.slice(0,20).map(row=>row.cumulative)];
      const lo=Math.min(0,...series),hi=Math.max(0,...series);
      const unit=Math.pow(10,Math.floor(Math.log10(Math.max(1,hi-lo)/4)));
      const tick=Math.ceil(Math.max(1,hi-lo)/4/unit)*unit;
      const bottom=Math.floor(lo/tick)*tick,top=Math.ceil(hi/tick)*tick||tick;
      const x=i=>92+i*43.5,y=v=>244-(v-bottom)/(top-bottom)*188,zero=y(0);
      ctx.setTransform(2,0,0,2,0,slide?-80:0);
      ctx.fillStyle="#fff";ctx.fillRect(0,0,1000,288);
      function label(text,a,b,color,align="left",bold=false){
        const size=slide?(bold?20:17):14;
        ctx.fillStyle=color;ctx.textAlign=align;ctx.font=(bold?"600 ":"")+size+"px Microsoft YaHei, sans-serif";
        ctx.fillText(text,a,b);
      }
      function line(a,b,c,d,color,width=1){
        ctx.beginPath();ctx.moveTo(a,b);ctx.lineTo(c,d);ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();
      }
      function dot(a,b,color,size){
        ctx.beginPath();ctx.arc(a,b,size,0,2*Math.PI);ctx.fillStyle=color;ctx.fill();
      }
      if(!slide){
        label("累计净现金流（万元）",12,23,"#203451","left",true);
        label("第 20 年末  "+fmt(series[20],2)+" 万元",962,23,"#203451","right",true);
      }
      const blue="#1ca7e0",orange="#076d99",red="#b53d36";
      for(let k=bottom;k<=top+tick*.001;k+=tick){
        line(x(0),y(k),x(20),y(k),"#e5eaf0");
        label(fmt(k,0),80,y(k)+5,"#53657a","right");
      }
      for(let i=0;i<=20;i++)label(i?String(i):"建设期",x(i),270,"#53657a","center");
      for(const [start,end,color] of [[56,zero,blue],[zero,244,orange]]){
        ctx.save();ctx.beginPath();ctx.rect(0,start,1000,end-start);ctx.clip();
        ctx.beginPath();ctx.moveTo(x(0),zero);
        series.forEach((v,i)=>ctx.lineTo(x(i),y(v)));
        ctx.lineTo(x(20),zero);ctx.fillStyle=color+"15";ctx.fill();
        for(let i=1;i<series.length;i++)line(x(i-1),y(series[i-1]),x(i),y(series[i]),color,3);
        ctx.restore();
      }
      ctx.setLineDash([5,4]);line(x(0),zero,x(20),zero,"#667991",1.5);ctx.setLineDash([]);
      series.forEach((v,i)=>dot(x(i),y(v),v<0?orange:blue,3));
      let last=-200,lane=0;
      for(const [year,event] of events){
        if(year>20)break;
        const a=x(event.negative?year:event.elapsed);
        const b=event.negative?y(series[year]):zero;
        const color=event.negative?red:blue;
        if(event.negative){
          ctx.beginPath();ctx.moveTo(a,b+3);ctx.lineTo(a-7,b+15);ctx.lineTo(a+7,b+15);
          ctx.closePath();ctx.fillStyle=red;ctx.fill();
        }else{
          dot(a,b,"#fff",6);dot(a,b,color,4.5);
        }
        const half=slide?106:75;
        const mid=Math.min(slide?884:905,Math.max(slide?195:160,a));
        lane=mid-last<2*half+10?(lane+1)%3:0;last=mid;
        const ty=event.negative?(zero<145?63:224):(zero<145?181+lane*24:62+lane*24);
        const caption=event.negative?"第 "+year+" 年转负":event.name+" "+event.when;
        line(a,b+(ty>b?6:-6),mid,ty,color+"88");
        ctx.fillStyle="#ffffff";ctx.fillRect(mid-half,ty-(slide?15:12),2*half,slide?26:22);
        label(caption,mid,ty+5,color,"center",true);
      }
      return chart;
    }


const sensitivityLabels=[['单枪日充电量','-10%'],['单枪日充电量','+10%'],['服务费','-0.10元'],['服务费','+0.10元'],['储能台数','-2台'],['储能台数','+2台'],['峰谷价差','扩大20%'],['土地首年成本','+20万']];
function sensitivityInput(report){
 // The profile picker has no data-key. Keep its mode, but omit private model constants.
 return Object.fromEntries(Object.entries(report.result.x).filter(([key])=>
  key==='province'||key==='monthlyLoad'||document.querySelector(`[data-key="${key}"]`)));
}

function initLoadComparison(){
 const el=id=>document.getElementById(id);
 const button=el('compareLoads'),table=el('loadComparison'),body=el('loadCompareRows'),error=el('loadCompareError');
 const peakShares=new Map([[3,15],[1,21],[4,25]]);
 button.hidden=false;
 function toggle(open){
  table.hidden=!open;
  button.setAttribute('aria-expanded',String(open));
  button.textContent=open?'收起负荷对比':'对比负荷分布';
 }
 function row(mode,result,current){
  const first=result.rows[0],tr=document.createElement('tr');
  if(current)tr.setAttribute('aria-current','true');
  const option=el('loadProfile').querySelector(`option[value="${mode}"]`);
  const label=tr.insertCell();
  label.textContent=option.textContent;
  if(current)label.setAttribute('aria-label','当前方案：'+option.textContent);
  if(peakShares.has(mode)){
   const share=document.createElement('span');
   share.textContent=peakShares.get(mode)+'%';
   label.title=option.title;
   label.append(' ',share);
  }
  tr.insertCell().textContent=fmt(first.storageGain,2);
  tr.insertCell().textContent=fmt(first.baseCost-first.electricityIncome,2);
  tr.insertCell().textContent=result.payback==null?'未回本':fmt(result.payback,2)+' 年';
  return tr;
 }
 button.addEventListener('click',async()=>{
  const report=serverReport,revision=requestNumber;
  if(!report||button.disabled)return;
  if(body.childElementCount){toggle(table.hidden);return;}
  const current=()=>serverReport===report&&requestNumber===revision;
  const input=sensitivityInput(report),modes=[...peakShares.keys()];
  if(!peakShares.has(input.monthlyLoad))modes.unshift(input.monthlyLoad);
  button.disabled=true;
  button.textContent='对比中…';
  error.hidden=true;
  try{
   const rows=[];
   for(const mode of modes){
    const active=mode===input.monthlyLoad;
    // Reuse the active result and run the other scenarios one at a time.
    const result=active?report.result:(await api('calculate',{input:{...input,monthlyLoad:mode}})).result;
    if(!current())return;
    rows.push(row(mode,result,active));
   }
   body.replaceChildren(...rows);
   toggle(true);
  }catch(e){
   if(current()){error.textContent='负荷对比失败：'+e.message;error.hidden=false;button.textContent='重试负荷对比';}
  }finally{
   if(current())button.disabled=false;
  }
 });
 return ready=>{
  button.disabled=!ready;
  if(!ready){toggle(false);body.replaceChildren();error.hidden=true;}
 };
}

function renderSensitivity(){
 const root=document.getElementById('sensitivityRows');root.replaceChildren();
 sensitivityLabels.forEach(([name,change],index)=>{
  const tr=document.createElement('tr'),result=serverReport?.sensitivity[index];
  for(const value of [name,change,result?(result.payback?fmt(result.payback,2)+' 年':'未回本'):'未测算',result?wan(result.rows[0].net):'—']){const td=document.createElement('td');td.textContent=value;tr.append(td);}
  const cell=tr.lastChild,button=document.createElement('button');button.type='button';button.textContent=result?'重新测算':'测算此项';button.title=name+' '+change;button.style.marginLeft='8px';
  button.addEventListener('click',async()=>{
   const report=serverReport,revision=requestNumber;if(!report)return;
   root.querySelectorAll('button').forEach(b=>b.disabled=true);button.textContent='计算中…';
   try{
    const input=sensitivityInput(report);
    const r=await api('calculate-sensitivity',{input,index});
    if(serverReport!==report||revision!==requestNumber)return;
    report.sensitivity[index]=r;renderSensitivity();
   }catch(error){if(serverReport===report){button.textContent='重试';button.title=error.message;status('敏感性测算失败：'+error.message);}}
   finally{if(serverReport===report)root.querySelectorAll('button').forEach(b=>b.disabled=false);}
  });
  cell.append(button);root.append(tr);
 });
}

const hourShareGroups=(()=>{
  const bands=['valley','flat','peak','sharp'];
  const percentUnits=1000;
  const hourUnits=1000000;
  function classify(types){
    const indices=types.map(type=>bands.indexOf(type==='deepValley'?'valley':type));
    if(indices.length!==24||indices.includes(-1))throw new Error('分时时段数据不完整');
    return indices;
  }
  function summarize(types,shares){
    const counts=bands.map(()=>0),raw=bands.map(()=>0);
    classify(types).forEach((band,h)=>{counts[band]++;raw[band]+=Math.max(0,shares[h]||0);});
    const total=raw.reduce((a,b)=>a+b,0);
    if(!total)return {counts,totals:raw};
    const exact=raw.map(value=>value/total*100*percentUnits);
    const rounded=exact.map(Math.floor);
    const remainder=100*percentUnits-rounded.reduce((a,b)=>a+b,0);
    const order=bands.map((_,i)=>i).sort((a,b)=>(exact[b]-rounded[b])-(exact[a]-rounded[a]));
    for(const i of order.slice(0,remainder))rounded[i]++;
    return {counts,totals:rounded.map(value=>value/percentUnits)};
  }
  function spread(types,totals){
    const indices=classify(types);
    const counts=bands.map((_,i)=>indices.filter(band=>band===i).length);
    if(totals.length!==bands.length||totals.some(v=>!Number.isFinite(v)||v<0||v>100))throw new Error('各时段占比须为 0% 至 100%');
    const units=totals.map(v=>Math.round(v*hourUnits));
    if(units.reduce((a,b)=>a+b,0)!==100*hourUnits)throw new Error('各时段占比合计须为 100%');
    if(units.some((v,i)=>v&&!counts[i]))throw new Error('该月没有的时段必须填 0%');
    const used=bands.map(()=>0);
    return indices.map(i=>(Math.floor(units[i]/counts[i])+Number(used[i]++<units[i]%counts[i]))/hourUnits);
  }
  return {summarize,spread};
})();

function initHourShareGroups(){
  const month=document.getElementById('hourBandMonth');
  const profile=document.getElementById('loadProfile');
  const apply=document.getElementById('applyHourBands');
  const message=document.getElementById('hourBandStatus');
  const fields=[...document.querySelectorAll('[data-hour-band]')];
  const hourly=[...document.querySelectorAll('#hourShareGrid input[data-key]')];
  const matrices=new Map();
  let signature=null,types,manual=null;
  function rememberManual(){
    profile.value='0';
    manual=hourly.map(field=>field.value);
  }
  function load(mode){
    manual=null;
    if(mode)resetHourShares(false,mode);
    else rememberManual();
  }
  function showTotal(){
    const total=fields.reduce((sum,field)=>sum+(field.valueAsNumber||0),0);
    message.textContent=`合计 ${fmt(total,3)}%`;
    message.classList.toggle('warn',Math.abs(total-100)>1e-6);
  }
  function sync(){
    const inputs=getInputs();
    const source=PROVINCE_CONFIGS[inputs.province]?.sampleTypes?.[Number(month.value)];
    const ref=['anhui','sichuan'].includes(inputs.province)?'江苏参考 · ':'';
    profile.title=inputs.monthlyLoad===2?ref+(source||'运营数据参考'):profile.selectedOptions[0].title;
    types=matrices.get(inputs.province)?.[Number(month.value)];
    const key=types?JSON.stringify([inputs.province,month.value,hourly.map(field=>field.value)]):null;
    if(key!==null&&key===signature)return;
    signature=key;
    const summary=types?hourShareGroups.summarize(types,hourShares(inputs)):null;
    apply.disabled=!summary;
    fields.forEach((field,i)=>{
      field.value=summary?.totals[i]??'';
      field.disabled=!summary?.counts[i];
      field.title=summary?(summary.counts[i]?`对应 ${summary.counts[i]} 小时`:'该月无此时段'):'';
    });
    if(summary)showTotal();
    else{message.classList.remove('warn');message.textContent='等待本省时段数据';}
  }
  for(let i=0;i<12;i++)month.add(new Option(`${i+1}月`,String(i)));
  profile.addEventListener('change',()=>{
    const mode=Number(profile.value);
    if(mode)resetHourShares(false,mode);
    else if(manual)hourly.forEach((field,h)=>{field.value=manual[h];});
    else rememberManual();
    signature=null;
    render();
  });
  month.addEventListener('change',()=>{
    if(profile.value!=='0')resetHourShares(false,Number(profile.value));
    sync();
  });
  document.querySelector('select[data-key="province"]').addEventListener('change',()=>{manual=null;});
  for(const field of hourly)field.addEventListener('input',rememberManual,true);
  fields.forEach(field=>field.addEventListener('input',showTotal));
  apply.addEventListener('click',()=>{
    if(!types)return;
    let values;
    try{values=hourShareGroups.spread(types,fields.map(field=>field.valueAsNumber));}
    catch(error){message.textContent=error.message;message.classList.add('warn');return;}
    hourly.forEach((field,h)=>{field.value=String(values[h]);});
    rememberManual();
    signature=null;
    render();
  });
  document.addEventListener('suwen-session',()=>{matrices.clear();signature=null;month.value='0';load(1);sync();});
  sync();
  return {sync,load,receive(province,matrix){if(matrix)matrices.set(province,matrix);sync();}};
}

    function paintReport() {
      updateHourShareStatus();
      const r = serverReport.result;
      window.paintChargingOnly?.(r);
      const first = r.rows[0];
      document.getElementById("totalCost").textContent = `${wan(r.costs.total)} 万`;
      document.getElementById("cashflowYear1").textContent = `${wan(first.net)} 万`;
      document.getElementById("cashflowYear1").className = `value ${first.net >= 0 ? "positive" : "negative"}`;
      document.getElementById("payback").textContent = r.payback ? `${fmt(r.payback, 2)} 年` : "未回本";
      document.getElementById("energyGain").textContent = `${wan(first.totalGain)} 万`;

      const costRows = [["基础设施", r.costs.civil, "场地面积 × 单价"], ["箱变", r.costs.transformer, "箱变容量 × 单价"], ["外线工程", r.costs.grid, "场地配置输入"], ["光伏系统", r.costs.pv, "光伏功率 × 单价"], ["钢结构", r.costs.steel, "光伏面积 × 单价"], ["储能系统", r.costs.battery, "容量 × 台数 × 单价"], ["充电枪", r.costs.guns, "枪数 × 综合单价"], ["休息区", r.costs.lounge, "面积 × 单价"], ["其他成本", r.costs.other, "场地配置输入"], ["合计", r.costs.total, ""]];
      const worksItems = new Set(["基础设施","钢结构","休息区"]);
      document.getElementById("costRows").innerHTML = costRows.map(([name, value, logic]) => {
        const rate = name==="合计" ? "" : name==="其他成本" ? "未计入" :
          name==="外线工程" ? r.x.vatGrid+"%（取票 "+r.x.vatGridEligible+"%）" :
          (worksItems.has(name)?r.x.vatWorks:r.x.vatEquipment)+"%";
        return `<tr><td>${name}</td><td><strong>${wan(value)}</strong></td><td>${rate}</td><td class="muted">${logic}</td></tr>`;
      }).join("");

      const op = first.opBreakdown;
      const opRows = op.fixedOps !== undefined ? [
        ["Excel年度运维成本", op.fixedOps, "新版模板预设年度运维成本"],
        ["合计", op.total, "SUM"]
      ] : [
        ["充电桩运维费用", op.transformerOps, "2000kVA：1台5，2台7.5，3台10"],
        ["光伏巡检、清洗", op.pvInspect, "江苏/浙江0.2，其他省份0.7"],
        ["照明", op.lighting, "数量 × 0.1"],
        ["网络", op.network, "数量 × 0.1"],
        ["道闸", op.barrier, "数量 × 0.1"],
        ["软件系统", op.software, "变压器功率 / 2000 × 3"],
        ["店长", op.storeManager, "人数 × 省份人工单价"],
        ["卫生", op.cleaning, "人数 × 5.2"],
        ["管理员（日）", op.dayManager, "人数 × 8.346"],
        ["管理员（夜）", op.nightManager, "人数 × 9.102"],
        ["化粪池、沉砂池清污", op.septic, "次数 × 0.15"],
        ["零星维修", op.contingency, "项数 × 1"],
        ["清分通道费", op.clearing, "电费收入+服务费收入 × 6‰"],
        ["互联互通通道费", op.interconnect, "比例 × 单价 × 电费+服务费"],
        ["财产险", op.propertyInsurance, "建设总成本 / 1000"],
        ["公责险", op.liabilityInsurance, "固定0.5"],
        ["合计", op.total, "SUM"]
      ];
      document.getElementById("opRows").innerHTML = opRows.map(([name, value, note]) => `<tr><td>${name}</td><td><strong>${wan(value)}</strong></td><td class="muted">${note}</td></tr>`).join("");

      const profitRows = [["电费收入", first.electricityIncome, "各时段充电量 × 对应电价"], ["实际购电成本", -first.storageCost, "光伏+储能后实际购电成本"], ["服务费收入", first.serviceIncome, "年充电量 × 服务费"], ["品牌收入", first.brand, "第 2 至 7 年计入"], ["车生活收入", first.carLife, "按年计入其他经营收入"], ["光伏增效", first.pvGain, "节省的购电费与余电上网收入"], ["储能增效", first.storageGain, "放电节省的电费减去充电成本"], ["土地成本", -first.landCost, "首年成本，按周期涨幅递增"], ["运维成本", -first.ops, "按运维明细合计"], ["设备更换成本", -first.replacementCost, "按设备更换周期计入"], ["增值税及附加税", -first.tax, "实缴增值税＋附加，已扣可用进项及留抵"], ["首年净现金流", first.net, "收入 - 电费成本 - 土地 - 运维 - 更换 - 税费"]];
      document.getElementById("profitRows").innerHTML = profitRows.map(([name, value, note]) => `<tr><td>${name}</td><td class="${value >= 0 ? "positive" : "negative"}">${wan(value)}</td><td class="muted">${note}</td></tr>`).join("");

      const storageCycleRate = shiftedKwh => shiftedKwh / Math.max(first.storageCycleKwh * 365, 1);
      document.getElementById("storageCompareRows").innerHTML = [
        [r.x.storageStrategy==="practical"?"实际运营":"理想调度", first.ruleStorageGain, first.ruleShiftedKwh, r.x.storageStrategy==="practical"?"首谷充满优先，峰段优先放电，平段消纳剩余电量":"谷段优先，允许平段补电；最多两次等效循环"],
        ["原表策略", first.autoStorageGain, first.autoShiftedKwh, "仅供对比，不计入净现金流"]
      ].map(([name, gain, shift, note]) => `<tr><td>${name}</td><td>${wan(gain)}</td><td>${fmt(shift / 10000, 1)} 万kWh</td><td>${fmt(storageCycleRate(shift) * 100, 1)}%</td><td class="muted">${note}</td></tr>`).join("");

      document.getElementById("energyRows").innerHTML = [["光伏发电量（万kWh）", first.annualPv / 10000, r.rows.reduce((s, y) => s + y.annualPv, 0) / 10000], ["光伏自用电量（万kWh）", first.selfUse / 10000, r.rows.reduce((s, y) => s + y.selfUse, 0) / 10000], ["余电上网（万kWh）", first.exportKwh / 10000, r.rows.reduce((s, y) => s + y.exportKwh, 0) / 10000], ["储能转移电量（万kWh）", first.shiftedKwh / 10000, r.rows.reduce((s, y) => s + y.shiftedKwh, 0) / 10000], ["光伏增效（万元）", first.pvGain, r.pvGainTotal], ["储能增效（万元）", first.storageGain, r.storageGainTotal]].map(([name, y1, total]) => `<tr><td>${name}</td><td>${fmt(y1, 1)}</td><td>${fmt(total, 1)}</td></tr>`).join("");

      const avg = values => values.reduce((s, v) => s + v, 0) / Math.max(values.length, 1);
      const pct = value => `${fmt(value * 100, 1)}%`;
      const storageOps = document.getElementById("storageOps");
      const daily = document.getElementById("dailyArbitrage");
      daily.hidden = !(r.x.batteryUnits * r.x.batteryKwh > 0);
      const delivered = first.shiftedKwh, peak = first.storageOps.peakKwh, gain = first.storageGain * 10000;
      const quantity = kwh => fmt(kwh / 365, 1) + " <small>度</small>";
      const share = (kwh, style) => '<small class="share ' + style + '">' + (delivered > 1e-7 ? pct(kwh / delivered) : "—") + '</small>';
      const price = value => Number.isFinite(value) ? fmt(value, 4) + " <small>元/度</small>" : "—";
      const flat = Math.max(0, delivered - peak);
      daily.innerHTML = `
        <tr><th>首年日均套利电量</th><th>峰段放电（含尖峰）</th><th>平段放电</th></tr>
        <tr><td>${quantity(delivered)}</td><td>${quantity(peak)}${share(peak,"peak")}</td><td>${quantity(flat)}${share(flat,"")}</td></tr>
        <tr><th>日均储能增效</th><th>充放电均价差</th><th>每度净增效</th></tr>
        <tr><td>${fmt(gain / 365, 2)} <small>元</small></td><td>${price(first.storageOps.spread)}</td><td>${price(delivered > 1e-7 ? gain / delivered : null)}</td></tr>`;
      const ratio = (rows, numerator, denominator) => {
        const total = key => rows.reduce((s, y) => s + (key === "shiftedKwh" ? y.shiftedKwh : y.storageOps?.[key] ?? 0), 0);
        return total(denominator) > 1e-7 ? pct(total(numerator) / total(denominator)) : "—";
      };
      const metrics = [
        ["首谷充满率", "首谷结束时满电天数 / 有谷段天数", "fullDays", "valleyDays"],
        ["峰段放电率", "峰、尖峰放电量 / 可放电量", "peakKwh", "availableKwh"],
        ["全天放电率", "全天放电量 / 可放电量", "shiftedKwh", "availableKwh"]
      ];
      storageOps.innerHTML = '<tr><th>储能运营指标</th><th>首年</th><th>30年综合</th></tr>' +
        metrics.map(([name, detail, a, b]) => `<tr><td>${name}<small>${detail}</small></td><td>${ratio([first], a, b)}</td><td>${ratio(r.rows, a, b)}</td></tr>`).join("");
      const utilizationRows = [
        ["光伏自用率", first.selfUse / Math.max(first.annualPv, 1), avg(r.rows.map(y => y.selfUse / Math.max(y.annualPv, 1))), "自用光伏电量 / 光伏发电量"],
        ["光伏余电率", first.exportKwh / Math.max(first.annualPv, 1), avg(r.rows.map(y => y.exportKwh / Math.max(y.annualPv, 1))), "余电上网电量 / 光伏发电量"],
        ["储能利用率", first.shiftedKwh / Math.max(first.storagePotentialKwh, 1), avg(r.rows.map(y => y.shiftedKwh / Math.max(y.storagePotentialKwh, 1))), "实际放电替代电量 / 理论可放电量"],
        ["储能等效循环", first.shiftedKwh / Math.max(first.storageCycleKwh, 1), avg(r.rows.map(y => y.shiftedKwh / Math.max(y.storageCycleKwh, 1))), "年放电量 / 当年单次可输出电量（含SOC窗口及衰减）"]
      ];
      document.getElementById("utilizationRows").innerHTML = utilizationRows.map(([name, y1, avgValue, note], index) => `<tr><td>${name}</td><td>${index < 3 ? pct(y1) : fmt(y1, 0)}</td><td>${index < 3 ? pct(avgValue) : fmt(avgValue, 0)}</td><td class="muted">${note}</td></tr>`).join("");

      const {events,recoveries}=cashFlowEvents(r);
      const milestones=[...events.values()];
      const outstanding=milestones.at(-1)?.negative;
      document.getElementById("payback").nextElementSibling.textContent=outstanding?(r.chartOnly?"首次回本后转负，第 20 年末尚未补足":"首次回本后转负，期末尚未补足"):recoveries>1?"首次回本 · "+milestones.at(-1).detail:"按累计净现金流首次转正计算";
      const showDetails=isAdminAccount()&&!r.chartOnly;
      setCashDetailsVisible(showDetails);
      if(showDetails)renderCashDetails(r,events,milestones,outstanding);
      drawCashCurve(r,events);
      document.dispatchEvent(new CustomEvent("station-report",{detail:r}));

      renderSensitivity(r);
    }

    function renderCashDetails(r,events,milestones,outstanding) {
      const first=r.rows[0];
      const endCredit=r.rows.find(y=>y.vat?.balance===0);
      const recovery=milestones[0]?.detail||"30 年内未回本";
      document.getElementById("cashEvents").innerHTML=milestones.slice(1).map(e=>e.negative?"<b>"+e.detail+"</b>":"<strong>"+e.detail+"</strong>").join("；")+
        (outstanding?"；截至第 30 年末未再次回本。":"")+
        '<div class="muted">回本时间从投运起算，按当年净现金流均匀折算；设备更换支出计入当年。表内列前 20 年，回本判断覆盖 30 年。</div>';
      const exhaustion=!first.vat?.opening?"无建设留抵":endCredit?"第 "+endCredit.year+" 年抵完":"30 年末仍有留抵";
      document.getElementById("cashSummary").innerHTML='<strong>'+recovery+'</strong><span>'+
        '建设进项 '+fmt(first.vat.opening,2)+' 万元 · '+exhaustion+
        '</span><span>单位：万元 · 支出列为正数</span>';
      const cells=values=>values.map(v=>'<td>'+fmt(v,2)+'</td>').join('');
      const years=r.rows.slice(0,20);
      document.getElementById("cashRows").innerHTML='<tr><td>建设期</td>'+'<td>/</td>'.repeat(5)+cells([first.vat?.opening||0,0,-r.costs.total,-r.costs.total])+'</tr>'+
        years.map(y=>{
          const event=events.get(y.year);
          const style=event?(event.negative?"shortfall":"recovered"):"";
          const tag=event?'<small>'+event.name+' · '+event.when+'</small>':"";
          return '<tr class="'+style+'"><td>第 '+y.year+' 年'+tag+'</td>'+
            cells([y.electricityIncome+y.serviceIncome+y.brand+y.carLife,y.storageCost,y.landCost,y.ops,y.replacementCost,y.vat?.balance||0,y.tax,y.net,y.cumulative])+'</tr>';
        }).join('');
    }


let serverReport=null, activeProfile=null, session=null, accounts=[], timer, requestNumber=0;
const sessionKey='suwen-secure-session';
const status=message=>{document.getElementById('calculationStatus').textContent=message;};
const loadComparisonReady=initLoadComparison();
function exportReady(ready){for(const id of ['exportPptBtn','exportScreenshotBtn'])document.getElementById(id).disabled=!ready;loadComparisonReady(ready);if(!ready)window.clearChargingOnly?.();}
function currentUser(){return activeProfile?.username||'';}
function currentAccount(){return activeProfile;}
function isAdminAccount(){return activeProfile?.role==='admin';}
function calculate(){if(!serverReport)throw new Error('请等待测算完成');return serverReport.result;}
function priceTypeMatrix(){if(!serverReport)throw new Error('请先测算');return serverReport.priceTypes;}
function saveSession(value){session=value;if(value)sessionStorage.setItem(sessionKey,JSON.stringify(value));else sessionStorage.removeItem(sessionKey);}
async function api(route,body={},authenticated=true,retry=true){
  const base=window.SUWEN_SETTINGS?.apiUrl?.replace(/\/$/,'');
  if(!base)throw new Error('账号服务尚未配置，请联系管理员完成部署');
  const response=await fetch(`${base}/${route}`,{method:'POST',headers:{'Content-Type':'application/json',...(authenticated&&session?{Authorization:`Bearer ${session.access_token}`}:{})},body:JSON.stringify(body)});
  const data=await response.json().catch(()=>({error:'服务响应错误'}));
  if(response.status===401&&authenticated&&retry&&session?.refresh_token){
    try{saveSession(await api('refresh',{refresh_token:session.refresh_token},false,false));return await api(route,body,true,false);}catch(error){localLogout();throw error;}
  }
  if(!response.ok){if(authenticated&&(response.status===401||response.status===403))localLogout();throw new Error(response.status===546?'计算触及服务器运行限制，请稍后重试或联系管理员':data.error||data.message||`请求失败（${response.status}）`);}
  return data;
}
function setAuthVisible(visible){
  setCashDetailsVisible(false);
  const chart=document.getElementById('cashCurve');
  chart.getContext('2d').clearRect(0,0,chart.width,chart.height);
  document.getElementById('loginView').classList.toggle('hidden',visible);
  document.getElementById('appShell').classList.toggle('hidden',!visible);
  document.getElementById('accountToggleBtn').classList.toggle('hidden',!isAdminAccount());
  document.getElementById('adminEnergyOpen').classList.toggle('hidden',!visible||!isAdminAccount());
  document.getElementById('currentUser').textContent=visible?`${currentUser()} · ${isAdminAccount()?'管理员':PROVINCE_NAMES[activeProfile.province]}`:'';
}
function localLogout(){clearTimeout(timer);requestNumber++;saveSession(null);activeProfile=null;serverReport=null;accounts=[];exportReady(false);document.getElementById('accountPanel').classList.add('hidden');document.getElementById('loginPassword').value='';setAuthVisible(false);document.dispatchEvent(new Event('suwen-session'));}
async function logout(){if(!document.dispatchEvent(new Event('suwen-before-logout',{cancelable:true})))return;try{if(session)await api('logout');}finally{localLogout();}}
async function startSession(){
  const me=await api('me');activeProfile=me.profile;
  Object.keys(PROVINCE_CONFIGS).forEach(key=>delete PROVINCE_CONFIGS[key]);Object.assign(PROVINCE_CONFIGS,me.metadata);
  const select=document.querySelector('select[data-key="province"]');
  document.querySelector('select[data-key="storageStrategy"]').value='ideal';
  for(const option of select.options){option.disabled=!Object.hasOwn(PROVINCE_CONFIGS,option.value);option.hidden=option.disabled;}
  if(!isAdminAccount())select.value=activeProfile.province;
  else if(!Object.hasOwn(PROVINCE_CONFIGS,select.value))select.value=Object.keys(PROVINCE_CONFIGS)[0];
  select.disabled=!isAdminAccount();applyProvinceDefaults();setAuthVisible(true);document.dispatchEvent(new Event('suwen-session'));await refreshReport();
}
async function login(){
  const button=document.getElementById('loginBtn'),error=document.getElementById('loginError');button.disabled=true;error.textContent='';
  try{const username=document.getElementById('loginUsername').value.trim().toLowerCase(),password=document.getElementById('loginPassword').value;saveSession(await api('login',{username,password},false));document.getElementById('loginPassword').value='';await startSession();}
  catch(e){localLogout();error.textContent=e.message;}finally{button.disabled=false;}
}
async function refreshReport(){
  if(!activeProfile)return;
  hourBandEditor.sync();
  const id=++requestNumber;serverReport=null;exportReady(false);status('正在测算…');
  try{
    const input=getInputs();
    const report=await api('calculate',{input});
    if(id!==requestNumber||!activeProfile)return;
    hourBandEditor.receive(input.province,report.priceTypes);
    serverReport=report;paintReport();status('测算已更新');exportReady(true);
  }catch(error){if(id===requestNumber){status(error.message);serverReport=null;exportReady(false);}}
}
function render(){updateHourShareStatus();hourBandEditor.sync();clearTimeout(timer);requestNumber++;serverReport=null;exportReady(false);status('参数已修改，等待测算…');timer=setTimeout(refreshReport,350);}
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
async function renderAccounts(){
  if(!isAdminAccount())return;
  const data=await api('accounts');accounts=data.accounts;
  document.getElementById('accountRows').innerHTML=accounts.map(account=>`<tr><td>${escapeHtml(account.username)}</td><td>${escapeHtml(PROVINCE_NAMES[account.province]||'管理员')}</td><td>${account.enabled?'启用':'停用'}</td><td><input class="mini-input account-password" type="password" data-user-id="${escapeHtml(account.user_id)}" placeholder="12位以上新密码" autocomplete="new-password"></td><td><button data-action="update" data-user-id="${escapeHtml(account.user_id)}">改密</button><button data-action="toggle" data-user-id="${escapeHtml(account.user_id)}" ${account.user_id===activeProfile.user_id?'disabled':''}>${account.enabled?'停用':'启用'}</button><button data-action="delete" data-user-id="${escapeHtml(account.user_id)}" ${account.user_id===activeProfile.user_id?'disabled':''}>删除</button></td></tr>`).join('');
}
async function addAccount(){
  const button=document.getElementById('addAccountBtn');button.disabled=true;
  try{await api('create-account',{username:document.getElementById('newAccountName').value.trim().toLowerCase(),password:document.getElementById('newAccountPassword').value,province:document.getElementById('newAccountProvince').value});document.getElementById('newAccountName').value='';document.getElementById('newAccountPassword').value='';await renderAccounts();}catch(e){alert(e.message);}finally{button.disabled=false;}
}
async function handleAccountAction(event){
  const button=event.target.closest('button[data-action]');if(!button)return;
  const account=accounts.find(a=>a.user_id===button.dataset.userId);if(!account)return;
  const op=button.dataset.action;button.disabled=true;
  try{
    if(op==='update'){
      const input=[...document.querySelectorAll('.account-password')].find(el=>el.dataset.userId===account.user_id);
      await api('reset-password',{user_id:account.user_id,password:input.value});input.value='';
      if(account.user_id===activeProfile.user_id){await logout();return;}
    }else if(op==='toggle')await api('toggle-account',{user_id:account.user_id,enabled:!account.enabled});
    else if(op==='delete'){if(!confirm(`确认删除账户 ${account.username}？`))return;await api('delete-account',{user_id:account.user_id});}
    await renderAccounts();
  }catch(e){alert(e.message);}finally{button.disabled=false;}
}
document.getElementById('loginBtn').addEventListener('click',login);
document.getElementById('loginPassword').addEventListener('keydown',event=>{if(event.key==='Enter')login();});
document.getElementById('logoutBtn').addEventListener('click',()=>logout().catch(()=>localLogout()));
document.getElementById('exportScreenshotBtn').addEventListener('click',exportScreenshot);
document.getElementById('accountToggleBtn').addEventListener('click',async()=>{if(!isAdminAccount())return;document.getElementById('accountPanel').classList.toggle('hidden');try{await renderAccounts();}catch(e){alert(e.message);}});
document.getElementById('addAccountBtn').addEventListener('click',addAccount);
document.getElementById('accountRows').addEventListener('click',handleAccountAction);
document.getElementById('resetHourSharesBtn').addEventListener('click',()=>resetHourShares(true));
document.querySelectorAll('input[data-key]').forEach(el=>el.addEventListener('input',render));
document.querySelectorAll('select[data-key]').forEach(el=>el.addEventListener('change',()=>{if(el.dataset.key==='province')applyProvinceDefaults();render();}));
function showWuhan(province,summer){
 const active=province==='hubei'
 document.getElementById('wuhanOptions').classList.toggle('hidden',!active)
 document.getElementById('wuhanSummer').value=summer?'1':'0'
 document.getElementById('summerNote').classList.toggle('hidden',!summer)
}
document.getElementById('wuhanSummer').addEventListener('change',e=>{showWuhan('hubei',Number(e.target.value));render()})
const hourBandEditor=initHourShareGroups();
// Remove the legacy plaintext account cache on this origin during migration.
localStorage.removeItem('ev-calc-accounts');sessionStorage.removeItem('ev-calc-current-user');
try{session=JSON.parse(sessionStorage.getItem(sessionKey)||'null');}catch{saveSession(null);}
setAuthVisible(false);exportReady(false);
if(session)startSession().catch(error=>{localLogout();document.getElementById('loginError').textContent=error.message;});
if(!window.SUWEN_SETTINGS?.apiUrl)document.getElementById('loginError').textContent='账号服务尚未配置，请联系管理员完成部署';
