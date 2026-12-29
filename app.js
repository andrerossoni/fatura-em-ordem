import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

(function(){
"use strict";

/* ============================================================
   Parcelas e Assinaturas
   O app guarda só dois tipos de compromisso:
     · compra parcelada — N parcelas iguais, com fim
     · assinatura       — mesma cobrança todo mês, sem fim
   Tudo o mais (compra à vista, estorno, limite do cartão,
   categorias) saiu do app em 29/12/2026.
   ============================================================ */

var DEFAULT_CFG = {
  cardName:"Meu cartão", closingDay:28, dueDay:5,
  categories:[], catsVersion:0,
  limitTotal:0, limitUsedAtSync:0, limitSyncAt:0, limitSyncedAt:"",
  limitRoundCents:true, limitVersion:0
};

/* A limpeza única que apagou compras à vista e estornos. A marca fica em
   `cats_version`, coluna que já existia e deixou de ter outro uso. */
var CLEAN_VERSION = 6;
var OLD_BACKUP_KEY = "parcelas-assinaturas/backup-antes-da-limpeza";

var MONTHS = ["janeiro","fevereiro","março","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro"];
var MONTHS_ABBR = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];

var brl = new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"});
function money(c){ return brl.format((c||0)/100); }
function pad(n){ return String(n).padStart(2,"0"); }
function plural(n, um, muitos){ return n + " " + (n === 1 ? um : muitos); }
function faltam(n){ return (n === 1 ? "falta " : "faltam ") + plural(n, "parcela", "parcelas"); }

function todayISO(){ var d=new Date(); return d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate()); }
function parseISO(s){ var p=String(s||"").split("-"); return { y:+p[0], m:(+p[1])-1, d:+p[2] }; }
function daysInMonth(y,m){ return new Date(y,m+1,0).getDate(); }
function cycleOf(y,m){ return y*12+m; }
function cycleYM(c){ return { y:Math.floor(c/12), m:((c%12)+12)%12 }; }
function dayDiff(a,b){ return Math.round((Date.UTC(b.y,b.m,b.d)-Date.UTC(a.y,a.m,a.d))/86400000); }
function fmtDMY(o){ return pad(o.d)+"/"+pad(o.m+1)+"/"+o.y; }
function fmtDM(o){ return pad(o.d)+"/"+pad(o.m+1); }

/* O ciclo é identificado pelo mês em que a fatura fecha. */
function closingOf(c,cfg){ var ym=cycleYM(c); return { y:ym.y, m:ym.m, d:Math.min(cfg.closingDay, daysInMonth(ym.y,ym.m)) }; }
function dueOf(c,cfg){
  var cc = cfg.dueDay > cfg.closingDay ? c : c+1;
  var ym = cycleYM(cc);
  return { y:ym.y, m:ym.m, d:Math.min(cfg.dueDay, daysInMonth(ym.y,ym.m)) };
}
/* Compra até o dia do fechamento entra na fatura que fecha naquele dia. */
function cycleForDate(iso,cfg){
  var p = parseISO(iso);
  if(!p.y) return currentCycle(cfg);
  var close = Math.min(cfg.closingDay, daysInMonth(p.y,p.m));
  var c = cycleOf(p.y,p.m);
  return p.d > close ? c+1 : c;
}
function currentCycle(cfg){ return cycleForDate(todayISO(), cfg); }
/* O nome da fatura é o mês em que ela é paga — é assim que o banco chama. */
function cycleName(c,cfg){ var d=dueOf(c,cfg); return MONTHS[d.m]+" de "+d.y; }
function cycleShort(c,cfg){ var d=dueOf(c,cfg); return MONTHS_ABBR[d.m]+"/"+String(d.y).slice(2); }


/* ============================ estado ============================ */

var state = { cfg: JSON.parse(JSON.stringify(DEFAULT_CFG)), entries: [], view: null };
var session = null;

function normalize(id, o){
  var cycle = o.cycle === null || o.cycle === undefined || o.cycle === "" || !isFinite(+o.cycle)
    ? null : Math.round(+o.cycle);
  return {
    id: id,
    amount: Math.max(0, Math.round(Number(o.amount)||0)),
    date: typeof o.date === "string" ? o.date.slice(0,10) : todayISO(),
    time: typeof o.time === "string" ? o.time : "",
    category: typeof o.category === "string" ? o.category : "",
    isCredit: !!o.isCredit,
    installments: Math.min(72, Math.max(1, Math.round(Number(o.installments)||1))),
    note: typeof o.note === "string" ? o.note.slice(0,400) : "",
    cycle: cycle,
    recurring: !!o.recurring,
    endCycle: o.endCycle === null || o.endCycle === undefined || !isFinite(+o.endCycle) ? null : Math.round(+o.endCycle),
    skips: Array.isArray(o.skips) ? o.skips.map(Number).filter(isFinite).map(Math.round) : [],
    createdAt: Number(o.createdAt) || 0
  };
}
function newId(){ return "e"+Date.now().toString(36)+Math.random().toString(36).slice(2,7); }

/* ---- conversão entre o formato do app e as colunas do Postgres ---- */
function entryToRow(e){
  return {
    id: e.id, user_id: session.user.id, amount: e.amount, date: e.date, time: e.time,
    category: e.category, is_credit: e.isCredit, installments: e.installments, note: e.note,
    cycle: e.cycle, recurring: e.recurring, end_cycle: e.endCycle, skips: e.skips,
    created_at: new Date(e.createdAt || Date.now()).toISOString()
  };
}
function entryFromRow(r){
  return normalize(r.id, {
    amount: r.amount, date: r.date, time: r.time, category: r.category,
    isCredit: r.is_credit, installments: r.installments, note: r.note,
    cycle: r.cycle, recurring: r.recurring, endCycle: r.end_cycle, skips: r.skips,
    createdAt: r.created_at ? new Date(r.created_at).getTime() : 0
  });
}
function cfgToRow(){
  var c = state.cfg;
  return {
    user_id: session.user.id,
    card_name: c.cardName, closing_day: c.closingDay, due_day: c.dueDay,
    categories: c.categories, cats_version: c.catsVersion,
    limit_total: c.limitTotal, limit_used_at_sync: c.limitUsedAtSync,
    limit_sync_at: c.limitSyncAt, limit_synced_at: c.limitSyncedAt,
    limit_round_cents: c.limitRoundCents, limit_version: c.limitVersion,
    updated_at: new Date().toISOString()
  };
}
function cfgFromRow(r){
  return {
    cardName: r.card_name || DEFAULT_CFG.cardName,
    closingDay: Math.min(31, Math.max(1, Number(r.closing_day) || DEFAULT_CFG.closingDay)),
    dueDay: Math.min(31, Math.max(1, Number(r.due_day) || DEFAULT_CFG.dueDay)),
    categories: Array.isArray(r.categories) ? r.categories.map(String) : [],
    catsVersion: Number(r.cats_version) || 0,
    limitTotal: Math.max(0, Number(r.limit_total) || 0),
    limitUsedAtSync: Math.max(0, Number(r.limit_used_at_sync) || 0),
    limitSyncAt: Math.max(0, Number(r.limit_sync_at) || 0),
    limitSyncedAt: r.limit_synced_at || "",
    limitRoundCents: r.limit_round_cents !== false,
    limitVersion: Number(r.limit_version) || 0
  };
}

