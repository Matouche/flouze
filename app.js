'use strict';
/* Flouze — données 100 % locales (localStorage). Montants en centimes. */

const KEY = 'budget.v1';
const DEFAULT_CATS = ['Alimentation', 'Resto', 'Transport', 'Maison', 'Factures', 'Abonnements', 'Loisirs', 'Santé', 'Shopping', 'Autre'];
const $ = s => document.querySelector(s);
const eur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
const fmt = c => eur.format(c / 100 || 0);   // || 0 : évite « -0,00 € »

let state = load();
let entry = { cents: 0, kind: 'out', cat: null };

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && Array.isArray(s.tx)) return { cats: DEFAULT_CATS, budget: 0, rec: [], savings: null, savingsAsked: {}, ...s };
  } catch {}
  return { bank: null, bankDate: null, tx: [], cats: DEFAULT_CATS, budget: 0, rec: [], savings: null, savingsAsked: {} };
}
function save() { localStorage.setItem(KEY, JSON.stringify(state)); syncReminderMeta(); }

/* "12,50" / "1 250.3" / "-4" -> centimes, ou null */
function parseAmount(str) {
  if (str == null) return null;
  const s = String(str).replace(/[\s €]/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d{0,2})?$/.test(s)) return null;
  return Math.round(parseFloat(s) * 100);
}

const pendingSum = () => state.tx.filter(t => t.pending).reduce((a, t) => a + t.amount, 0);
const realBalance = () => (state.bank ?? 0) + pendingSum();

/* ---------- Charges fixes (par mois, sans jour précis) ----------
   Une opération récurrente {id, name, amount, cat, every (mois), start "AAAA-MM", created "AAAA-MM", paid {mois: txId}}
   est « due » certains mois. Tant qu'elle n'est pas marquée passée pour ce mois, elle est retirée
   de ce qu'il restera à la fin du mois, quel que soit le jour où la banque la prélève. */
const pad2 = n => String(n).padStart(2, '0');
const ym = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
const mIdx = s => { const [y, m] = s.split('-').map(Number); return y * 12 + m - 1; };
const fromIdx = i => `${Math.floor(i / 12)}-${pad2(i % 12 + 1)}`;
const isDue = (r, month) => { const d = mIdx(month) - mIdx(r.start); return d >= 0 && d % r.every === 0; };
const nextDue = (r, from = ym()) => { for (let i = mIdx(from); i < mIdx(from) + 13; i++) if (isDue(r, fromIdx(i))) return fromIdx(i); return r.start; };
/* Charges hebdomadaires {unit: 'week', wday (0 = dimanche), from "AAAA-MM-JJ"} : une échéance par passage,
   clé "AAAA-MM-JJ". Un mois en compte 4 ou 5 selon le calendrier. Les autres : une échéance par mois, clé "AAAA-MM". */
const isWeekly = r => r.unit === 'week';
const ymdKey = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const keyDate = k => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
function occ(r, month) {
  if (!isWeekly(r)) return isDue(r, month) ? [month] : [];
  const [y, m] = month.split('-').map(Number), out = [];
  const first = new Date(y, m - 1, 1), d = 1 + (r.wday - first.getDay() + 7) % 7;
  for (let day = d; day <= new Date(y, m, 0).getDate(); day += 7) {
    const k = `${month}-${pad2(day)}`;
    if (k >= r.from) out.push(k);
  }
  return out;
}
const WDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const dayShort = k => new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }).format(keyDate(k));
const monthName = (s, opts = { month: 'long' }) => { const [y, m] = s.split('-').map(Number); return new Intl.DateTimeFormat('fr-FR', opts).format(new Date(y, m - 1, 1)); };

/* Charges dues pas encore passées : ce mois-ci, et celles du mois dernier jamais pointées */
function dueUnpaid() {
  const cur = ym(), prev = fromIdx(mIdx(cur) - 1), out = [];
  for (const r of state.rec) {
    for (const month of [prev, cur]) {
      if (month === prev && !isWeekly(r) && mIdx(r.created) > mIdx(prev)) continue;
      for (const k of occ(r, month))
        if (!r.paid?.[k] && !r.skip?.[k]) out.push({ r, month: k, late: month !== cur, amount: amt(r, k), estimated: isEstimate(r, k) });
    }
  }
  return out;
}
const dueSum = filter => dueUnpaid().filter(o => !filter || filter(o.r)).reduce((a, o) => a + o.amount, 0);
/* Rentrée à montant variable (salaire) : montant saisi pour le mois, sinon le montant habituel en estimation */
const amt = (r, month) => (r.variable && r.amounts?.[month] != null ? r.amounts[month] : r.amount);
const isEstimate = (r, month) => !!r.variable && r.amounts?.[month] == null;
const variables = () => state.rec.filter(r => r.variable);

/* Fenêtre du rappel : à partir de 2 jours avant la fin du mois -> on demande le mois suivant ;
   les 5 premiers jours, si rien n'a été saisi -> on demande le mois en cours. Exporté pour les tests. */
function reminderTarget(d = new Date()) {
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  if (d.getDate() >= last - 2) return ym(new Date(d.getFullYear(), d.getMonth() + 1, 1));
  if (d.getDate() <= 5) return ym(d);
  return null;
}
const missingFor = month => variables().filter(r => isDue(r, month) && r.amounts?.[month] == null);

/* Le service worker n'a pas accès au localStorage : on lui laisse le strict nécessaire pour la notification */
function syncReminderMeta() {
  if (!('caches' in window)) return;
  const meta = { vars: variables().map(r => ({ name: r.name, start: r.start, every: r.every, months: Object.keys(r.amounts || {}) })) };
  caches.open('budget-meta').then(c => c.put('./__reminder.json', new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }))).catch(() => {});
}
/* Marque une charge comme passée : elle devient une opération réelle de l'historique.
   inBank=false : prélevée mais pas encore dans le solde saisi -> « en attente », à pointer au recalage. */
function markPaid(r, month, inBank) {
  const tx = { id: uid(), amount: amt(r, month), cat: r.cat, note: r.name, recId: r.id, recMonth: month,
    date: new Date().toISOString(), pending: !inBank };
  state.tx.push(tx); (r.paid ||= {})[month] = tx.id;
}
function unmarkPaid(r, month) {
  const id = r.paid?.[month]; if (!id) return;
  state.tx = state.tx.filter(t => t.id !== id); delete r.paid[month];
}
/* Ancien format (échéance à date fixe) -> format par mois */
function migrate() {
  for (const r of state.rec || []) {
    /* Charge enregistrée par l'ancien code avec « Toutes les semaines » (fréquence illisible) : on la passe en hebdo,
       le jour d'aujourd'hui, à vérifier par l'utilisateur */
    if (!isWeekly(r) && !Number.isFinite(r.every)) {
      Object.assign(r, { every: 1, unit: 'week', wday: new Date().getDay(), from: ymdKey(new Date()), start: r.start || ym(), created: r.created || ym() });
      r.paid ||= {};
    }
    if (r.start) continue;
    r.start = (r.next || new Date().toISOString()).slice(0, 7); r.created = ym(); r.paid = {};
    delete r.next; delete r.day;
  }
}
const uid = () => crypto.randomUUID?.() || String(Date.now() + Math.random());

/* ---------- Rendu ---------- */
const projected = () => realBalance() + dueSum();   // ce qu'il restera en fin de mois
function renderHero() {
  const now = realBalance();
  const due = dueSum();
  const end = now + due;
  $('#savingsChip').textContent = state.savings ? `Épargne · ${fmt(state.savings.balance)}` : 'Épargne';
  const el = $('#real');
  el.textContent = fmt(end);
  el.classList.toggle('negative', end < 0);
  const charges = dueSum(r => r.amount < 0), incomes = dueSum(r => r.amount > 0);
  $('#heroLabel').textContent = due ? 'Après les charges fixes, il te restera ce mois-ci' : 'Il te reste ce mois-ci';
  const parts = [];
  if (charges) parts.push(`Charges à passer ${fmt(charges)}`);
  if (incomes) parts.push(`Rentrées +${fmt(incomes)}${dueUnpaid().some(o => o.estimated) ? ' (estimé)' : ''}`);
  $('#upcoming').hidden = !due;
  $('#upcoming').innerHTML = `Disponible maintenant : <strong>${fmt(now)}</strong><br><small>${parts.join(' · ')}</small>`;
  const n = state.tx.filter(t => t.pending).length;
  $('#realSub').textContent = state.bank == null ? 'Solde banque non renseigné'
    : `Banque : ${fmt(state.bank)} · ${n ? `${n} en attente (${fmt(pendingSum())})` : 'à jour'}`;
}

