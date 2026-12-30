export interface Clip {
  seconds: number;
  audio: string;
  lang: string;
  giga: { text: string; ms: number };
  tiny: { text: string; ms: number };
  gigaFirst: boolean;
}

/** One self-contained page. Transcripts are data, never markup: the script sets them as text. */
export function renderPage(clips: Clip[]): string {
  const data = JSON.stringify(clips).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Сравнение распознавания</title>
<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px 16px}
section{border-top:1px solid #8886;padding:20px 0}audio{width:100%}p{margin:10px 0}b{margin-right:8px}
button{font:inherit;padding:8px 14px;margin:4px 6px 0 0;border:1px solid #888;border-radius:8px;background:none;color:inherit;cursor:pointer}
button[aria-pressed=true]{background:#2563eb;border-color:#2563eb;color:#fff}
#sum{border-top:2px solid;padding-top:16px;white-space:pre-line}
</style></head><body><h1>Какой текст точнее?</h1>
<p>Послушайте запись и выберите вариант. Названия моделей появятся, когда вы оцените все записи.</p>
<main></main><div id="sum" role="status"></div>
<script>
const clips=${data};
const votes=Array(clips.length).fill(null);
const el=(t,x)=>{const e=document.createElement(t);if(x!==undefined)e.textContent=x;return e};
const main=document.querySelector("main"),sum=document.getElementById("sum");
const options=[["A","Точнее А"],["B","Точнее Б"],["same","Одинаково хорошо"],["bad","Оба плохо"]];
function total(){
  const done=votes.filter(Boolean).length;
  if(done<clips.length){sum.textContent="Оценено "+done+" из "+clips.length;return}
  const n={giga:0,tiny:0,same:0,bad:0};
  votes.forEach((v,i)=>{if(v==="A")n[clips[i].gigaFirst?"giga":"tiny"]++;else if(v==="B")n[clips[i].gigaFirst?"tiny":"giga"]++;else n[v]++});
  sum.textContent="Итог\\nGigaAM точнее: "+n.giga+"\\nTinyASR точнее: "+n.tiny+"\\nОдинаково хорошо: "+n.same+"\\nОба плохо: "+n.bad;
}
clips.forEach((c,i)=>{
  const s=el("section");s.append(el("h2","Запись "+(i+1)+" ("+c.seconds.toFixed(0)+" с)"));
  const a=el("audio");a.controls=true;a.preload="none";a.src="data:audio/ogg;base64,"+c.audio;s.append(a);
  const pair=c.gigaFirst?[c.giga,c.tiny]:[c.tiny,c.giga];
  ["А","Б"].forEach((name,k)=>{const p=el("p");p.append(el("b",name),document.createTextNode(pair[k].text||"(пусто)"));s.append(p)});
  const bs=options.map(([v,label])=>{const b=el("button",label);b.setAttribute("aria-pressed","false");
    b.addEventListener("click",()=>{votes[i]=v;bs.forEach(x=>x.setAttribute("aria-pressed",String(x===b)));total()});s.append(b);return b});
  main.append(s);
});
total();
</script></body></html>`;
}