/* ---- escrita: atualiza a tela na hora e grava em seguida ---- */
function saveFail(err, what){
  console.error(err);
  toast("Não deu para salvar " + what + ". Confira a internet — o que está na tela não se perdeu.");
}
function putEntry(e){
  var i = state.entries.findIndex(function(x){ return x.id === e.id; });
  if(i >= 0) state.entries[i] = e; else state.entries.push(e);
  render();
  sb.from("entries").upsert(entryToRow(e)).then(function(r){
    if(r.error) saveFail(r.error, "isso");
  });
}
function dropEntry(id){
  state.entries = state.entries.filter(function(x){ return x.id !== id; });
  render();
  sb.from("entries").delete().eq("id", id).then(function(r){
    if(r.error) saveFail(r.error, "a exclusão");
  });
}
function putConfig(){
  render();
  sb.from("settings").upsert(cfgToRow()).then(function(r){
    if(r.error) saveFail(r.error, "os ajustes");
  });
}


/* ============================ cálculo ============================ */

/* O compromisso fica preso à fatura em que foi lançado (guardado em e.cycle);
   a data serve só de referência. Linhas antigas, sem o campo, caem pela data. */
function baseCycleOf(e){
  return (e.cycle === null || e.cycle === undefined) ? cycleForDate(e.date, state.cfg) : e.cycle;
}
function isSub(e){ return !!e.recurring; }
function nameOf(e){
  return (e.note || "").trim() || (e.category || "").trim() || "Sem nome";
}
/* nome que o usuário nunca escreveu aparece apagado, convidando a corrigir */
function nameHTML(e){
  var n = nameOf(e);
  return n === "Sem nome" ? '<strong class="no-name">Sem nome</strong>' : "<strong>" + esc(n) + "</strong>";
}
/* Uma assinatura vale nesta fatura? Da fatura em que começou em diante, até `endCycle`
   se houver, pulando os meses que o usuário tirou um a um. */
function recurresIn(e, c){
  var b = baseCycleOf(e);
  if(c < b) return false;
  if(e.endCycle !== null && e.endCycle !== undefined && c > e.endCycle) return false;
  return e.skips.indexOf(c) === -1;
}
/* O que cai na fatura `c`: cada parcela e cada assinatura ativa.
   `k` é o número da parcela, `n` o total (0 para assinatura, que não tem fim). */
function occurrencesIn(c){
  var out = [];
  state.entries.forEach(function(e){
    var b = baseCycleOf(e);
    if(isSub(e)){
      if(recurresIn(e, c)) out.push({ e:e, k:(c-b)+1, n:0, base:b });
      return;
    }
    if(c >= b && c < b + e.installments) out.push({ e:e, k:(c-b)+1, n:e.installments, base:b });
  });
  out.sort(function(a,z){ return z.e.amount - a.e.amount || nameOf(a.e).localeCompare(nameOf(z.e)); });
  return out;
}
function summarize(c){
  var s = { inst:0, sub:0, total:0, nInst:0, nSub:0, occ:occurrencesIn(c) };
  s.occ.forEach(function(o){
    if(isSub(o.e)){ s.sub += o.e.amount; s.nSub++; }
    else { s.inst += o.e.amount; s.nInst++; }
  });
  s.total = s.inst + s.sub;
  return s;
}

/* ---- visão por compromisso, não por mês ---- */
/* Parcelas que ainda vão cair, contando a da fatura aberta. */
function remainingOf(e, cur){
  var b = baseCycleOf(e);
  if(isSub(e)) return 0;
  if(cur < b) return e.installments;
  return Math.max(0, e.installments - (cur - b));
}
function instList(){
  var cur = currentCycle(state.cfg);
  return state.entries.filter(function(e){ return !isSub(e); }).map(function(e){
    var b = baseCycleOf(e);
    var falta = remainingOf(e, cur);
    return {
      e:e, base:b, n:e.installments, falta:falta,
      pagas: Math.max(0, Math.min(e.installments, cur - b)),
      atual: Math.max(1, Math.min(e.installments, (cur - b) + 1)),
      fim: b + e.installments - 1,
      restante: falta * e.amount,
      total: e.installments * e.amount,
      ativa: falta > 0
    };
  }).sort(function(a,z){ return z.restante - a.restante || z.e.amount - a.e.amount; });
}
function subList(){
  var cur = currentCycle(state.cfg);
  return state.entries.filter(isSub).map(function(e){
    var b = baseCycleOf(e);
    var meses = 0;
    for(var c=b;c<cur;c++) if(recurresIn(e,c)) meses++;
    return {
      e:e, base:b, meses:meses, jaPagou:meses*e.amount,
      futura: b > cur,
      ativa: e.endCycle === null || e.endCycle === undefined || e.endCycle >= cur
    };
  }).sort(function(a,z){ return z.e.amount - a.e.amount; });
}


/* ============================ render ============================ */

var $ = function(id){ return document.getElementById(id); };
function esc(s){
  return String(s).replace(/[&<>"']/g, function(ch){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch];
  });
}

function render(){
  var cfg = state.cfg;
  var cur = currentCycle(cfg);
  if(state.view === null) state.view = cur;

  $("cardName").textContent = cfg.cardName || "Meu cartão";
  renderStrip(cur);
  renderMonth(state.view, cur);
  renderProjection(cur);
  renderAll(cur);
}