function renderBanner() {
  const target = reminderTarget();
  const miss = target ? missingFor(target) : [];
  $('#salaryBanner').hidden = !miss.length;
  if (miss.length) $('#salaryBannerText').textContent = `Quel sera ton salaire en ${monthName(target)} ?`;
  const left = projected();
  const showSave = !miss.length && savingsWindow() && !state.savingsAsked?.[ym()] && left > 0 && state.bank != null;
  $('#savingsBanner').hidden = !showSave;
  $('#backupBanner').hidden = !!miss.length || showSave || !backupDue();
  if (!$('#backupBanner').hidden) $('#backupBannerText').textContent = state.lastBackup
    ? `Dernière sauvegarde il y a ${Math.floor((Date.now() - Date.parse(state.lastBackup)) / 864e5)} jours` : 'Tes données ne sont pas encore sauvegardées';
  if (showSave) $('#savingsBannerText').textContent = `Fin du mois : il te reste ${fmt(left)}`;
}
/* Proposition d'épargne : les 3 derniers jours du mois */
function savingsWindow(d = new Date()) {
  return d.getDate() >= new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() - 2;
}

/* ---------- Épargne ----------
   state.savings = { balance, moves: [{ id, date, amount, kind: 'in'|'out'|'set', txId }] }
   Un virement crée aussi une opération « en attente » sur le compte courant (pointée au recalage),
   marquée transfer:true pour ne pas compter comme une dépense. */
let savingsMode = null;
function openSavings() {
  if (!state.savings) return openSavingsForm('set');
  $('#savingsBalance').textContent = fmt(state.savings.balance);
  const dFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
  const label = { in: 'Mis de côté', out: 'Retiré', set: 'Solde corrigé' };
  const moves = [...state.savings.moves].reverse().slice(0, 8);
  $('#savingsMoves').innerHTML = moves.length ? moves.map(m => `
    <li><span class="p-txt">${dFmt.format(new Date(m.date))} · ${m === state.savings.moves[0] && m.kind === 'set' ? 'Solde de départ' : label[m.kind]}</span>
      <span class="p-amt ${m.kind === 'in' ? 'in' : ''}">${m.kind === 'set' ? fmt(m.amount) : (m.kind === 'in' ? '+' : '−') + fmt(Math.abs(m.amount))}</span></li>`).join('')
    : '<li class="muted small">Aucun mouvement pour l\'instant.</li>';
  const goals = state.savings.goals || [];
  const allotted = goals.reduce((a, g) => a + g.saved, 0);
  $('#goalFree').textContent = goals.length ? `Non affecté à un objectif : ${fmt(state.savings.balance - allotted)}` : '';
  $('#goals').innerHTML = goals.map(g => {
    const p = g.target ? Math.min(100, g.saved / g.target * 100) : 0;
    return `<li><button type="button" class="goal" data-id="${g.id}">
      <span class="goal-top"><span class="name">${esc(g.name)}</span><span class="amt">${eur0(g.saved)} <span class="muted">/ ${eur0(g.target)}</span></span></span>
      <span class="track"><span class="fill" style="width:${p.toFixed(1)}%"></span></span>
      <span class="meta">${g.saved >= g.target ? '🎉 Objectif atteint' : `${Math.round(p)} % · encore ${fmt(g.target - g.saved)}`}</span></button></li>`;
  }).join('');
  $('#goals').querySelectorAll('button').forEach(b => b.onclick = () => openGoal(goals.find(g => g.id === b.dataset.id)));
  $('#savingsView').hidden = false; $('#savingsForm').hidden = true; $('#goalForm').hidden = true;
  if (!$('#savingsDialog').open) $('#savingsDialog').showModal();
}
function openSavingsForm(mode) {
  savingsMode = mode;
  const first = !state.savings;
  $('#savingsFormTitle').textContent = { in: 'Mettre de côté', out: 'Retirer de l\'épargne', set: first ? 'Ton compte épargne' : 'Corriger le solde épargne' }[mode];
  $('#savingsFormHelp').textContent = {
    in: `Il te restera ${fmt(projected())} en fin de mois sur ton compte courant. Combien veux-tu virer sur ton épargne ?`,
    out: 'Combien veux-tu reverser de ton épargne vers ton compte courant ?',
    set: first ? 'Combien y a-t-il actuellement sur ton compte épargne (regarde ton appli bancaire) ?' : 'Indique le solde exact affiché par ta banque (intérêts, virements faits ailleurs…).',
  }[mode];
  $('#savingsAmount').value = '';
  $('#savingsAmount').placeholder = mode === 'set' && state.savings ? (state.savings.balance / 100).toFixed(2).replace('.', ',') : 'ex. 300';
  $('#savingsQuick').hidden = mode !== 'in';
  const left = projected();
  $('#savingsQuick').innerHTML = mode === 'in' ? [0.25, 0.5, 0.75, 1].map(f => {
    const v = f === 1 ? Math.max(left, 0) : Math.floor(left * f / 1000) * 1000;      // arrondi à 10 €
    return v > 0 ? `<button type="button" class="cat" data-v="${v}">${f === 1 ? 'Tout' : Math.round(f * 100) + ' %'} · ${fmt(v).replace(/,00\s/, ' ')}</button>` : '';
  }).join('') : '';
  $('#savingsQuick').querySelectorAll('button').forEach(b => b.onclick = () => { $('#savingsAmount').value = (b.dataset.v / 100).toFixed(2).replace('.', ','); updateSavingsPreview(); });
  updateSavingsPreview();
  const goals = state.savings?.goals || [];
  $('#savingsGoalField').hidden = mode === 'set' || !goals.length;
  $('#savingsGoal').innerHTML = '<option value="">Aucun objectif en particulier</option>' + goals.map(g => `<option value="${g.id}">${esc(g.name)} (${eur0(g.saved)} / ${eur0(g.target)})</option>`).join('');
  $('#savingsView').hidden = true; $('#savingsForm').hidden = false; $('#goalForm').hidden = true;
  if (!$('#savingsDialog').open) $('#savingsDialog').showModal();
  $('#savingsAmount').focus();
}
function updateSavingsPreview() {
  const v = parseAmount($('#savingsAmount').value), p = $('#savingsPreview');
  if (v == null || v <= 0 || savingsMode === 'set') { p.textContent = ''; return; }
  const sign = savingsMode === 'in' ? -1 : 1, bal = state.savings?.balance || 0;
  p.textContent = `Après : fin de mois ${fmt(projected() + sign * v)} · épargne ${fmt(bal - sign * v)}`;
}
function submitSavings() {
  const v = parseAmount($('#savingsAmount').value);
  if (v == null || v < 0 || (v === 0 && savingsMode !== 'set')) return toast('Montant invalide');
  const s = state.savings ||= { balance: 0, moves: [] };
  const move = { id: uid(), date: new Date().toISOString(), kind: savingsMode };
  if (savingsMode === 'set') { move.amount = v; s.balance = v; }
  else {
    if (savingsMode === 'out' && v > s.balance) return toast(`Ton épargne n'a que ${fmt(s.balance)}`);
    const amount = savingsMode === 'in' ? -v : v;
    const tx = { id: uid(), amount, cat: 'Épargne', note: savingsMode === 'in' ? 'Virement vers l\'épargne' : 'Virement depuis l\'épargne',
      date: move.date, pending: true, transfer: true };
    state.tx.push(tx);
    move.amount = -amount; move.txId = tx.id; s.balance -= amount;
    const g = (s.goals || []).find(g => g.id === $('#savingsGoal').value);
    if (g) {
      g.saved = Math.max(0, g.saved - amount); move.goalId = g.id;
      if (savingsMode === 'in' && g.saved >= g.target && g.saved + amount < g.target) setTimeout(() => toast(`🎉 Objectif « ${g.name} » atteint !`), 50);
    }
    if (savingsMode === 'in') (state.savingsAsked ||= {})[ym()] = true;
  }
  s.moves.push(move);
  save(); render();
  toast(savingsMode === 'in' ? `${fmt(v)} mis de côté ✓` : savingsMode === 'out' ? `${fmt(v)} reversé sur le compte courant ✓` : 'Solde épargne enregistré ✓');
  openSavings();
}
let goalEditing = null;
function openGoal(g) {
  goalEditing = g || null;
  $('#goalTitle').textContent = g ? 'Modifier l\'objectif' : 'Nouvel objectif';
  $('#goalName').value = g?.name || '';
  $('#goalTarget').value = g ? (g.target / 100).toString().replace('.', ',') : '';
  $('#goalSaved').value = g ? (g.saved / 100).toString().replace('.', ',') : '';
  $('#goalDelete').hidden = !g;
  $('#savingsView').hidden = true; $('#savingsForm').hidden = true; $('#goalForm').hidden = false;
  $('#goalName').focus();
}
function saveGoal() {
  const name = $('#goalName').value.trim(), target = parseAmount($('#goalTarget').value);
  const saved = $('#goalSaved').value.trim() ? parseAmount($('#goalSaved').value) : 0;
  if (!name || !target || target <= 0 || saved == null || saved < 0) return toast('Vérifie le nom et les montants');
  const s = state.savings, goals = (s.goals ||= []);
  const others = goals.filter(g => g !== goalEditing).reduce((a, g) => a + g.saved, 0);
  if (others + saved > s.balance) return toast(`Ton épargne (${fmt(s.balance)}) ne couvre pas tous les objectifs : baisse « déjà de côté »`);
  if (goalEditing) Object.assign(goalEditing, { name, target, saved });
  else goals.push({ id: uid(), name, target, saved });
  save(); render(); openSavings();
}
function deleteGoal() {
  const g = goalEditing; if (!g || !confirm(`Supprimer l'objectif « ${g.name} » ? L'argent reste sur ton épargne.`)) return;
  state.savings.goals = state.savings.goals.filter(x => x !== g); save(); render(); openSavings();
}

