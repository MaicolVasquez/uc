// Horario v1: dos ISO UTC separados por /. Compatible con el VARCHAR existente.
// Lima usa UTC-05:00 durante todo el año. Las fechas antiguas no se reinterpretan.
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
function parseSchedule(value){
 const parts=String(value||'').split('/');if(parts.length!==2||!parts.every(v=>ISO.test(v)))return null;
 const [start,end]=parts;const a=Date.parse(start),b=Date.parse(end);if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a)return null;
 if(new Date(a).toISOString()!==start||new Date(b).toISOString()!==end)return null;
 return {start,end};
}
function local(value){
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(String(value||'')))throw Error('Indica fecha y hora de inicio y fin.');
 const d=new Date(value+'-05:00');if(!Number.isFinite(+d)||new Date(+d-5*3600000).toISOString().slice(0,16)!==value)throw Error('Fecha no válida.');return d;
}
function addMonths(date,n){const d=new Date(+date-5*3600000),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+n);const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();d.setUTCDate(Math.min(day,last));return new Date(+d+5*3600000);}
function buildScheduleSeries(start,end,repeat='none',occurrences=1,now=Date.now()){
 const a=local(start),b=local(end);if(+b<=+a||+b<=now||+b-+a>7*86400000)throw Error('El fin debe ser futuro, posterior al inicio y dentro de siete días.');
 if(!['none','weekly','fortnightly','monthly'].includes(repeat))throw Error('Repetición no válida.');
 const n=repeat==='none'?1:Number(occurrences);if(!Number.isInteger(n)||n<2&&repeat!=='none'||n>12||n<1)throw Error('Elige entre 2 y 12 ocurrencias.');
 const duration=+b-+a;return Array.from({length:n},(_,i)=>{const next=repeat==='monthly'?addMonths(a,i):new Date(+a+i*(repeat==='fortnightly'?15:7)*86400000);return next.toISOString()+'/'+new Date(+next+duration).toISOString();});
}
module.exports={parseSchedule,buildScheduleSeries};