function renderStrip(cur){
  var cfg = state.cfg;
  var close = closingOf(cur,cfg), prevClose = closingOf(cur-1,cfg);
  var t = parseISO(todayISO());
  var span = dayDiff(prevClose, close), done = dayDiff(prevClose, t);
  var pct = span > 0 ? Math.max(0, Math.min(100, (done/span)*100)) : 0;

  $("stripFill").style.width = pct.toFixed(1) + "%";
  $("stripStart").innerHTML = "abriu <b>" + fmtDM(prevClose) + "</b>";
  $("stripEnd").innerHTML = "fecha <b>" + fmtDM(close) + "</b>";

  var left = dayDiff(t, close);
  $("sideDays").textContent = left === 0 ? "hoje" : left > 0 ? plural(left, "dia", "dias") : "já fechou";
}

function renderMonth(c, cur){
  var cfg = state.cfg;
  var close = closingOf(c,cfg), due = dueOf(c,cfg);
  var s = summarize(c);

  $("invLabel").textContent = cycleShort(c, cfg);
  $("invMonth").textContent = cycleName(c, cfg);
  $("invDates").textContent = "fecha em " + fmtDMY(close) + " · você paga em " + fmtDMY(due);
  $("invHero").textContent = money(s.total);
  $("topbarTotal").textContent = money(s.total);

  $("invPill").className = "pill " + (c === cur ? "open" : c < cur ? "closed" : "future");
  $("invPill").textContent = c === cur ? "mês atual" : c < cur ? "já passou" : "ainda vai chegar";

  var left = dayDiff(parseISO(todayISO()), close);
  $("invStatus").textContent = c === cur
    ? (left === 0 ? "Esta fatura fecha hoje." : left > 0 ? "Esta fatura fecha em " + plural(left, "dia", "dias") + "." : "Esta fatura já fechou.")
    : c < cur ? "Fatura de um mês que já passou." : "Previsão: só muda se você acrescentar ou apagar alguma coisa.";

  $("tileInst").textContent = money(s.inst);
  $("tileInstSub").textContent = s.nInst ? plural(s.nInst, "compra sendo paga", "compras sendo pagas") : "nenhuma parcela";
  $("tileSub").textContent = money(s.sub);
  $("tileSubSub").textContent = s.nSub ? plural(s.nSub, "assinatura ativa", "assinaturas ativas") : "nenhuma assinatura";

  $("mesCount").textContent = s.occ.length ? plural(s.occ.length, "cobrança", "cobranças") : "";
  $("mesList").innerHTML = s.occ.length ? monthGroups(s) : vazioMes();
  $("navCount").textContent = (instList().filter(function(r){ return r.ativa; }).length
    + subList().filter(function(r){ return r.ativa; }).length) || "";
}

function vazioMes(){
  return '<div class="empty"><p>Nada cai nesta fatura.</p>'
    + '<div class="empty-acts">'
    + '<button class="btn add-inst" data-act="new-inst">+ Compra parcelada</button>'
    + '<button class="btn add-sub" data-act="new-sub">+ Assinatura</button>'
    + "</div></div>";
}

function monthGroups(s){
  var parcelas = s.occ.filter(function(o){ return !isSub(o.e); });
  var assinaturas = s.occ.filter(function(o){ return isSub(o.e); });
  return grupo("Parcelas de compras", "inst", parcelas, s.inst)
       + grupo("Assinaturas", "sub", assinaturas, s.sub);
}
function grupo(titulo, tipo, lista, soma){
  if(!lista.length) return "";
  return '<div class="grp"><div class="grp-head"><span class="grp-t"><i class="swatch '+tipo+'"></i>'
    + titulo + "</span><span class=\"grp-v\">" + money(soma) + "</span></div>"
    + lista.map(function(o){ return linhaMes(o); }).join("") + "</div>";
}
function linhaMes(o){
  var e = o.e;
  var chip = isSub(e)
    ? '<span class="chip sub">todo mês</span>'
    : '<span class="chip inst">parcela ' + o.k + " de " + o.n + "</span>";
  var sub = isSub(e)
    ? "assinatura desde " + cycleShort(o.base, state.cfg)
    : o.n + "x de " + money(e.amount) + " · 1ª parcela em " + cycleShort(o.base, state.cfg)
      + " · última em " + cycleShort(o.base + o.n - 1, state.cfg);

  return '<div class="led-row">'
    + '<span class="led-main"><span class="led-title">' + nameHTML(e) + chip + "</span>"
    + '<span class="led-sub">' + sub + "</span></span>"
    + '<span class="led-amt">' + money(e.amount) + "</span>"
    + '<span class="led-acts">'
    + '<button class="link-btn" data-act="edit" data-id="' + e.id + '">mudar</button>'
    + '<button class="link-btn" data-act="del" data-id="' + e.id + '">apagar</button>'
    + "</span></div>";
}

function renderProjection(cur){
  var cfg = state.cfg, N = 12, data = [];
  for(var i=0;i<N;i++){
    var c = cur+i, s = summarize(c);
    data.push({ c:c, inst:s.inst, sub:s.sub, total:s.total });
  }
  var max = data.reduce(function(a,d){ return Math.max(a, d.total); }, 0) || 1;
  var maxIdx = 0;
  data.forEach(function(d,i){ if(d.total > data[maxIdx].total) maxIdx = i; });

  $("projChart").innerHTML = data.map(function(d,i){
    var h = Math.max(2, (d.total/max)*104);
    var hi = d.total ? (d.inst/d.total)*h : 0;
    var hs = d.total ? (d.sub/d.total)*h : 0;
    var cls = "col" + (d.c === state.view ? " is-current" : "");
    var showVal = (i === 0 || i === maxIdx || d.c === state.view) ? " show" : "";
    var label = d.total === 0 ? "—" : brl.format(d.total/100).replace("R$", "").trim();
    return '<button class="'+cls+'" data-cycle="'+d.c+'" title="'+esc(cycleName(d.c,cfg)+": "+money(d.total))+'">'
      + '<span class="col-plot"><span class="col-val'+showVal+'" style="bottom:'+(h+7).toFixed(1)+'px">'+label+"</span>"
      + '<span class="col-bar" style="height:'+h.toFixed(1)+'px">'
      + '<span class="seg sub" style="height:'+hs.toFixed(1)+'px"></span>'
      + '<span class="seg inst" style="height:'+hi.toFixed(1)+'px"></span>'
      + "</span></span>"
      + '<span class="col-x">'+cycleShort(d.c,cfg)+"</span></button>";
  }).join("");

  var ultimo = data[N-1];
  var hoje = data[0];
  $("projNote").textContent = hoje.total === 0
    ? "Quando você cadastrar uma compra parcelada ou uma assinatura, ela aparece aqui mês a mês."
    : "Neste mês são " + money(hoje.total) + ". Daqui a 11 meses, se você não acrescentar nada, serão "
      + money(ultimo.total) + " — as parcelas vão acabando, as assinaturas continuam. Clique numa barra para abrir aquele mês.";
}