/* Supprimer le virement dans l'historique annule aussi le mouvement d'épargne */
function undoTransfer(t) {
  const s = state.savings; if (!s || !t.transfer) return;
  const i = s.moves.findIndex(m => m.txId === t.id); if (i < 0) return;
  s.balance += t.amount;
  const g = (s.goals || []).find(g => g.id === s.moves[i].goalId); if (g) g.saved = Math.max(0, g.saved + t.amount);
  return s.moves.splice(i, 1)[0];
}

function renderEntry() {
  const d = $('#display');
  d.textContent = (entry.kind === 'in' ? '+ ' : '') + fmt(entry.cents);
  d.classList.toggle('in', entry.kind === 'in');
  $('#save').disabled = entry.cents === 0;
  document.querySelectorAll('.kind-btn').forEach(b => {
    const on = b.dataset.kind === entry.kind;
    b.classList.toggle('active', on); b.setAttribute('aria-checked', on);
  });
  $('#cats').hidden = entry.kind === 'in';
}

/* Catégories les plus utilisées en premier (90 derniers jours) : la bonne est presque toujours sous le pouce */
function catsByUse() {
  const since = Date.now() - 90 * 864e5, n = {};
  for (const t of state.tx) if (t.amount < 0 && !t.recId && !t.transfer && Date.parse(t.date) >= since) n[t.cat] = (n[t.cat] || 0) + 1;
  return state.cats.map((c, i) => [c, n[c] || 0, i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(x => x[0]);
}
let catOrder = null;
function renderCats() {
  catOrder ||= catsByUse();                       // ordre figé pendant la saisie pour ne pas faire sauter les boutons
  if (!state.cats.includes(entry.cat)) entry.cat = catOrder[0];
  $('#cats').innerHTML = '';
  for (const c of catOrder.filter(c => state.cats.includes(c))) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cat' + (c === entry.cat ? ' active' : '');
    b.textContent = c; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', c === entry.cat);
    b.onclick = () => { entry.cat = c; renderCats(); };
    $('#cats').append(b);
  }
}

function monthKey(d) { return d.slice(0, 7); }

/* Recherche : texte (note, catégorie, sans tenir compte des accents) ou montant ("12,50", "12") */
const norm = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function matches(t, q) {
  const n = norm(q);
  if (norm(`${t.note} ${t.cat}`).includes(n)) return true;
  const c = parseAmount(q);
  if (c == null) return false;
  const a = Math.abs(t.amount);
  return /[.,]/.test(q) ? a === Math.abs(c) : Math.floor(a / 100) === Math.abs(c) / 100;
}

/* ---------- Modifier une opération ---------- */
let txEditing = null, txKind = 'out';
function setTxKind(k) {
  txKind = k;
  document.querySelectorAll('[data-tkind]').forEach(b => { const on = b.dataset.tkind === k; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
  $('#txCatField').hidden = k === 'in';
}
function openTx(t) {
  txEditing = t;
  const locked = !!t.transfer;           // un virement épargne se supprime et se refait, pour garder l'épargne juste
  const cats = t.amount < 0 && !state.cats.includes(t.cat) ? [...state.cats, t.cat] : state.cats;
  $('#txCat').innerHTML = cats.map(c => `<option>${esc(c)}</option>`).join('');
  $('#txAmount').value = (Math.abs(t.amount) / 100).toFixed(2).replace('.', ',');
  $('#txCat').value = t.amount < 0 ? t.cat : cats[0];
  $('#txNote').value = t.note || '';
  $('#txDate').value = ymd(new Date(t.date));
  $('#txDate').max = ymd(new Date());
  $('#txAmount').disabled = locked;
  $('#txKindRow').hidden = locked;
  $('#txLockedHint').hidden = !locked;
  setTxKind(t.amount > 0 ? 'in' : 'out');
  if (locked) $('#txCatField').hidden = true;
  $('#txStatus').textContent = t.pending ? 'En attente : pas encore vue sur ton compte (se pointe au recalage).' : 'Déjà comptée dans le solde de ta banque.';
  $('#txDialog').returnValue = '';
  $('#txDialog').showModal();
}
function saveTx() {
  const t = txEditing; if (!t) return;
  const before = { ...t };
  if (!t.transfer) {
    const c = parseAmount($('#txAmount').value);
    if (!c || c < 0) return toast('Montant invalide');
    t.amount = txKind === 'out' ? -c : c;
    t.cat = txKind === 'out' ? $('#txCat').value : 'Rentrée';
  }
  t.note = $('#txNote').value.trim();
  const d = $('#txDate').value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d !== ymd(new Date(t.date))) {
    const old = new Date(t.date), [y, m, dd] = d.split('-').map(Number);
    t.date = new Date(y, m - 1, dd, old.getHours(), old.getMinutes()).toISOString();
  }
  /* le solde banque saisi reste la référence : corriger une opération déjà débitée ne change que l'historique */
  save(); render();
  toast('Opération modifiée ✓', () => { Object.assign(t, before); save(); render(); });
}
const ymd = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function renderList() {
  const now = new Date().toISOString();
  const month = state.tx.filter(t => monthKey(t.date) === monthKey(now) && t.amount < 0 && !t.transfer);
  const out = -month.reduce((a, t) => a + t.amount, 0);
  $('#monthOut').textContent = fmt(out);
  const left = $('#monthLeft');
  if (state.budget > 0) { left.textContent = fmt(state.budget - out); left.classList.toggle('over', out > state.budget); }
  else { left.textContent = '—'; left.classList.remove('over'); }



  const list = $('#txList');
  list.innerHTML = '';
  const q = $('#search').value.trim();
  const shown = q ? state.tx.filter(t => matches(t, q)) : state.tx;
  $('#empty').hidden = state.tx.length > 0;
  $('#searchResult').hidden = !q;
  if (q) {
    const out = shown.filter(t => t.amount < 0 && !t.transfer).reduce((a, t) => a - t.amount, 0);
    $('#searchResult').textContent = shown.length
      ? `${shown.length} opération${shown.length > 1 ? 's' : ''}${out ? ` · ${fmt(out)} dépensés` : ''}`
      : 'Aucun résultat';
  }
  const sorted = [...shown].sort((a, b) => b.date.localeCompare(a.date));
  let day = '';
  const dayFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const timeFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' });
  for (const t of sorted) {
    const d = new Date(t.date);
    const dk = d.toDateString();
    if (dk !== day) {
      day = dk;
      const h = document.createElement('li'); h.className = 'tx-day'; h.textContent = dayFmt.format(d); list.append(h);
    }
    const li = document.createElement('li'); li.className = 'tx';
    li.innerHTML = `
      <div class="tx-main" role="button" tabindex="0" aria-label="Modifier">
        <div class="tx-title">${esc(t.note || (t.amount > 0 ? 'Rentrée' : t.cat))}</div>
        <div class="tx-meta">${t.note && t.amount < 0 ? esc(t.cat) + ' · ' : ''}${timeFmt.format(d)} ·
          ${t.pending ? '<span class="pending">en attente</span>' : 'débitée'}</div>
      </div>
      <span class="tx-amt ${t.amount > 0 ? 'in' : ''}">${t.amount > 0 ? '+' : ''}${fmt(t.amount)}</span>
      <button type="button" class="tx-del" aria-label="Supprimer">✕</button>`;
    li.querySelector('.tx-del').onclick = () => removeTx(t.id);
    li.querySelector('.tx-main').onclick = () => openTx(t);
    onLongPress(li, () => ({ title: `${t.note || (t.amount > 0 ? 'Rentrée' : t.cat)} · ${fmt(t.amount)}`, items: [
      { label: 'Modifier', run: () => openTx(t) },
      { label: 'Supprimer', danger: true, run: () => removeTx(t.id) },
    ] }));
    li.querySelector('.tx-main').onkeydown = e => { if (e.key === 'Enter') openTx(t); };
    list.append(li);
  }
}

/* Nombre de passages d'une charge hebdo dans le mois, sans tenir compte de sa date de création */
const weeksIn = (r, month) => occ({ ...r, from: '' }, month).length;
const EVERY = { 1: 'Tous les mois', 2: 'Tous les 2 mois', 3: 'Tous les trimestres', 6: 'Tous les 6 mois', 12: 'Tous les ans' };
function renderRec() {
  const monthly = state.rec.filter(r => r.amount < 0)
    .reduce((a, r) => a + (isWeekly(r) ? r.amount * weeksIn(r, ym()) : r.amount / r.every), 0);
  $('#recMonthly').textContent = fmt(-Math.round(monthly));
  $('#recLeft').textContent = fmt(-dueSum(r => r.amount < 0));
  $('#recEmpty').hidden = state.rec.length > 0;
  $('#recMonthTitle').textContent = `En ${monthName(ym())}`;

  /* Ce mois-ci : à passer / passées */
  const cur = ym(), rows = dueUnpaid();
  for (const r of state.rec) for (const k of occ(r, cur)) {
    if (r.paid?.[k]) rows.push({ r, month: k, done: true, amount: amt(r, k) });
    else if (r.skip?.[k]) rows.push({ r, month: k, done: true, skipped: true, amount: amt(r, k) });
  }
  rows.sort((a, b) => !!a.done - !!b.done || (a.month.length > 7) - (b.month.length > 7) || a.month.localeCompare(b.month));
  const mu = $('#recMonth'); mu.innerHTML = '';
  $('#recMonthBlock').hidden = !rows.length;
  for (const o of rows) {
    const li = document.createElement('li'); li.className = 'tx' + (o.done ? ' done' : '');
    const when = isWeekly(o.r) ? `le ${dayShort(o.month)}` : o.late ? `en ${monthName(o.month)}` : 'ce mois-ci';
    li.innerHTML = `
      <div class="tx-main">
        <div class="tx-title">${esc(o.r.name)}</div>
        <div class="tx-meta">${isWeekly(o.r) ? dayShort(o.month) + ' · ' : ''}${o.skipped ? 'pas comptée cette fois' : o.done ? 'passée ✓' : o.late ? `<span class="pending">${isWeekly(o.r) ? 'pas encore passée' : `de ${monthName(o.month)}, pas encore passée`}</span>` : '<span class="pending">à passer</span>'}${o.r.variable && !o.done ? ` · <button type="button" class="link inline-link">${o.estimated ? 'estimé, saisir le montant' : 'modifier le montant'}</button>` : ''}</div>
      </div>
      <span class="tx-amt ${o.r.amount > 0 ? 'in' : ''}">${o.r.amount > 0 ? '+' : ''}${fmt(o.done ? amt(o.r, o.month) : o.amount)}</span>
      <button type="button" class="chip ${o.done ? 'on' : ''}" aria-pressed="${!!o.done}">${o.skipped ? 'Rétablir' : o.done ? 'Annuler' : 'Passée'}</button>`;
    li.querySelector('.inline-link')?.addEventListener('click', () => openSalary(o.month));
    li.querySelector('.chip').onclick = () => {
      if (o.skipped) { delete o.r.skip[o.month]; save(); render(); return; }
      if (o.done) { unmarkPaid(o.r, o.month); save(); render(); return; }
      markPaid(o.r, o.month, false); save(); render();
      toast(`${o.r.name} : passée ✓`, () => { unmarkPaid(o.r, o.month); save(); render(); });
    };
    onLongPress(li, () => ({ title: o.r.name, items: [
      o.skipped ? { label: 'Compter à nouveau', run: () => { delete o.r.skip[o.month]; save(); render(); } }
        : o.done ? { label: 'Annuler « passée »', run: () => { unmarkPaid(o.r, o.month); save(); render(); } }
        : { label: 'Marquer passée', run: () => { markPaid(o.r, o.month, false); save(); render(); } },
      !o.done && { label: `Ne pas compter cette fois`, hint: `Seulement ${when} : les autres restent prévues`, run: () => skipOcc(o.r, o.month) },
      { label: 'Modifier la charge fixe', run: () => openRec(o.r) },
      { label: 'Supprimer la charge fixe', hint: 'Plus jamais comptée', danger: true, run: () => removeRec(o.r) },
    ] }));
    mu.append(li);
  }

  /* Toutes les opérations récurrentes */
  const ul = $('#recList'); ul.innerHTML = '';
  for (const r of [...state.rec].sort((a, b) => a.amount - b.amount)) {
    const nd = nextDue(r);
    let when = r.every === 1 ? 'Tous les mois'
      : `${EVERY[r.every]} · ${nd === cur ? 'ce mois-ci' : 'prochaine : ' + monthName(nd, { month: 'long', year: 'numeric' })}`;
    if (isWeekly(r)) {
      const nm = fromIdx(mIdx(cur) + 1), n = weeksIn(r, cur), n2 = weeksIn(r, nm);
      when = `Chaque ${WDAYS[r.wday]} · ${n} fois en ${monthName(cur)} (${fmt(r.amount * n)})${n2 !== n ? `, ${n2} en ${monthName(nm)}` : ''}`;
    }
    if (r.variable) {
      const nm = fromIdx(mIdx(cur) + 1);
      when = `Montant variable · ${monthName(nm)} : ${r.amounts?.[nm] != null ? fmt(r.amounts[nm]) : 'à saisir'}`;
    }
    const li = document.createElement('li');
    li.innerHTML = `<button type="button" class="tx rec">
      <div class="tx-main">
        <div class="tx-title">${esc(r.name)}</div>
        <div class="tx-meta">${when}</div>
      </div>
      <span class="tx-amt ${r.amount > 0 ? 'in' : ''}">${r.amount > 0 ? '+' : ''}${fmt(amt(r, cur))}${isWeekly(r) ? '<small class="muted"> /sem.</small>' : ''}</span>
      <span class="tx-icon" aria-hidden="true">›</span></button>`;
    li.firstElementChild.onclick = () => openRec(r);
    onLongPress(li.firstElementChild, () => ({ title: r.name, items: [
      { label: 'Modifier', run: () => openRec(r) },
      { label: 'Supprimer la charge fixe', hint: 'Plus jamais comptée', danger: true, run: () => removeRec(r) },
    ] }));
    ul.append(li);
  }
}

let recEditing = null, recKind = 'out';
function setRecKind(k) {
  recKind = k;
  document.querySelectorAll('[data-rkind]').forEach(b => { const on = b.dataset.rkind === k; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
  $('#recCatField').hidden = k === 'in';
  $('#recVariableField').hidden = k !== 'in' || $('#recEvery').value === 'w';
  $('#recAmountLabel').textContent = k === 'in' && $('#recVariable').checked ? 'Montant habituel (sert d\'estimation)' : 'Montant';
}
function updateRecForm() {
  const weekly = $('#recEvery').value === 'w', every = Number($('#recEvery').value);
  $('#recStartField').hidden = weekly || every === 1;
  $('#recWdayField').hidden = !weekly;
  $('#recVariableField').hidden = recKind !== 'in' || weekly;
  const month = weekly || every === 1 ? ym() : $('#recStart').value;
  /* « déjà passée » n'a de sens qu'à la création, si elle est due ce mois-ci (aujourd'hui pour l'hebdo) */
  $('#recPaidText').textContent = weekly ? 'Déjà passée aujourd\'hui sur mon compte' : 'Déjà passée ce mois-ci sur mon compte';
  $('#recPaidField').hidden = !!recEditing || month !== ym() || (weekly && Number($('#recWday').value) !== new Date().getDay());
}
function openRec(r) {
  recEditing = r || null;
  $('#recTitle').textContent = r ? 'Modifier' : 'Nouvelle charge fixe';
  const cats = r && r.amount < 0 && !state.cats.includes(r.cat) ? [...state.cats, r.cat] : state.cats;
  $('#recCat').innerHTML = cats.map(c => `<option>${esc(c)}</option>`).join('');
  $('#recName').value = r?.name || '';
  $('#recAmount').value = r ? (Math.abs(r.amount) / 100).toFixed(2).replace('.', ',') : '';
  $('#recCat').value = r && r.amount < 0 ? r.cat : (state.cats.includes('Factures') ? 'Factures' : state.cats[0]);
  $('#recEvery').value = r && isWeekly(r) ? 'w' : String(r?.every || 1);
  $('#recWday').value = String(r && isWeekly(r) ? r.wday : new Date().getDay());
  $('#recStart').value = r && !isWeekly(r) ? nextDue(r) : ym();
  $('#recStart').min = ym();
  $('#recPaid').checked = false;
  $('#recVariable').checked = !!r?.variable;
  $('#recDelete').hidden = !r;
  setRecKind(r && r.amount > 0 ? 'in' : 'out');
  updateRecForm();
  $('#recDialog').returnValue = '';
  $('#recDialog').showModal();
}
function saveRec() {
  const cents = parseAmount($('#recAmount').value);
  const name = $('#recName').value.trim();
  const weekly = $('#recEvery').value === 'w', every = weekly ? 1 : Number($('#recEvery').value);
  const start = weekly || every === 1 ? (recEditing?.start || ym()) : $('#recStart').value;
  if (!cents || cents < 0 || !name || !/^\d{4}-\d{2}$/.test(start)) return toast('Vérifie le nom, le montant et le mois');
  const data = { name, amount: recKind === 'out' ? -cents : cents, cat: recKind === 'out' ? $('#recCat').value : 'Rentrée', every, start,
    variable: !weekly && recKind === 'in' && $('#recVariable').checked };
  if (weekly) {
    data.unit = 'week'; data.wday = Number($('#recWday').value);
    /* comptée à partir d'aujourd'hui ; garde la date de départ si on ne change pas le jour */
    data.from = recEditing && isWeekly(recEditing) && recEditing.wday === data.wday ? recEditing.from : ymdKey(new Date());
  } else data.unit = 'month';
  if (recEditing) Object.assign(recEditing, data);
  else {
    const r = { id: uid(), created: ym(), paid: {}, amounts: {}, ...data };
    state.rec.push(r);
    /* déjà prélevée et déjà comprise dans le solde banque saisi */
    if (!$('#recPaidField').hidden && $('#recPaid').checked) markPaid(r, weekly ? ymdKey(new Date()) : ym(), true);
  }
  save(); render();
  toast(recEditing ? 'Modifié ✓' : 'Charge fixe ajoutée ✓');
}
/* ---------- Saisie du salaire variable ---------- */
let salaryMonth = null;
function openSalary(month) {
  const list = variables().filter(r => isDue(r, month));
  if (!list.length) return toast('Ajoute d\'abord ton salaire dans Récurrent, en cochant « montant variable »');
  salaryMonth = month;
  $('#salaryTitle').textContent = `Quel sera ton salaire en ${monthName(month)} ?`;
  $('#salaryFields').innerHTML = list.map(r => `
    <label class="field">${esc(r.name)}
      <input type="text" inputmode="decimal" data-id="${r.id}" placeholder="habituellement ${fmt(r.amount)}"
        value="${r.amounts?.[month] != null ? (r.amounts[month] / 100).toFixed(2).replace('.', ',') : ''}">
    </label>`).join('');
  $('#salaryDialog').returnValue = '';
  $('#salaryDialog').showModal();
  $('#salaryFields input')?.focus();
}
function saveSalary() {
  for (const i of document.querySelectorAll('#salaryFields input')) {
    const r = state.rec.find(x => x.id === i.dataset.id); if (!r) continue;
    const v = i.value.trim();
    if (!v) { if (r.amounts) delete r.amounts[salaryMonth]; continue; }
    const c = parseAmount(v);
    if (c == null || c < 0) return toast('Montant invalide');
    (r.amounts ||= {})[salaryMonth] = c;
    /* déjà marqué « passé » ce mois-là : on corrige aussi l'opération de l'historique */
    const t = state.tx.find(t => t.id === r.paid?.[salaryMonth]); if (t) t.amount = c;
  }
  save(); render(); toast(`Salaire de ${monthName(salaryMonth)} enregistré ✓`);
}

/* ---------- Rappels ---------- */
async function enableNotifications() {
  const st = $('#notifStatus');
  if (!('Notification' in window) || !('serviceWorker' in navigator)) { st.textContent = 'Ce navigateur ne gère pas les notifications.'; return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { st.textContent = 'Notifications refusées. Tu peux les autoriser dans les réglages du téléphone.'; return; }
  const reg = await navigator.serviceWorker.ready;
  try {
    if (!('periodicSync' in reg)) throw new Error('unsupported');
    await reg.periodicSync.register('rappel-salaire', { minInterval: 12 * 3600 * 1000 });
    st.textContent = 'Notifications activées ✓ Android choisit l\'heure exacte (une fois par jour environ). Pour un rappel à coup sûr, ajoute aussi le rappel à ton agenda.';
  } catch {
    st.textContent = 'Notifications autorisées, mais le rappel automatique ne marche que si l\'appli est installée (Chrome Android). En attendant, ajoute le rappel à ton agenda.';
  }
}
/* Événement Google Agenda récurrent : l'antépénultième jour de chaque mois (2 jours avant la fin), 19 h */
function calendarLink() {
  const d = new Date();
  let first = new Date(d.getFullYear(), d.getMonth() + 1, 0); first.setDate(first.getDate() - 2);
  if (first < new Date(d.getFullYear(), d.getMonth(), d.getDate())) { first = new Date(d.getFullYear(), d.getMonth() + 2, 0); first.setDate(first.getDate() - 2); }
  const day = ymd8(first);
  const p = new URLSearchParams({
    action: 'TEMPLATE',
    text: 'Flouze : saisir mon salaire du mois prochain',
    details: `Ouvre Flouze et indique ton salaire du mois prochain.\n${location.href.split('?')[0]}?salaire=1`,
    dates: `${day}T190000/${day}T191000`,
    recur: 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-3',
  });
  return 'https://calendar.google.com/calendar/render?' + p.toString();
}
const ymd8 = d => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

function skipOcc(r, k) {
  (r.skip ||= {})[k] = true; save(); render();
  toast(`${r.name} : pas comptée ${isWeekly(r) ? 'le ' + dayShort(k) : 'cette fois'}`, () => { delete r.skip[k]; save(); render(); });
}
function removeRec(r) {
  const i = state.rec.indexOf(r); if (i < 0) return;
  state.rec.splice(i, 1); save(); render();
  toast(`« ${r.name} » supprimée`, () => { state.rec.splice(i, 0, r); save(); render(); });
}
function deleteRec() {
  const r = recEditing; if (!r) return;
  if (!confirm(`Supprimer « ${r.name} » ? Les prélèvements déjà passés restent dans l'historique.`)) return;
  state.rec = state.rec.filter(x => x !== r); save(); $('#recDialog').close(); render();
  toast('Supprimé', () => { state.rec.push(r); save(); render(); });
}

/* ---------- Budgets par catégorie : un montant par semaine (le mois en déduit sa part) ---------- */
const eur0 = c => fmt(Math.round(c / 100) * 100).replace(/,00(?=\s)/, '');
const budgetFor = (cat, kind, start) => {
  const w = state.catBudgets?.[cat]; if (!w) return 0;
  if (kind === 'week') return w;
  const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  return Math.round(w * days / 7);
};
function budgetNote(tx) {
  if (tx.amount >= 0 || !state.catBudgets?.[tx.cat]) return '';
  const s = periodStart('week', 0), spent = spentIn(state.tx.filter(t => t.amount < 0 && !t.transfer && !t.recId), s, periodEnd('week', s), tx.cat).sum;
  const b = state.catBudgets[tx.cat];
  return ` · ${tx.cat} : ${eur0(spent)} / ${eur0(b)} cette semaine${spent > b ? ' ⚠️' : ''}`;
}
function renderBudgets(kind, start, end, list) {
  const cats = Object.keys(state.catBudgets || {}).filter(c => state.catBudgets[c] > 0);
  $('#budgetsBlock').hidden = !cats.length;
  $('#budgetsTitle').textContent = kind === 'week' ? 'Budgets de la semaine' : 'Budgets du mois';
  $('#budgets').innerHTML = cats.map(c => {
    const b = budgetFor(c, kind, start), spent = spentIn(list, start, end, c).sum, over = spent > b;
    return `<li class="budget ${over ? 'over' : ''}">
      <div class="budget-top"><span class="name">${esc(c)}</span><span class="amt">${eur0(spent)} <span class="muted">/ ${eur0(b)}</span></span></div>
      <div class="track"><span class="fill" style="width:${Math.min(100, spent / b * 100).toFixed(1)}%"></span></div>
      <div class="meta">${over ? `⚠️ Dépassé de ${fmt(spent - b)}` : `Reste ${fmt(b - spent)}`}</div></li>`;
  }).join('');
}
function fillBudgets() {
  $('#budgetList').innerHTML = state.cats.map(c => `
    <label class="budget-row"><span>${esc(c)}</span>
      <input type="text" inputmode="decimal" data-cat="${esc(c)}" placeholder="—" value="${state.catBudgets?.[c] ? (state.catBudgets[c] / 100).toString().replace('.', ',') : ''}">
      <span class="muted small">€ / sem.</span></label>`).join('');
}
function saveBudgets() {
  const out = {};
  for (const i of document.querySelectorAll('#budgetList input')) {
    if (!i.value.trim()) continue;
    const c = parseAmount(i.value);
    if (c == null || c < 0) return toast(`Budget invalide pour ${i.dataset.cat}`);
    if (c > 0) out[i.dataset.cat] = c;
  }
  state.catBudgets = out; save(); render(); toast('Budgets enregistrés ✓');
}

/* ---------- Stats : par semaine / par mois, par catégorie ---------- */
const stats = { period: 'week', offset: 0, cat: null };
const PERIODS = { week: 8, month: 6 };
function periodStart(kind, offset) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  if (kind === 'week') { d.setDate(d.getDate() - (d.getDay() + 6) % 7 + 7 * offset); return d; }   // lundi
  return new Date(d.getFullYear(), d.getMonth() + offset, 1);
}
function periodEnd(kind, start) {
  return kind === 'week' ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7) : new Date(start.getFullYear(), start.getMonth() + 1, 1);
}
function periodLabel(kind, start, short) {
  if (kind === 'month') return monthName(ym(start), short ? { month: 'short' } : { month: 'long', year: 'numeric' });
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  if (short) return `${start.getDate()}/${start.getMonth() + 1}`;
  const f = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
  return `Du ${start.getMonth() === end.getMonth() ? start.getDate() : f.format(start)} au ${f.format(end)}`;
}
const statTx = () => state.tx.filter(t => t.amount < 0 && !t.transfer && ($('#statsFixed').checked || !t.recId));
function spentIn(list, start, end, cat) {
  let sum = 0, n = 0;
  for (const t of list) {
    const d = new Date(t.date);
    if (d >= start && d < end && (!cat || t.cat === cat)) { sum -= t.amount; n++; }
  }
  return { sum, n };
}
function renderStats() {
  const kind = stats.period, list = statTx(), count = PERIODS[kind];
  document.querySelectorAll('[data-period]').forEach(b => { const on = b.dataset.period === kind; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
  /* fenêtre de colonnes : les dernières périodes jusqu'à aujourd'hui ; si on remonte plus loin, elle glisse */
  const from = stats.offset >= -(count - 1) ? -(count - 1) : stats.offset;
  const cols = [];
  for (let o = from; o < from + count; o++) {
    const s = periodStart(kind, o), e = periodEnd(kind, s);
    cols.push({ o, s, e, ...spentIn(list, s, e, stats.cat) });
  }
  const max = Math.max(...cols.map(c => c.sum), 1);
  $('#trend').innerHTML = cols.map(c => `
    <button type="button" data-o="${c.o}" class="${c.o === stats.offset ? 'sel' : ''}" aria-label="${periodLabel(kind, c.s)} : ${fmt(c.sum)}" aria-pressed="${c.o === stats.offset}">
      ${c.o === stats.offset ? `<span class="val" style="bottom:${(c.sum / max * 100).toFixed(1)}%">${fmt(c.sum).replace(/,\d\d\s/, ' ')}</span>` : ''}
      <span class="col" style="height:${(c.sum / max * 100).toFixed(1)}%"></span></button>`).join('');
  $('#trendLabels').innerHTML = cols.map(c => `<span class="${c.o === stats.offset ? 'sel' : ''}">${periodLabel(kind, c.s, true)}</span>`).join('');
  $('#trend').querySelectorAll('button').forEach(b => b.onclick = () => { stats.offset = Number(b.dataset.o); renderStats(); });

  /* période choisie */
  const start = periodStart(kind, stats.offset), end = periodEnd(kind, start);
  const cur = spentIn(list, start, end, stats.cat);
  $('#statsPeriod').textContent = periodLabel(kind, start);
  $('#statsNext').disabled = stats.offset >= 0;
  $('#statsTotal').textContent = fmt(cur.sum);
  /* moyenne sur les périodes écoulées depuis la première dépense (au plus la fenêtre affichée) */
  const firstDate = list.length ? new Date(Math.min(...list.map(t => Date.parse(t.date)))) : null;
  const past = cols.filter(c => c.o < 0 && firstDate && c.e > firstDate);
  const avg = past.length ? past.reduce((a, c) => a + c.sum, 0) / past.length : null;
  const unit = kind === 'week' ? 'semaine' : 'mois';
  $('#statsSub').textContent = (stats.cat ? `${stats.cat} · ` : 'Toutes catégories · ') + `${cur.n} dépense${cur.n > 1 ? 's' : ''}`
    + (avg != null ? ` · moyenne ${fmt(Math.round(avg))} / ${unit}` : '');

  renderBudgets(kind, start, end, list);

  /* classement des catégories sur la période */
  const by = {};
  for (const t of list) {
    const d = new Date(t.date);
    if (d < start || d >= end) continue;
    (by[t.cat] ||= { sum: 0, n: 0 }); by[t.cat].sum -= t.amount; by[t.cat].n++;
  }
  const total = Object.values(by).reduce((a, v) => a + v.sum, 0);
  const rows = Object.entries(by).sort((a, b) => b[1].sum - a[1].sum);
  const top = rows[0]?.[1].sum || 1;
  const perCatAvg = c => past.length ? past.reduce((a, p) => a + spentIn(list, p.s, p.e, c).sum, 0) / past.length : null;
  $('#statsEmpty').hidden = rows.length > 0;
  $('#statsHint').textContent = stats.cat ? `Évolution : ${stats.cat} (touche-la à nouveau pour tout voir)` : 'Touche une catégorie pour voir son évolution';
  $('#rank').innerHTML = rows.map(([c, v], i) => {
    const a = perCatAvg(c);
    return `<li><button type="button" data-cat="${esc(c)}" class="${c === stats.cat ? 'sel' : ''}" aria-pressed="${c === stats.cat}">
      <span class="pos">${i + 1}</span><span class="name">${esc(c)}</span><span class="amt">${fmt(v.sum)}</span>
      <span class="track"><span class="fill" style="display:block;width:${(v.sum / top * 100).toFixed(1)}%"></span></span>
      <span class="meta">${Math.round(v.sum / total * 100)} % · ${v.n} dépense${v.n > 1 ? 's' : ''}${a != null ? ` · moy. ${fmt(Math.round(a))} / ${unit}` : ''}</span>
    </button></li>`;
  }).join('');
  $('#rank').querySelectorAll('button').forEach(b => b.onclick = () => { stats.cat = stats.cat === b.dataset.cat ? null : b.dataset.cat; renderStats(); });
}

function render() { renderHero(); renderBanner(); renderEntry(); renderCats(); renderList(); renderStats(); renderRec(); }

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ---------- Toast avec annulation ---------- */
let toastTimer;
/* Appui long (~½ s) : petit menu d'actions. Un léger déplacement (défilement) annule. */
function onLongPress(el, getMenu) {
  let timer = 0, x = 0, y = 0, fired = false;
  const open = () => { if (fired) return; fired = true; clearTimeout(timer); navigator.vibrate?.(15); openMenu(getMenu()); };
  el.addEventListener('pointerdown', e => { fired = false; x = e.clientX; y = e.clientY; clearTimeout(timer); timer = setTimeout(open, 500); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, () => clearTimeout(timer));
  el.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) clearTimeout(timer); });
  el.addEventListener('contextmenu', e => { e.preventDefault(); open(); });
  /* le relâchement après un appui long ne doit pas aussi « cliquer » */
  el.addEventListener('click', e => { if (fired) { e.stopPropagation(); e.preventDefault(); fired = false; } }, true);
}
function openMenu({ title, items }) {
  const d = $('#menuDialog'); if (d.open) return;
  $('#menuTitle').textContent = title;
  const box = $('#menuItems'); box.innerHTML = '';
  for (const it of items.filter(Boolean)) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'menu-item' + (it.danger ? ' danger-text' : '');
    b.innerHTML = `${esc(it.label)}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}`;
    b.onclick = () => { d.close(); it.run(); };
    box.append(b);
  }
  d.showModal();
}
function toast(msg, undo) {
  const t = $('#toast');
  t.innerHTML = ''; t.append(msg);
  if (undo) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Annuler';
    b.onclick = () => { undo(); t.hidden = true; }; t.append(b);
  }
  const inline = !$('#view-add').hidden && !document.querySelector('dialog[open]');
  t.classList.toggle('inline', inline);
  (inline ? $('.status-slot') : document.body).append(t);   // visible quel que soit l'onglet ouvert
  if (inline) $('#scanStatus').textContent = '';
  t.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

/* ---------- Actions ---------- */
function addTx() {
  if (!entry.cents) return;
  const tx = {
    id: uid(),
    amount: entry.kind === 'out' ? -entry.cents : entry.cents,
    cat: entry.kind === 'out' ? entry.cat : 'Rentrée',
    note: $('#note').value.trim(),
    date: new Date().toISOString(),
    pending: true,
  };
  state.tx.push(tx); save(); catOrder = null;
  entry.cents = 0; $('#note').value = ''; $('#scanStatus').textContent = '';
  if (navigator.vibrate) navigator.vibrate(15);
  render();
  toast(`${fmt(tx.amount)} enregistré${budgetNote(tx)}`, () => removeTx(tx.id, true));
}

function removeTx(id, silent) {
  const i = state.tx.findIndex(t => t.id === id);
  if (i < 0) return;
  const [t] = state.tx.splice(i, 1); const mv = undoTransfer(t);
  const r = t.recId && state.rec.find(r => r.id === t.recId && r.paid?.[t.recMonth] === t.id);
  if (r) delete r.paid[t.recMonth];
  save(); render();
  if (!silent) toast(mv ? 'Virement supprimé (épargne corrigée)' : 'Opération supprimée', () => {
    state.tx.push(t); if (r) r.paid[t.recMonth] = t.id;
    if (mv) {
      state.savings.moves.push(mv); state.savings.balance -= t.amount;
      const g = (state.savings.goals || []).find(g => g.id === mv.goalId); if (g) g.saved -= t.amount;
    }
    save(); render();
  });
}

function press(k) {
  if (k === 'scan') return $('#scanInput').click();
  if (k === 'del') entry.cents = Math.floor(entry.cents / 10);
  else if (entry.cents < 1e8) entry.cents = entry.cents * 10 + Number(k);
  renderEntry();
}

/* ---------- Recalage ---------- */
function openReconcile() {
  $('#bankInput').value = state.bank != null ? (state.bank / 100).toFixed(2).replace('.', ',') : '';
  $('#gapAdd').checked = true;
  $('#gapCat').innerHTML = state.cats.map(c => `<option ${c === 'Autre' ? 'selected' : ''}>${esc(c)}</option>`).join('');
  const pend = state.tx.filter(t => t.pending).sort((a, b) => a.date.localeCompare(b.date));
  const due = dueUnpaid();
  const ul = $('#pendingList'); ul.innerHTML = '';
  if (!pend.length && !due.length) ul.innerHTML = '<li class="muted small">Aucune opération en attente.</li>';
  const dFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
  const row = (value, label, amount) => {
    const li = document.createElement('li');
    li.innerHTML = `<label><input type="checkbox" value="${value}">
      <span class="p-txt">${label}</span><span class="p-amt">${amount > 0 ? '+' : ''}${fmt(amount)}</span></label>`;
    ul.append(li);
  };
  for (const t of pend) row(t.id, `${dFmt.format(new Date(t.date))} · ${esc(t.note || t.cat)}`, t.amount);
  if (due.length) {
    const h = document.createElement('li'); h.className = 'p-head'; h.textContent = 'Charges fixes pas encore passées'; ul.append(h);
    for (const o of due) row(`rec:${o.r.id}:${o.month}`, `${esc(o.r.name)}${isWeekly(o.r) ? ` (${dayShort(o.month)})` : o.late ? ` (${monthName(o.month)})` : ''}`, o.amount);
  }
  updatePreview();
  $('#reconcile').showModal();
}
function checkedIds() { return [...document.querySelectorAll('#pendingList input:checked')].map(i => i.value); }
function updatePreview() {
  const bank = parseAmount($('#bankInput').value);
  const p = $('#reconcilePreview');
  if (bank == null) { p.textContent = ''; return; }
  const ids = new Set(checkedIds());
  const stillPending = state.tx.filter(t => t.pending && !ids.has(t.id)).reduce((a, t) => a + t.amount, 0);
  const stillDue = dueUnpaid().filter(o => !ids.has(`rec:${o.r.id}:${o.month}`)).reduce((a, o) => a + o.amount, 0);
  p.textContent = `Disponible maintenant : ${fmt(bank + stillPending)} · fin de mois : ${fmt(bank + stillPending + stillDue)}`;
  const gap = reconcileGap(bank, ids);
  $('#gapBox').hidden = !gap;
  if (gap) $('#gapText').textContent = `Ta banque affiche ${fmt(Math.abs(gap))} de ${gap < 0 ? 'moins' : 'plus'} que prévu. Vérifie que tout ce qui apparaît sur ton compte est coché ; sinon c'est sans doute ${gap < 0 ? 'une dépense non notée ou des frais bancaires' : 'une rentrée non notée (remboursement…)'}.`;
}
/* Écart = solde saisi − (ancien solde + ce qui vient d'être coché) */
function reconcileGap(bank, ids) {
  if (state.bank == null) return 0;
  const tx = state.tx.filter(t => t.pending && ids.has(t.id)).reduce((a, t) => a + t.amount, 0);
  const rec = dueUnpaid().filter(o => ids.has(`rec:${o.r.id}:${o.month}`)).reduce((a, o) => a + o.amount, 0);
  return bank - (state.bank + tx + rec);
}
function applyReconcile() {
  const bank = parseAmount($('#bankInput').value);
  if (bank == null) return toast('Montant invalide');
  const ids = new Set(checkedIds());
  const gap = reconcileGap(bank, ids);
  if (gap && $('#gapAdd').checked) {
    /* déjà dans le solde banque -> pas en attente ; sert à garder l'historique et les stats justes */
    state.tx.push({ id: uid(), amount: gap, cat: gap < 0 ? $('#gapCat').value : 'Rentrée', note: gap < 0 ? 'Dépense non notée (recalage)' : 'Rentrée non notée (recalage)',
      date: new Date().toISOString(), pending: false, adjust: true });
  }
  state.tx.forEach(t => { if (ids.has(t.id)) t.pending = false; });
  for (const o of dueUnpaid()) if (ids.has(`rec:${o.r.id}:${o.month}`)) markPaid(o.r, o.month, true);
  state.bank = bank; state.bankDate = new Date().toISOString();
  save(); render(); toast('Solde recalé ✓');
}

/* ---------- Scan de ticket (OCR, chargé à la demande) ---------- */
let tesseractLoading;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve();
  return tesseractLoading ||= new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    s.onload = res; s.onerror = () => { tesseractLoading = null; rej(new Error('offline')); };
    document.head.append(s);
  });
}

