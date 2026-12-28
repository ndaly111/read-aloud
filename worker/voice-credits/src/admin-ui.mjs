// Self-contained admin page. No third-party scripts or fonts on the private order view.
export const styles = `
*{box-sizing:border-box}
:root{--ink:#262622;--muted:#645f54;--paper:#fffdf7;--rule:#dcd5c7;--accent:#a43520;--green:#18624c}
body{margin:0;background:#f5f1e7;color:var(--ink);font:15px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{width:min(1110px,94%);margin:auto;padding:26px 0 60px}
header,summary{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}
.mast{padding-bottom:12px;border-bottom:2px solid var(--ink);font-weight:650}
.mast em{color:var(--accent);padding:0 4px}
h1,h2,h3{font-family:Georgia,serif;line-height:1.1;font-weight:400;margin:0;letter-spacing:-.025em}
h1{margin:24px 0;font-style:italic;font-size:clamp(34px,5.5vw,58px)}
h2{font-size:clamp(29px,3.5vw,38px)}h3{font-size:25px}
p,small{color:var(--muted)}small{font-weight:400;font-size:13px}p{font-size:14px;margin:9px 0 16px}
nav{display:flex;flex-wrap:wrap;gap:6px 24px;border-block:1px solid var(--rule);padding:8px 0}
a{color:var(--accent);text-underline-offset:4px;font-weight:650;font-size:14px}
nav a{text-decoration:none;padding:5px 0}a:hover{text-decoration:underline}
section{margin-top:38px;scroll-margin-top:14px}
#purchases{margin-top:18px}.test{background:#ffdf88;color:#4b3107;padding:10px}
.metrics{display:grid;grid-template-columns:repeat(5,1fr);background:var(--ink);color:var(--paper);border-radius:8px;padding:20px 0;gap:12px 0}
.metric{padding:0 16px;border-left:1px solid #ffffff38}.metric:first-child{border:0}
.metric span{font-size:13px;font-weight:600;color:#efe6cf}.metric b{display:block;font:normal clamp(24px,2.65vw,34px)/1.4 Georgia,serif}
.metric small{display:block;color:#d7d0be;font-size:12px}
article,details,.months,#voice-table{margin-top:14px;background:var(--paper);border:1px solid var(--rule);border-radius:8px;overflow:hidden}
article header{padding:18px 18px 0}article p{margin:6px 18px 14px}.foot{font-size:13px;padding-top:10px}
.badge{font-size:12px;font-weight:650;color:#80511c;background:#f7ead1;border-radius:12px;padding:3px 10px}
.win{color:var(--green);background:#e4f2ea}
.letter{font-size:12px;border:1px solid var(--rule);background:#f7f3e9;padding:2px 6px;border-radius:4px;margin-right:3px}
.total{color:var(--green);font-size:23px}.total small{white-space:nowrap}
summary{display:list-item;cursor:pointer;padding:14px 16px;font-weight:650;color:var(--accent)}
summary small{float:right;margin-top:2px}details p{padding:0 16px}
.history{max-height:430px;overflow:auto}.history th{position:sticky;top:0}
table{border-spacing:0;width:100%;background:var(--paper);font-size:14px}
th,td{text-align:right;padding:11px 15px;border-top:1px solid #e8e2d6}
th{background:#ede8dc;color:#534e44;font-size:13px;font-weight:650}
th:first-child,td:first-child,.orders-table :is(td,th):nth-child(-n+3){text-align:left}
td:not(:first-child){white-space:nowrap}.orders-table td:nth-child(3){white-space:normal;overflow-wrap:anywhere;max-width:285px}
tbody tr:hover{background:#faf6ec}strong{color:var(--green)}
#voice-table td:first-child{font-weight:600}#voice-table small{font-size:12px}
#voice-table td:last-child small{display:block}
#voice-table th{padding:0}
button{display:block;padding:14px 15px;border:0;color:inherit;background:none;cursor:pointer;width:100%;text-align:inherit;font:inherit}
button:hover,th[aria-sort] button{color:var(--accent);background:#f4e2d7}
button:focus-visible{outline-offset:-3px}
button:after{content:' ↕';font-size:11px}th[aria-sort=descending] button:after{content:' ↓'}th[aria-sort=ascending] button:after{content:' ↑'}
.track{background:#deddd2;display:inline-block;height:6px;width:min(12vw,145px);vertical-align:middle;margin-right:10px;border-radius:3px}
.track i{display:block;background:var(--green);height:100%;border-radius:3px;min-width:2px}
#voice-table td:last-child b{display:inline-block;min-width:4.2em}
.top{display:inline-block;margin-top:20px}
@media(max-width:960px){
 .metrics{grid-template-columns:repeat(3,1fr)}.metric:nth-child(4){border-left:0}
 th,td{padding:10px 8px}.compare th{font-size:12px}
}
@media(max-width:760px){
 .compare,.compare tbody,.compare td{display:block}
 .compare thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 .compare tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 5px;border-top:1px solid var(--rule);padding:12px}
 .compare td,.orders-table td:nth-child(-n+3){border:none;padding:0;text-align:left;white-space:normal;font-weight:550;font-size:14px}
 .compare td:first-child{grid-column:1/-1}
 .compare td:not(:first-child):before{content:attr(data-label);display:block;font-size:12px;color:var(--muted);font-weight:400}
 .orders-table td:is(:nth-child(2),:nth-child(3)){grid-column:1/-1;max-width:none}
 .orders-table td:is(:nth-child(2),:nth-child(3)):before{display:inline;margin-right:7px}
 .track{display:none}button{padding:12px 6px}
}
@media(max-width:600px){
 main{padding-top:14px}.mast{gap:3px}nav{display:grid;grid-template-columns:1fr 1fr;gap:2px 14px}
 .metrics{grid-template-columns:repeat(2,1fr)}.metric{padding:0 11px}
 .metric:nth-child(odd){border-left:0}.metric:nth-child(4){border-left:1px solid #ffffff38}
 .metric:last-child{grid-column:1/-1}.metric:last-child b{display:inline;margin-left:10px}
 summary small{display:block;float:none;margin-left:17px}.total{font-size:19px}
 article header{padding:14px 12px 0}article p{margin-left:12px;margin-right:12px}
 td,th{padding:9px 5px;font-size:13px}th,button{font-size:12px}
 #voice-table td:first-child{overflow-wrap:anywhere}#voice-table td:last-child small{white-space:normal}
 #voice-table td:last-child{width:27%}#voice-table small{font-size:11px}
 button{padding:10px 3px}button:after{font-size:10px}
}
`;

export const sortVoices = `
const table = document.getElementById('voice-table');
if (table) {
  const headers = [...table.tHead.rows[0].cells];
  const body = table.tBodies[0];
  headers.forEach((th, i) => {
    th.querySelector('button').addEventListener('click', () => {
      const previous = th.getAttribute('aria-sort');
      const asc = previous ? previous === 'descending' : i === 0;
      headers.forEach(h => h.removeAttribute('aria-sort'));
      th.setAttribute('aria-sort', asc ? 'ascending' : 'descending');
      const value = row => row.cells[i].dataset.value;
      const rows = [...body.rows].sort((a,b) => {
        const cmp = i === 0 ? value(a).localeCompare(value(b)) : Number(value(a)) - Number(value(b));
        return asc ? cmp : -cmp;
      });
      body.append(...rows);
    });
  });
}
`;