function renderAll(cur){
  var cfg = state.cfg;

  /* ---- assinaturas ---- */
  var subs = subList();
  var ativas = subs.filter(function(r){ return r.ativa; });
  var canceladas = subs.filter(function(r){ return !r.ativa; });
  var mensal = ativas.reduce(function(a,r){ return a + r.e.amount; }, 0);
  $("sumSubs").textContent = money(mensal);
  $("sumSubsNote").textContent = ativas.length
    ? plural(ativas.length, "assinatura ativa", "assinaturas ativas") + " · " + money(mensal*12) + " por ano"
    : "nenhuma assinatura ativa";
  $("subMeta").textContent = ativas.length ? plural(ativas.length, "ativa", "ativas") : "";
  $("subList").innerHTML = ativas.length ? ativas.map(cardSub).join("") : vazio("assinatura", "new-sub", "+ Assinatura");
  $("subDoneBox").hidden = !canceladas.length;
  $("subDoneLabel").textContent = plural(canceladas.length, "assinatura cancelada", "assinaturas canceladas");
  $("subDoneList").innerHTML = canceladas.map(cardSub).join("");

  /* ---- compras parceladas ---- */
  var insts = instList();
  var andando = insts.filter(function(r){ return r.ativa; });
  var quitadas = insts.filter(function(r){ return !r.ativa; });
  var deve = andando.reduce(function(a,r){ return a + r.restante; }, 0);
  var fim = andando.reduce(function(a,r){ return Math.max(a, r.fim); }, 0);
  $("sumInst").textContent = money(deve);
  $("sumInstNote").textContent = andando.length
    ? plural(andando.length, "compra sendo paga", "compras sendo pagas") + " · a última acaba em " + cycleShort(fim, cfg)
    : "nenhuma compra parcelada";
  $("instMeta").textContent = andando.length ? plural(andando.length, "em andamento", "em andamento") : "";
  $("instList").innerHTML = andando.length ? andando.map(cardInst).join("") : vazio("compra parcelada", "new-inst", "+ Compra parcelada");

  $("doneBox").hidden = !quitadas.length;
  $("doneLabel").textContent = plural(quitadas.length, "compra já quitada", "compras já quitadas");
  $("doneList").innerHTML = quitadas.map(cardInst).join("");
}

function vazio(oque, act, botao){
  return '<div class="empty"><p>Nenhuma ' + oque + ' cadastrada ainda.</p>'
    + '<div class="empty-acts"><button class="btn" data-act="' + act + '">' + botao + "</button></div></div>";
}
function acoes(e){
  return '<span class="obj-acts">'
    + '<button class="link-btn" data-act="edit" data-id="' + e.id + '">mudar</button>'
    + '<button class="link-btn" data-act="del" data-id="' + e.id + '">apagar</button>'
    + "</span>";
}
function cardInst(r){
  var cfg = state.cfg;
  var pct = Math.max(0, Math.min(100, (r.pagas / r.n) * 100));
  var linha2 = r.ativa
    ? (r.base > currentCycle(cfg)
        ? "Começa na fatura de " + cycleShort(r.base, cfg) + " · " + r.n + "x de " + money(r.e.amount)
        : (r.pagas === 0 ? "A primeira parcela cai agora" : "Já pagou " + r.pagas + " de " + r.n)
          + " · " + faltam(r.falta)
          + " (" + money(r.restante) + ") · a última cai em " + cycleShort(r.fim, cfg))
    : "Terminou em " + cycleShort(r.fim, cfg) + " · " + r.n + "x de " + money(r.e.amount) + " · " + money(r.total) + " no total";

  return '<div class="obj' + (r.ativa ? "" : " is-done") + '">'
    + '<div class="obj-top"><span class="obj-name"><i class="swatch inst"></i>' + nameHTML(r.e)
    + '<span class="chip inst">' + (r.ativa ? r.n + "x de " + money(r.e.amount) : "quitada") + "</span></span>"
    + '<span class="obj-v">' + money(r.ativa ? r.restante : r.total) + '<span class="obj-v-k">'
    + (r.ativa ? "falta pagar" : "pago") + "</span></span></div>"
    + '<div class="obj-bar"><div class="obj-fill" style="width:' + pct.toFixed(1) + '%"></div></div>'
    + '<div class="obj-foot"><div class="obj-meta">' + linha2 + "</div>" + acoes(r.e) + "</div></div>";
}
function cardSub(r){
  var cfg = state.cfg;
  var linha2 = !r.ativa
    ? "Cancelada · valia até a fatura de " + cycleShort(r.e.endCycle, cfg)
    : r.futura
      ? "A primeira cobrança cai na fatura de " + cycleShort(r.base, cfg)
      : "Cobrada desde " + cycleShort(r.base, cfg) + " · já foram " + plural(r.meses, "mês", "meses")
        + ", " + money(r.jaPagou) + " até agora";

  return '<div class="obj' + (r.ativa ? "" : " is-done") + '">'
    + '<div class="obj-top"><span class="obj-name"><i class="swatch sub"></i>' + nameHTML(r.e)
    + '<span class="chip sub">' + (r.ativa ? "todo mês" : "cancelada") + "</span></span>"
    + '<span class="obj-v">' + money(r.e.amount) + '<span class="obj-v-k">por mês</span></span></div>'
    + '<div class="obj-foot"><div class="obj-meta">' + linha2 + "</div>" + acoes(r.e) + "</div></div>";
}


/* ============================ diálogos ============================ */