/* Réduit et passe en niveaux de gris pour accélérer/fiabiliser l'OCR */
async function prepareImage(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1800 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  const ctx = c.getContext('2d');
  ctx.filter = 'grayscale(1) contrast(1.4)';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/* Trouve le total dans le texte d'un ticket. Exporté pour les tests. */
function findTotal(text) {
  const amountRe = /(\d{1,5})\s?[.,]\s?(\d{2})(?!\d)/g;
  const lines = text.split(/\n/);
  const pick = (re, exclude) => {
    let best = null;
    for (const line of lines) {
      if (!re.test(line) || (exclude && exclude.test(line))) continue;
      for (const m of line.matchAll(amountRe)) {
        const v = Number(m[1]) * 100 + Number(m[2]);
        if (best == null || v > best) best = v;
      }
    }
    return best;
  };
  return pick(/(total|t\s?t\s?c|net\s+[àa]\s+payer|[àa]\s+payer|montant|carte\s+bancaire|\bcb\b|esp[eè]ces|r[eé]gl[eé])/i,
              /(sous[-\s]?total|tva|hors\s+taxe|\bht\b|rendu|points|fid[eé]lit[eé]|[eé]conomis)/i)
      ?? pick(/./, /(tva|rendu|points)/i);
}

async function scan(file) {
  const st = $('#scanStatus');
  try {
    st.textContent = 'Chargement de la lecture de ticket…';
    await loadTesseract();
    const canvas = await prepareImage(file);
    st.textContent = 'Lecture du ticket…';
    const { data } = await Tesseract.recognize(canvas, 'fra', {
      logger: m => { if (m.status === 'recognizing text') st.textContent = `Lecture du ticket… ${Math.round(m.progress * 100)} %`; },
    });
    const total = findTotal(data.text);
    if (total) {
      entry.kind = 'out'; entry.cents = total; renderEntry();
      st.textContent = `Total trouvé : ${fmt(total)} — vérifie, choisis la catégorie puis Enregistrer.`;
    } else {
      st.textContent = 'Total introuvable sur la photo. Tape le montant à la main.';
    }
  } catch (e) {
    st.textContent = e.message === 'offline'
      ? 'La lecture de ticket nécessite Internet. Tape le montant à la main.'
      : 'La lecture a échoué. Tape le montant à la main.';
  }
}

/* ---------- Sauvegarde ---------- */
/* Sur Android, « Partager » permet d'envoyer directement la sauvegarde sur Drive, par mail, etc. */
async function exportData() {
  const name = `flouze-${ymd(new Date())}.json`;
  const json = JSON.stringify({ ...state, lastBackup: undefined, backupSnooze: undefined }, null, 2);
  const file = new File([json], name, { type: 'application/json' });
  let ok = false;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Sauvegarde Flouze' }); ok = true; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  if (!ok) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = name;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  state.lastBackup = new Date().toISOString(); save(); render(); fillSettings();
  toast('Sauvegarde exportée ✓');
}
const BACKUP_EVERY = 30 * 864e5, SNOOZE = 7 * 864e5;
const backupDue = () => state.tx.length >= 5 && Date.now() - Date.parse(state.lastBackup || 0) > BACKUP_EVERY
  && Date.now() - Date.parse(state.backupSnooze || 0) > SNOOZE;
/* Demande au navigateur de ne pas effacer les données tout seul (place disque faible, etc.) */
async function protectStorage() {
  try { return navigator.storage?.persist ? await navigator.storage.persist() : false; } catch { return false; }
}
async function importData(file) {
  try {
    const s = JSON.parse(await file.text());
    if (!Array.isArray(s.tx)) throw 0;
    if (!confirm(`Remplacer les données actuelles par cette sauvegarde (${s.tx.length} opérations) ?`)) return;
    state = { cats: DEFAULT_CATS, budget: 0, rec: [], savings: null, savingsAsked: {}, ...s }; migrate(); save(); fillSettings(); render(); toast('Sauvegarde importée ✓');
  } catch { toast('Fichier de sauvegarde invalide'); }
}

/* ---------- Réglages ---------- */
function fillSettings() {
  fillBudgets();
  $('#lockStatus').textContent = lockId() ? 'Verrouillage activé ✓' : '';
  $('#lockBtn').textContent = lockId() ? 'Désactiver le verrouillage' : '🔒 Verrouiller par empreinte';
  $('#backupInfo').textContent = state.lastBackup
    ? `Dernière sauvegarde : ${new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date(state.lastBackup))}.` : 'Aucune sauvegarde pour l\'instant.';
  $('#budget').value = state.budget ? (state.budget / 100).toString().replace('.', ',') : '';
  $('#catsInput').value = state.cats.join(', ');
}

/* ---------- Verrouillage par empreinte / code du téléphone ----------
   Utilise le capteur du téléphone via WebAuthn. C'est un écran de confidentialité : les données ne sont pas chiffrées. */
const LOCK_KEY = 'budget.lock';
const lockId = () => localStorage.getItem(LOCK_KEY);
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rand = n => crypto.getRandomValues(new Uint8Array(n));
let unlocked = true, hiddenAt = 0;   // passe à false dans lock()
async function verify(signal) {
  await navigator.credentials.get({ signal, publicKey: { challenge: rand(32), timeout: 60000, userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: unb64(lockId()) }] } });
}
async function toggleLock() {
  const st = $('#lockStatus');
  try {
    if (lockId()) { await verify(); localStorage.removeItem(LOCK_KEY); fillSettings(); return toast('Verrouillage désactivé'); }
    if (!window.PublicKeyCredential || !(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) {
      st.textContent = 'Ce téléphone ou ce navigateur ne permet pas le déverrouillage par empreinte.'; return;
    }
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: rand(32), rp: { name: 'Flouze' }, timeout: 60000,
      user: { id: rand(16), name: 'flouze', displayName: 'Flouze' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    } });
    localStorage.setItem(LOCK_KEY, b64(cred.rawId)); fillSettings(); toast('Verrouillage activé ✓');
  } catch (e) {
    st.textContent = e.name === 'NotAllowedError' ? 'Annulé.' : 'Impossible d\'activer le verrouillage ici (il faut que l\'appli soit en ligne en https).';
  }
}
function lock() {
  if (!lockId()) return;
  unlocked = false; document.querySelectorAll('dialog[open]').forEach(d => d.close('cancel'));
  $('#lock').hidden = false;
}
/* Un appui sur « Déverrouiller » annule une demande restée en suspens et en relance une */
let pendingVerify = null;
async function unlock() {
  pendingVerify?.abort();
  const ctl = pendingVerify = new AbortController();
  try {
    await verify(ctl.signal);
    unlocked = true; $('#lock').hidden = true; $('#lockError').textContent = ''; afterUnlock?.(); afterUnlock = null;
  } catch {
    if (!ctl.signal.aborted) $('#lockError').textContent = 'Non reconnu. Touche « Déverrouiller » pour réessayer.';
  } finally { if (pendingVerify === ctl) pendingVerify = null; }
}
let afterUnlock = null;

/* ---------- Navigation ---------- */
function show(view) {
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + view; });
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
  if (view === 'settings') fillSettings();
  window.scrollTo(0, 0);
}

/* ---------- Câblage ---------- */
function init() {
  $('#pad').addEventListener('click', e => { const k = e.target.closest('button')?.dataset.k; if (k) press(k); });
  document.querySelectorAll('.kind-btn').forEach(b => b.onclick = () => { entry.kind = b.dataset.kind; renderEntry(); });
  $('#save').onclick = addTx;
  $('#note').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTx(); } });
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || $('#view-add').hidden || document.querySelector('dialog[open]')) return;
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('del');
    else if (e.key === 'Enter') addTx();
  });
  $('#scanInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) scan(f); };

  document.querySelectorAll('.tab').forEach(t => t.onclick = () => show(t.dataset.view));

  $('#openReconcile').onclick = openReconcile;
  $('#bankInput').oninput = updatePreview;
  $('#pendingList').onchange = updatePreview;
  $('#checkAll').onclick = () => { document.querySelectorAll('#pendingList input').forEach(i => i.checked = true); updatePreview(); };
  $('#checkNone').onclick = () => { document.querySelectorAll('#pendingList input').forEach(i => i.checked = false); updatePreview(); };
  $('#reconcileCancel').onclick = () => $('#reconcile').close('cancel');
  $('#reconcile').addEventListener('close', () => { if ($('#reconcile').returnValue === 'ok') applyReconcile(); });

  $('#welcome').addEventListener('close', () => {
    const v = parseAmount($('#welcomeBank').value);
    if (v == null) return $('#welcome').showModal();
    state.bank = v; state.bankDate = new Date().toISOString(); save(); render();
  });
  $('#welcome').addEventListener('cancel', e => e.preventDefault());

  $('#saveSettings').onclick = () => {
    const b = $('#budget').value.trim();
    const bc = b ? parseAmount(b) : 0;
    if (bc == null || bc < 0) return toast('Budget invalide');
    const cats = $('#catsInput').value.split(',').map(s => s.trim()).filter(Boolean);
    state.budget = bc; state.cats = cats.length ? [...new Set(cats)] : DEFAULT_CATS;
    save(); render(); toast('Réglages enregistrés ✓');
  };
  $('#export').onclick = exportData;
  $('#import').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importData(f); };
  $('#reset').onclick = () => {
    if (!confirm('Effacer toutes les opérations et le solde ? (Pense à exporter avant.)')) return;
    localStorage.removeItem(KEY); state = load(); render(); $('#welcome').showModal();
  };

  $('#recAdd').onclick = () => openRec();
  document.querySelectorAll('[data-rkind]').forEach(b => b.onclick = () => setRecKind(b.dataset.rkind));
  $('#recCancel').onclick = () => $('#recDialog').close('cancel');
  $('#recDelete').onclick = deleteRec;
  document.querySelectorAll('[data-period]').forEach(b => b.onclick = () => { stats.period = b.dataset.period; stats.offset = 0; renderStats(); });
  $('#statsPrev').onclick = () => { stats.offset--; renderStats(); };
  $('#statsNext').onclick = () => { if (stats.offset < 0) { stats.offset++; renderStats(); } };
  $('#statsFixed').onchange = renderStats;
  $('#recEvery').onchange = updateRecForm;
  $('#menuCancel').onclick = () => $('#menuDialog').close();
  $('#menuDialog').onclick = e => { if (e.target === $('#menuDialog')) $('#menuDialog').close(); };
  $('#recWday').onchange = updateRecForm;
  $('#recVariable').onchange = () => setRecKind(recKind);
  $('#salaryBannerBtn').onclick = () => openSalary(reminderTarget());
  $('#savingsChip').onclick = openSavings;
  $('#search').oninput = renderList;
  $('#saveBudgets').onclick = saveBudgets;
  $('#newGoal').onclick = () => openGoal();
  $('#goalCancel').onclick = openSavings;
  $('#goalDelete').onclick = deleteGoal;
  $('#goalForm').addEventListener('submit', e => { e.preventDefault(); saveGoal(); });
  $('#lockBtn').onclick = toggleLock;
  $('#unlockBtn').onclick = unlock;
  /* reverrouille si l'appli est restée en arrière-plan plus de 30 s */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (lockId() && unlocked && Date.now() - hiddenAt > 30000) lock();
  });
  document.querySelectorAll('[data-tkind]').forEach(b => b.onclick = () => setTxKind(b.dataset.tkind));
  $('#txCancel').onclick = () => $('#txDialog').close('cancel');
  $('#txDelete').onclick = () => { $('#txDialog').close('cancel'); removeTx(txEditing.id); };
  $('#txDialog').addEventListener('close', () => { if ($('#txDialog').returnValue === 'ok') saveTx(); });
  $('#backupBannerBtn').onclick = exportData;
  $('#backupBannerClose').onclick = () => { state.backupSnooze = new Date().toISOString(); save(); render(); };
  protectStorage().then(ok => { $('#persistInfo').textContent = ok ? 'Android ne supprimera pas ces données tout seul ✓' : ''; });
  $('#savingsBannerBtn').onclick = () => openSavingsForm(state.savings ? 'in' : 'set');
  $('#savingsBannerClose').onclick = () => { (state.savingsAsked ||= {})[ym()] = true; save(); render(); };
  $('#savingsIn').onclick = () => openSavingsForm('in');
  $('#savingsOut').onclick = () => openSavingsForm('out');
  $('#savingsSet').onclick = () => openSavingsForm('set');
  $('#savingsClose').onclick = () => $('#savingsDialog').close();
  $('#savingsBack').onclick = () => (state.savings ? openSavings() : $('#savingsDialog').close());
  $('#savingsAmount').oninput = updateSavingsPreview;
  $('#savingsForm').addEventListener('submit', e => { e.preventDefault(); submitSavings(); });
  $('#salaryCancel').onclick = () => $('#salaryDialog').close('cancel');
  $('#salaryDialog').addEventListener('close', () => { if ($('#salaryDialog').returnValue === 'ok') saveSalary(); });
  $('#notifBtn').onclick = enableNotifications;
  $('#calendarBtn').onclick = () => window.open(calendarLink(), '_blank', 'noopener');
  $('#recStart').onchange = updateRecForm;
  $('#recDialog').addEventListener('close', () => { if ($('#recDialog').returnValue === 'ok') saveRec(); });
  /* l'appli peut rester ouverte plusieurs jours : on revérifie les échéances au retour */
  /* l'appli peut rester ouverte d'un mois sur l'autre */
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });

  migrate(); save();
  render();
  const q = new URLSearchParams(location.search);
  const start = () => {
    if (state.bank == null) $('#welcome').showModal();
    else if (q.has('scan')) $('#scanInput').click();
    else if (q.has('salaire')) openSalary(reminderTarget() || fromIdx(mIdx(ym()) + 1));
  };
  if (lockId()) { afterUnlock = start; lock(); unlock(); }   // l'empreinte est demandée dès l'ouverture
  else start();
  if ('Notification' in window && Notification.permission === 'granted') $('#notifStatus').textContent = 'Notifications autorisées ✓';

  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

if (typeof module !== 'undefined') module.exports = { findTotal, parseAmount, isDue, nextDue, reminderTarget };
else init();