var lastFocus = null;
function openSheet(id){
  lastFocus = document.activeElement;
  $(id).hidden = false;
}
function closeSheet(id){
  $(id).hidden = true;
  if(lastFocus && lastFocus.focus) lastFocus.focus();
}
document.addEventListener("keydown", function(ev){
  if(ev.key !== "Escape") return;
  ["entryScrim","cfgScrim","delScrim","impScrim"].forEach(function(id){ if(!$(id).hidden) closeSheet(id); });
});
["entryScrim","cfgScrim","delScrim","impScrim"].forEach(function(id){
  $(id).addEventListener("mousedown", function(ev){ if(ev.target === $(id)) closeSheet(id); });
});

var toastTimer = null;
function toast(msg){
  var t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function(){ t.classList.remove("show"); }, 3200);
}

/* ---------- máscara de dinheiro ---------- */
function centsOf(input){ return parseInt(String(input.value).replace(/\D/g,"") || "0", 10); }
function setCents(input, c){
  var s = String(Math.max(0, Math.round(c||0)));
  while(s.length < 3) s = "0"+s;
  var int = s.slice(0,-2), dec = s.slice(-2);
  input.value = int.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "," + dec;
}
$("fAmount").addEventListener("input", function(){
  setCents(this, parseInt(String(this.value).replace(/\D/g,"").slice(0,11) || "0", 10));
  syncEntry();
});
$("fAmount").addEventListener("focus", function(){
  var t = this;
  setTimeout(function(){ t.setSelectionRange(t.value.length, t.value.length); }, 0);
});


/* ---------- nova / editar ---------- */

var editingId = null;
var kind = "inst";   /* "inst" = compra parcelada, "sub" = assinatura */

function setKind(k){
  kind = k;
  var inst = k === "inst";
  $("kindInst").setAttribute("aria-checked", inst ? "true" : "false");
  $("kindSub").setAttribute("aria-checked", inst ? "false" : "true");
  $("fInstWrap").hidden = !inst;
  $("fNameLabel").textContent = inst ? "O que você comprou?" : "Qual é a assinatura?";
  $("fName").placeholder = inst ? "Ex.: Geladeira" : "Ex.: Netflix";
  $("fAmountLabel").textContent = inst ? "Valor de cada parcela" : "Valor por mês";
  $("fCycleLabel").textContent = inst ? "A primeira parcela cai na fatura de" : "A primeira cobrança cai na fatura de";
  if(!editingId) $("entryTitle").textContent = inst ? "Nova compra parcelada" : "Nova assinatura";
  syncEntry();
}
$("kindInst").addEventListener("click", function(){ setKind("inst"); });
$("kindSub").addEventListener("click", function(){ setKind("sub"); });
$("fName").addEventListener("input", syncEntry);
$("fInstN").addEventListener("input", syncEntry);
$("fCycle").addEventListener("change", syncEntry);

/* O mês entra por uma lista, não por uma data: assim ninguém precisa saber a regra
   de virada do fechamento para acertar em que fatura a cobrança cai. */
function fillCycles(sel){
  var cfg = state.cfg, cur = currentCycle(cfg);
  var html = "";
  for(var c = cur - 24; c <= cur + 12; c++){
    var marca = c === cur ? " (este mês)" : c === cur+1 ? " (mês que vem)" : "";
    html += '<option value="'+c+'">'+cycleName(c,cfg)+marca+"</option>";
  }
  $("fCycle").innerHTML = html;
  var alvo = (sel === null || sel === undefined) ? cur : sel;
  if(alvo < cur-24 || alvo > cur+12){
    $("fCycle").insertAdjacentHTML("afterbegin", '<option value="'+alvo+'">'+cycleName(alvo,cfg)+"</option>");
  }
  $("fCycle").value = String(alvo);
}

function syncEntry(){
  var cfg = state.cfg;
  var valor = centsOf($("fAmount"));
  var base = Math.round(+$("fCycle").value);
  var n = kind === "inst" ? Math.min(72, Math.max(2, Math.round(+$("fInstN").value || 2))) : 0;
  var nome = $("fName").value.trim();

  var html = "";
  if(!valor){
    html = '<span class="calc-wait">Preencha o valor para ver o resumo.</span>';
  }else if(kind === "inst"){
    html = '<span class="l">' + n + " parcelas de<b>" + money(valor) + "</b></span>"
      + '<span class="l sum">Total da compra<b>' + money(valor*n) + "</b></span>"
      + '<span class="calc-txt">' + (nome ? esc(nome) : "Esta compra") + " vai aparecer da fatura de <b>"
      + cycleName(base,cfg) + "</b> até a de <b>" + cycleName(base+n-1,cfg) + "</b>. Depois disso, não aparece mais.</span>";
  }else{
    html = '<span class="l">Todo mês<b>' + money(valor) + "</b></span>"
      + '<span class="l sum">Em um ano<b>' + money(valor*12) + "</b></span>"
      + '<span class="calc-txt">' + (nome ? esc(nome) : "Esta assinatura") + " vai aparecer em toda fatura a partir da de <b>"
      + cycleName(base,cfg) + "</b>, sem data para acabar. Você pode apagar quando cancelar.</span>";
  }
  $("fSummary").innerHTML = html;
}

function openEntry(entry, tipo){
  editingId = entry ? entry.id : null;
  $("entrySave").textContent = entry ? "Salvar mudança" : "Cadastrar";

  if(entry){
    $("entryTitle").textContent = isSub(entry) ? "Mudar assinatura" : "Mudar compra parcelada";
    $("fName").value = nameOf(entry) === "Sem nome" ? "" : nameOf(entry);
    setCents($("fAmount"), entry.amount);
    $("fInstN").value = Math.max(2, entry.installments);
    fillCycles(baseCycleOf(entry));
    setKind(isSub(entry) ? "sub" : "inst");
  }else{
    $("fName").value = "";
    setCents($("fAmount"), 0);
    $("fInstN").value = 2;
    fillCycles(state.view);
    setKind(tipo || "inst");
  }
  openSheet("entryScrim");
  setTimeout(function(){ $("fName").focus(); }, 30);
}

function collect(){
  var nome = $("fName").value.trim();
  if(!nome){ toast("Escreva um nome, senão depois você não reconhece."); $("fName").focus(); return null; }
  var amount = centsOf($("fAmount"));
  if(amount <= 0){ toast("Falta o valor."); $("fAmount").focus(); return null; }

  var sub = kind === "sub";
  var n = sub ? 1 : Math.min(72, Math.max(2, Math.round(+$("fInstN").value || 2)));
  var base = Math.round(+$("fCycle").value);
  var existing = editingId ? state.entries.find(function(x){ return x.id === editingId; }) : null;

  /* A data só sobrevive se o mês não mudou; fora isso ela vira o fechamento do mês
     escolhido, para que uma linha reimportada caia na mesma fatura. */
  var date = (existing && baseCycleOf(existing) === base)
    ? existing.date
    : (function(){ var o = closingOf(base, state.cfg); return o.y+"-"+pad(o.m+1)+"-"+pad(o.d); })();

  return normalize(editingId || newId(), {
    amount: amount,
    date: date,
    time: "",
    category: existing ? existing.category : "",
    isCredit: false,
    installments: n,
    note: nome,
    recurring: sub,
    endCycle: sub && existing ? existing.endCycle : null,
    skips: sub && existing ? existing.skips : [],
    cycle: base,
    createdAt: existing ? existing.createdAt || Date.now() : Date.now()
  });
}

$("entrySave").addEventListener("click", function(){
  var e = collect();
  if(!e) return;
  var editou = !!editingId;
  putEntry(e);
  closeSheet("entryScrim");
  toast(editou ? "Pronto, mudado."
    : e.recurring ? "Assinatura cadastrada: " + money(e.amount) + " todo mês desde a fatura de " + cycleName(e.cycle, state.cfg) + "."
    : "Compra cadastrada: " + e.installments + " parcelas de " + money(e.amount) + ", da fatura de "
      + cycleName(e.cycle, state.cfg) + " até a de " + cycleName(e.cycle + e.installments - 1, state.cfg) + ".");
});
$("entryCancel").addEventListener("click", function(){ closeSheet("entryScrim"); });
$("entryClose").addEventListener("click", function(){ closeSheet("entryScrim"); });


/* ---------- apagar ---------- */

var deletingId = null, deletingCycle = null;
function deletingEntry(){
  return deletingId ? state.entries.find(function(x){ return x.id === deletingId; }) : null;
}
function askDelete(id){
  var e = state.entries.find(function(x){ return x.id === id; });
  if(!e) return;
  deletingId = id;
  deletingCycle = state.view;
  var nome = nameOf(e);

  if(isSub(e)){
    $("delTitle").textContent = "Apagar " + nome;
    $("delOnlyThis").hidden = false;
    $("delOnlyThis").textContent = "Tirar só da fatura de " + cycleShort(deletingCycle, state.cfg);
    $("delConfirm").textContent = "Apagar de " + cycleShort(deletingCycle, state.cfg) + " em diante";
    $("delFoot").className = "sheet-foot stack";
    $("delBody").innerHTML = "<b>" + esc(nome) + "</b> é uma assinatura de " + money(e.amount) + " por mês."
      + "<br><br>Se você só não foi cobrado neste mês, tire o mês. Se cancelou a assinatura, apague deste mês em diante"
      + " — os meses que já passaram continuam no histórico.";
  }else{
    $("delTitle").textContent = "Apagar " + nome;
    $("delOnlyThis").hidden = true;
    $("delConfirm").textContent = "Apagar a compra inteira";
    $("delFoot").className = "sheet-foot";
    $("delBody").innerHTML = "<b>" + esc(nome) + "</b> são " + e.installments + " parcelas de " + money(e.amount)
      + " (" + money(e.amount * e.installments) + " no total)."
      + "<br><br>Apagar tira a compra de todos os meses, inclusive os que já passaram. Não dá para desfazer.";
  }
  openSheet("delScrim");
}
$("delConfirm").addEventListener("click", function(){
  var e = deletingEntry();
  if(e && isSub(e)){
    var b = baseCycleOf(e);
    if(deletingCycle <= b){
      dropEntry(e.id);
      toast("Assinatura apagada.");
    }else{
      var novo = normalize(e.id, e);
      novo.endCycle = deletingCycle - 1;
      novo.skips = e.skips.filter(function(c){ return c < deletingCycle; });
      putEntry(novo);
      toast("Encerrada a partir da fatura de " + cycleName(deletingCycle, state.cfg) + ".");
    }
  }else if(e){
    dropEntry(e.id);
    toast("Compra apagada.");
  }
  deletingId = null;
  closeSheet("delScrim");
});
$("delOnlyThis").addEventListener("click", function(){
  var e = deletingEntry();
  if(e && isSub(e)){
    var novo = normalize(e.id, e);
    if(novo.skips.indexOf(deletingCycle) === -1) novo.skips = novo.skips.concat([deletingCycle]);
    putEntry(novo);
    toast("Fora da fatura de " + cycleName(deletingCycle, state.cfg) + "; os outros meses seguem.");
  }
  deletingId = null;
  closeSheet("delScrim");
});
$("delCancel").addEventListener("click", function(){ closeSheet("delScrim"); });
$("delClose").addEventListener("click", function(){ closeSheet("delScrim"); });


/* ---------- ajustes ---------- */

function openCfg(){
  $("cName").value = state.cfg.cardName;
  $("cClose").value = state.cfg.closingDay;
  $("cDue").value = state.cfg.dueDay;
  $("btnOldBackup").hidden = !oldBackup();
  syncCfgHint();
  openSheet("cfgScrim");
}
function syncCfgHint(){
  var cd = Math.min(31, Math.max(1, Math.round(+$("cClose").value || 1)));
  var dd = Math.min(31, Math.max(1, Math.round(+$("cDue").value || 1)));
  $("cfgHint").textContent = "Sua fatura fecha todo dia " + cd + " e é paga no dia " + dd
    + (dd > cd ? " do mesmo mês." : " do mês seguinte.")
    + " Isso só muda os nomes e as datas que aparecem na tela.";
}
$("cClose").addEventListener("input", syncCfgHint);
$("cDue").addEventListener("input", syncCfgHint);
$("cfgSave").addEventListener("click", function(){
  state.cfg.cardName = ($("cName").value.trim() || "Meu cartão").slice(0,48);
  state.cfg.closingDay = Math.min(31, Math.max(1, Math.round(+$("cClose").value || 28)));
  state.cfg.dueDay = Math.min(31, Math.max(1, Math.round(+$("cDue").value || 5)));
  putConfig();
  closeSheet("cfgScrim");
  toast("Ajustes salvos.");
});
$("cfgCancel").addEventListener("click", function(){ closeSheet("cfgScrim"); });
$("cfgClose").addEventListener("click", function(){ closeSheet("cfgScrim"); });


/* ---------- navegação ---------- */

var VIEW_NAMES = { mes:"Este mês", tudo:"Tudo que eu pago" };
function setView(v){
  Array.prototype.forEach.call(document.querySelectorAll(".view"), function(el){
    el.hidden = el.getAttribute("data-view") !== v;
  });
  Array.prototype.forEach.call(document.querySelectorAll(".nav-item[data-view]"), function(b){
    b.classList.toggle("is-on", b.getAttribute("data-view") === v);
  });
  $("viewTitle").textContent = VIEW_NAMES[v] || "Este mês";
  /* o seletor de mês só faz sentido na tela do mês */
  $("invDates").hidden = v !== "mes";
  $("topbarTotal").hidden = v !== "mes";
  document.querySelector(".cyc").hidden = v !== "mes";
  $("goToday").hidden = v !== "mes" || state.view === currentCycle(state.cfg);
  window.scrollTo(0, 0);
}
Array.prototype.forEach.call(document.querySelectorAll(".nav-item[data-view]"), function(b){
  b.addEventListener("click", function(){ setView(this.getAttribute("data-view")); });
});

function goCycle(c){
  state.view = c;
  render();
  $("goToday").hidden = (state.view === currentCycle(state.cfg));
}
$("btnNewInst").addEventListener("click", function(){ openEntry(null, "inst"); });
$("btnNewSub").addEventListener("click", function(){ openEntry(null, "sub"); });
$("btnConfig").addEventListener("click", openCfg);
$("prevCycle").addEventListener("click", function(){ goCycle(state.view - 1); });
$("nextCycle").addEventListener("click", function(){ goCycle(state.view + 1); });
$("goToday").addEventListener("click", function(){ goCycle(currentCycle(state.cfg)); });

/* um só ouvinte para as três listas */
document.addEventListener("click", function(ev){
  var b = ev.target.closest("button[data-act]");
  if(!b) return;
  var act = b.getAttribute("data-act");
  if(act === "new-inst") return openEntry(null, "inst");
  if(act === "new-sub") return openEntry(null, "sub");
  var e = state.entries.find(function(x){ return x.id === b.getAttribute("data-id"); });
  if(!e) return;
  if(act === "edit") openEntry(e);
  if(act === "del") askDelete(e.id);
});
$("projChart").addEventListener("click", function(ev){
  var b = ev.target.closest("button[data-cycle]");
  if(b) goCycle(+b.getAttribute("data-cycle"));
});


/* ============================ acesso ============================ */

var EMAIL_KEY = "fatura-em-ordem/email";

function rememberedEmail(){
  try{ return localStorage.getItem(EMAIL_KEY) || ""; }catch(e){ return ""; }
}
function rememberEmail(v){
  try{ v ? localStorage.setItem(EMAIL_KEY, v) : localStorage.removeItem(EMAIL_KEY); }catch(e){}
}

var authMode = "in";

function paintAuth(){
  var known = rememberedEmail();
  var signup = authMode === "up";
  $("authTitle").textContent = signup ? "Criar acesso" : "Parcelas e Assinaturas";
  $("authSub").textContent = signup
    ? "Escolha o e-mail e a senha que vão abrir o app. Depois disso, só a senha é pedida."
    : (known ? "Digite a senha para abrir." : "Entre com o e-mail e a senha do seu acesso.");
  $("authEmailField").hidden = !signup && !!known;
  $("authEmail").value = signup ? $("authEmail").value : known;
  $("authConfirmField").hidden = !signup;
  $("authGo").textContent = signup ? "Criar acesso" : "Entrar";
  $("authSwap").textContent = signup ? "Já tenho acesso" : "Criar acesso";
  $("authForget").hidden = signup || !known;
  $("authMsg").textContent = "";
  $("authMsg").className = "auth-msg";
}
function authError(msg){
  $("authMsg").textContent = msg;
  $("authMsg").className = "auth-msg bad";
}
function authInfo(msg){
  $("authMsg").textContent = msg;
  $("authMsg").className = "auth-msg good";
}
function showAuth(){
  $("authScrim").hidden = false;
  $("app").hidden = true;
  paintAuth();
  setTimeout(function(){ ($("authEmailField").hidden ? $("authPass") : $("authEmail")).focus(); }, 40);
}

async function doAuth(){
  var email = ($("authEmailField").hidden ? rememberedEmail() : $("authEmail").value.trim()).toLowerCase();
  var pass = $("authPass").value;
  if(!email){ authError("Informe o e-mail."); return; }
  if(pass.length < 8){ authError("A senha precisa de pelo menos 8 caracteres."); return; }

  $("authGo").disabled = true;
  try{
    if(authMode === "up"){
      if(pass !== $("authConfirm").value){ authError("As duas senhas não são iguais."); return; }
      var up = await sb.auth.signUp({ email: email, password: pass });
      if(up.error) throw up.error;
      rememberEmail(email);
      if(!up.data.session){
        authInfo("Conta criada. Confirme pelo link enviado para " + email + " e volte aqui para entrar.");
        authMode = "in";
        setTimeout(paintAuth, 60);
        return;
      }
      session = up.data.session;
    }else{
      var inn = await sb.auth.signInWithPassword({ email: email, password: pass });
      if(inn.error) throw inn.error;
      rememberEmail(email);
      session = inn.data.session;
    }
    $("authPass").value = "";
    $("authConfirm").value = "";
    await enterApp();
  }catch(err){
    var m = String(err && err.message || err);
    if(/Invalid login/i.test(m)) authError("E-mail ou senha não conferem.");
    else if(/already registered/i.test(m)) authError("Esse e-mail já tem acesso — use a opção 'Já tenho acesso'.");
    else if(/Email not confirmed/i.test(m)) authError("Falta confirmar o e-mail. Procure a mensagem do Supabase na caixa de entrada.");
    else authError(m);
  }finally{
    $("authGo").disabled = false;
  }
}

$("authGo").addEventListener("click", doAuth);
$("authForm").addEventListener("submit", function(ev){ ev.preventDefault(); doAuth(); });
$("authSwap").addEventListener("click", function(){
  authMode = authMode === "up" ? "in" : "up";
  paintAuth();
});
$("authForget").addEventListener("click", function(){
  rememberEmail("");
  paintAuth();
  $("authEmail").focus();
});
$("btnOut").addEventListener("click", async function(){
  await sb.auth.signOut();
  session = null;
  state.entries = [];
  state.cfg = JSON.parse(JSON.stringify(DEFAULT_CFG));
  showAuth();
});


/* ======================= arquivo de dados ======================= */

function baixarJSON(nome, payload){
  var blob = new Blob([JSON.stringify(payload, null, 2)], { type:"application/json" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000);
}
function oldBackup(){
  try{ return localStorage.getItem(OLD_BACKUP_KEY) || ""; }catch(e){ return ""; }
}

$("btnExport").addEventListener("click", function(){
  baixarJSON("parcelas-assinaturas-" + todayISO() + ".json",
    { app:"parcelas-assinaturas", version:2, exportedAt:new Date().toISOString(),
      cfg:state.cfg, entries:state.entries });
  toast("Arquivo baixado.");
});
$("btnOldBackup").addEventListener("click", function(){
  var raw = oldBackup();
  if(!raw){ toast("Esse backup não está mais neste navegador."); return; }
  var blob = new Blob([raw], { type:"application/json" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "fatura-em-ordem-antes-da-limpeza.json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000);
  toast("Backup antigo baixado.");
});

$("btnImport").addEventListener("click", function(){
  $("impFile").value = "";
  $("impInfo").textContent = "Só entram compras parceladas e assinaturas. Nada é apagado: o que já está aqui continua.";
  $("impInfo").className = "hint";
  openSheet("impScrim");
});
$("impClose").addEventListener("click", function(){ closeSheet("impScrim"); });
$("impCancel").addEventListener("click", function(){ closeSheet("impScrim"); });
$("impGo").addEventListener("click", async function(){
  var f = $("impFile").files && $("impFile").files[0];
  if(!f){ $("impInfo").textContent = "Escolha o arquivo primeiro."; $("impInfo").className = "hint warn"; return; }

  var botao = this;
  botao.disabled = true;
  try{
    var raw = await f.text();
    var data = JSON.parse(raw);
    var list = Array.isArray(data) ? data : (Array.isArray(data.entries) ? data.entries : null);
    if(!list) throw new Error("não achei a lista de lançamentos nesse arquivo");

    /* só parceladas e assinaturas: o resto deste app não sabe mostrar */
    var rows = list.map(function(o){ return normalize(o.id || newId(), o); })
      .filter(function(e){ return !e.isCredit && (e.recurring || e.installments > 1); })
      .map(function(e){ if(!e.createdAt) e.createdAt = Date.now(); return entryToRow(e); });
    if(!rows.length) throw new Error("esse arquivo não tem nenhuma compra parcelada nem assinatura");

    for(var i=0;i<rows.length;i+=200){
      var chunk = await sb.from("entries").upsert(rows.slice(i, i+200));
      if(chunk.error) throw chunk.error;
    }
    closeSheet("impScrim");
    await enterApp();
    toast(plural(rows.length, "item trazido", "itens trazidos") + " do arquivo.");
  }catch(err){
    $("impInfo").textContent = "Não deu certo: " + (err && err.message || err);
    $("impInfo").className = "hint warn";
  }finally{
    botao.disabled = false;
  }
});


/* ============================ carga ============================ */

/* Limpeza única de 29/12/2026: o app passou a ser só de parceladas e assinaturas,
   então compras à vista e estornos saíram do banco. Antes de apagar, guarda uma cópia
   de tudo no navegador e baixa o arquivo — o botão em Ajustes baixa de novo. */
async function cleanOneOff(){
  var fora = state.entries.filter(function(e){ return e.isCredit || (!e.recurring && e.installments <= 1); });
  if(!fora.length) return true;

  var copia = JSON.stringify({
    app:"fatura-em-ordem", version:1, exportedAt:new Date().toISOString(),
    motivo:"cópia feita antes de remover compras à vista e estornos",
    cfg:state.cfg, entries:state.entries
  }, null, 2);
  try{ localStorage.setItem(OLD_BACKUP_KEY, copia); }catch(e){}
  try{
    baixarJSON("fatura-em-ordem-antes-da-limpeza-" + todayISO() + ".json", JSON.parse(copia));
  }catch(e){}

  var ids = fora.map(function(e){ return e.id; });
  for(var i=0;i<ids.length;i+=200){
    var chunk = await sb.from("entries").delete().in("id", ids.slice(i, i+200));
    if(chunk.error){ saveFail(chunk.error, "a limpeza dos lançamentos antigos"); return false; }
  }
  state.entries = state.entries.filter(function(e){ return ids.indexOf(e.id) === -1; });
  toast(plural(fora.length, "lançamento antigo saiu", "lançamentos antigos saíram")
    + " do app. A cópia foi baixada e também fica em Ajustes.");
  return true;
}

async function enterApp(){
  var res = await Promise.all([
    sb.from("settings").select("*").maybeSingle(),
    sb.from("entries").select("*")
  ]);
  if(res[0].error) throw res[0].error;
  if(res[1].error) throw res[1].error;

  state.cfg = res[0].data ? cfgFromRow(res[0].data) : JSON.parse(JSON.stringify(DEFAULT_CFG));
  state.entries = (res[1].data || []).map(entryFromRow);
  state.view = null;

  var dirty = !res[0].data;
  if(state.cfg.catsVersion < CLEAN_VERSION){
    if(await cleanOneOff()){ state.cfg.catsVersion = CLEAN_VERSION; dirty = true; }
  }
  if(dirty){
    var w = await sb.from("settings").upsert(cfgToRow());
    if(w.error) saveFail(w.error, "os ajustes");
  }

  $("authScrim").hidden = true;
  $("app").hidden = false;
  render();
  setView("mes");
}


/* ============================ partida ============================ */

sb.auth.getSession().then(async function(r){
  if(r.data && r.data.session){
    session = r.data.session;
    try{ await enterApp(); }
    catch(e){ console.error(e); showAuth(); authError("Não deu para carregar seus dados. Entre de novo."); }
  }else{
    showAuth();
  }
});

})();
