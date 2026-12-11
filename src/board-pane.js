// Painel do quadro do Trello: uma coluna por lista, uma linha por cartão,
// com edição direto no painel (mover, comentar, criar, renomear, arquivar,
// marcar checklist) e login interativo quando faltam credenciais.
//
// Quadro:  ←/→ lista · ↑/↓ cartão · Enter abrir · </> mover pro lado · m mover
//          n novo · c comentar · e renomear · a arquivar · / filtrar
//          b quadros · r recarregar · o navegador · q sair
// Cartão:  ↑/↓ rolar · t checklist · c comentar · m mover · e renomear
//          a arquivar · o navegador · Esc voltar

import { spawn } from "node:child_process";
import { loadConfig, saveConfig, isApiKey, authorizeUrl } from "./config.js";
import { Trello } from "./trello.js";
import { formatCard } from "./format.js";

const out = process.stdout;
const ESC = "\x1b[";
const COL_WIDTH = 32;
const REFRESH_MS = 60_000;

const state = {
  view: "loading",      // loading | boards | board | card | error | setup
  message: "",
  boards: [],
  boardIndex: 0,
  board: null,
  lists: [],            // [{...list, cards: [...]}]
  listIndex: 0,
  cardIndex: 0,
  filter: "",
  card: null,           // cartão aberto (completo)
  cardLines: [],
  cardScroll: 0,
  overlay: null,        // {type: "input", label, value, onSubmit} | {type: "picker", title, items, index, onPick}
  toast: "",
  busy: false,
};

let config;
let trello;
let toastTimer;

// ---------- desenho ----------

const size = () => ({ w: out.columns || 100, h: out.rows || 30 });

function fit(text, width) {
  const s = String(text ?? "").replace(/\s+/g, " ");
  return s.length > width ? s.slice(0, Math.max(0, width - 1)) + "…" : s.padEnd(width);
}

function wrap(text, width) {
  const lines = [];
  for (const raw of String(text).split("\n")) {
    let line = raw;
    while (line.length > width) {
      let cut = line.lastIndexOf(" ", width);
      if (cut <= 0) cut = width;
      lines.push(line.slice(0, cut));
      line = line.slice(cut).trimStart();
    }
    lines.push(line);
  }
  return lines;
}

const bold = (s) => ESC + "1m" + s + ESC + "0m";
const inverse = (s) => ESC + "7m" + s + ESC + "0m";
const dim = (s) => ESC + "2m" + s + ESC + "0m";

function screen(lines, footer) {
  const { h, w } = size();
  const body = lines.slice(0, h - 1);
  while (body.length < h - 1) body.push("");
  const bottom = state.toast ? ESC + "1;32m" + fit(" " + state.toast, w) + ESC + "0m" : inverse(fit(footer, w));
  out.write(ESC + "H" + body.map((l) => l + ESC + "K").join("\n") + "\n" + bottom);
}

function visibleCards(list) {
  if (!list) return [];
  if (!state.filter) return list.cards;
  const f = state.filter.toLowerCase();
  return list.cards.filter((c) =>
    c.name.toLowerCase().includes(f)
    || (c.labels ?? []).some((l) => (l.name ?? "").toLowerCase().includes(f))
    || (c.members ?? []).some((m) => m.username.toLowerCase().includes(f) || m.fullName.toLowerCase().includes(f)));
}

const currentList = () => state.lists[state.listIndex];
const selectedCard = () => visibleCards(currentList())[state.cardIndex];

function boardLines() {
  const { w, h } = size();
  const visible = Math.max(1, Math.floor(w / COL_WIDTH));
  const first = Math.min(Math.max(0, state.listIndex - visible + 1), Math.max(0, state.lists.length - visible));
  const cols = state.lists.slice(first, first + visible);
  const rows = h - 4;
  const title = state.board.name + (state.filter ? `   filtro: "${state.filter}"` : "");
  const lines = [bold(" " + fit(title, w - 2)), ""];
  lines.push(cols.map((l, i) => {
    const active = first + i === state.listIndex;
    const label = fit(` ${l.name} (${visibleCards(l).length})`, COL_WIDTH - 1);
    return (active ? ESC + "1;4m" + label + ESC + "0m" : bold(label)) + " ";
  }).join(""));
  for (let r = 0; r < rows - 1; r++) {
    lines.push(cols.map((l, i) => {
      const active = first + i === state.listIndex;
      const cards = visibleCards(l);
      const offset = active ? Math.max(0, state.cardIndex - (rows - 2)) : 0;
      const card = cards[r + offset];
      if (!card) return " ".repeat(COL_WIDTH);
      const due = card.due && !card.dueComplete ? " ⏰" : "";
      const text = fit(" " + card.name + due, COL_WIDTH - 1);
      return (active && r + offset === state.cardIndex ? inverse(text) : text) + " ";
    }).join(""));
  }
  return lines;
}

function drawOverlay(lines) {
  const { w, h } = size();
  const o = state.overlay;
  if (o.type === "input") {
    const prompt = ` ${o.label}: ${o.value}`;
    const shown = prompt.length > w - 2 ? "…" + prompt.slice(prompt.length - w + 3) : prompt;
    const box = [dim("─".repeat(w)), ...(o.hint ?? []).map((l) => " " + l), shown + "█"];
    return { lines: [...lines.slice(0, h - 1 - box.length), ...box], footer: " Enter confirmar · Esc cancelar" };
  }
  // picker
  const width = Math.min(w - 4, 60);
  const maxRows = h - 6;
  const start = Math.max(0, o.index - maxRows + 1);
  const box = ["", "  " + bold(fit(o.title, width)), "  " + dim("─".repeat(width))];
  o.items.slice(start, start + maxRows).forEach((item, i) => {
    const text = "  " + fit(" " + item.label, width);
    box.push(start + i === o.index ? inverse(text) : text);
  });
  return { lines: box, footer: " ↑↓ escolher · Enter confirmar · Esc cancelar" };
}

function draw() {
  const { w, h } = size();
  let lines;
  let footer;
  switch (state.view) {
    case "loading":
      lines = [" " + (state.message || "Carregando…")];
      footer = " q sair";
      break;
    case "error":
      lines = wrap(state.message, w - 2).map((l) => " " + l);
      footer = " r tentar de novo · b quadros · L login · q sair";
      break;
    case "setup":
      lines = [bold(" Trello: login"), "", ...wrap(state.message, w - 2).map((l) => " " + l)];
      footer = " q sair";
      break;
    case "boards":
      lines = [bold(" Escolha um quadro"), ""];
      state.boards.forEach((b, i) => {
        const text = " " + fit(b.name, w - 2);
        lines.push(i === state.boardIndex ? inverse(text) : text);
      });
      footer = " ↑↓ escolher · Enter abrir · Esc voltar · q sair";
      break;
    case "board":
      lines = boardLines();
      footer = " ←→ lista · ↑↓ cartão · Enter abrir · </> mover · m mover · n novo · c comentar · e renomear · a arquivar · / filtrar · b quadros · r recarregar · o navegador · q sair";
      break;
    case "card":
      lines = state.cardLines.slice(state.cardScroll, state.cardScroll + h - 1).map((l) => " " + l);
      footer = " ↑↓ rolar · t checklist · c comentar · m mover · e renomear · a arquivar · o navegador · Esc voltar";
      break;
  }
  if (state.overlay) ({ lines, footer } = drawOverlay(lines));
  screen(lines, footer);
}

function toast(message) {
  state.toast = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ""; draw(); }, 3000);
}

// ---------- dados ----------

async function loadBoards() {
  state.view = "loading";
  state.message = "Carregando quadros…";
  draw();
  state.boards = await trello.boards();
  state.boardIndex = Math.max(0, state.boards.findIndex((b) => b.id === state.board?.id));
  state.view = "boards";
}

// silent: recarrega sem tela de "carregando" e mantém o cartão selecionado.
async function loadBoard(ref, { silent = false, selectId } = {}) {
  if (!silent) {
    state.view = "loading";
    state.message = "Carregando quadro…";
    draw();
  }
  const keep = selectId ?? selectedCard()?.id;
  const board = typeof ref === "object" ? ref : await trello.resolveBoard(ref);
  const [lists, cards] = await Promise.all([trello.lists(board.id), trello.cards(board.id)]);
  if (state.board?.id !== board.id) {
    state.listIndex = 0;
    state.cardIndex = 0;
    state.filter = "";
  }
  state.board = board;
  state.lists = lists.map((l) => ({
    ...l,
    cards: cards.filter((c) => c.idList === l.id).sort((a, b) => a.pos - b.pos),
  }));
  if (!selectCardById(keep)) {
    state.listIndex = Math.min(state.listIndex, Math.max(0, state.lists.length - 1));
    state.cardIndex = Math.min(state.cardIndex, Math.max(0, visibleCards(currentList()).length - 1));
  }
  if (state.view === "loading") state.view = "board";
}

function selectCardById(id) {
  if (!id) return false;
  for (let li = 0; li < state.lists.length; li++) {
    const ci = visibleCards(state.lists[li]).findIndex((c) => c.id === id);
    if (ci >= 0) {
      state.listIndex = li;
      state.cardIndex = ci;
      return true;
    }
  }
  return false;
}

async function openCard(card) {
  state.view = "loading";
  state.message = `Carregando "${card.name}"…`;
  draw();
  await refreshCard(card.id);
  state.cardScroll = 0;
  state.view = "card";
}

async function refreshCard(id) {
  state.card = await trello.card(id);
  state.cardLines = wrap(formatCard(state.card), size().w - 2);
}

function openInBrowser(url) {
  if (!url) return;
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

// Roda uma tarefa assíncrona; erros de escrita viram aviso, não tela de erro.
async function run(task, { fatal = true } = {}) {
  state.busy = true;
  try {
    await task();
  } catch (e) {
    if (fatal) {
      state.view = "error";
      state.message = e.message ?? String(e);
    } else {
      toast("Erro: " + (e.message ?? String(e)));
    }
  } finally {
    state.busy = false;
  }
  draw();
}

// ---------- caixas de diálogo ----------

function ask(label, onSubmit, { value = "", hint } = {}) {
  state.overlay = { type: "input", label, value, hint, onSubmit };
  draw();
}

function pick(title, items, onPick, index = 0) {
  state.overlay = { type: "picker", title, items, index, onPick };
  draw();
}

function confirm(title, onYes) {
  pick(title, [{ label: "Não", value: false }, { label: "Sim", value: true }], (v) => v && onYes());
}

// ---------- ações sobre cartões ----------

// Depois de alterar um cartão: recarrega o quadro e, se o cartão estiver aberto, ele também.
async function afterChange(cardId, message) {
  await loadBoard(state.board, { silent: true, selectId: cardId });
  if (state.view === "card" && state.card?.id === cardId) await refreshCard(cardId);
  toast(message);
}

function moveCard(card, toList) {
  return run(async () => {
    await trello.moveCard(card.id, toList.id);
    await afterChange(card.id, `"${card.name}" → ${toList.name}`);
  }, { fatal: false });
}

function moveCardPicker(card) {
  const items = state.lists.filter((l) => l.id !== card.idList).map((l) => ({ label: l.name, value: l }));
  pick(`Mover "${card.name}" para`, items, (l) => moveCard(card, l));
}

function moveCardSideways(card, step) {
  const from = state.lists.findIndex((l) => l.id === card.idList);
  const to = state.lists[from + step];
  if (to) moveCard(card, to);
}

function commentCard(card) {
  ask(`Comentar em "${card.name}"`, (text) => {
    if (!text.trim()) return;
    run(async () => {
      await trello.comment(card.id, text.trim());
      await afterChange(card.id, "Comentário adicionado");
    }, { fatal: false });
  });
}

function renameCard(card) {
  ask("Novo nome", (name) => {
    if (!name.trim() || name.trim() === card.name) return;
    run(async () => {
      await trello.updateCard(card.id, { name: name.trim() });
      await afterChange(card.id, "Cartão renomeado");
    }, { fatal: false });
  }, { value: card.name });
}

function archiveCard(card) {
  confirm(`Arquivar "${card.name}"?`, () => run(async () => {
    await trello.updateCard(card.id, { closed: true });
    if (state.view === "card") state.view = "board";
    await loadBoard(state.board, { silent: true });
    toast("Cartão arquivado");
  }, { fatal: false }));
}

function newCard(list) {
  ask(`Novo cartão em "${list.name}"`, (name) => {
    if (!name.trim()) return;
    run(async () => {
      const card = await trello.createCard(list.id, name.trim());
      state.filter = "";
      await afterChange(card.id, "Cartão criado");
    }, { fatal: false });
  });
}

function toggleChecklist(card) {
  const items = [];
  for (const cl of card.checklists ?? []) {
    for (const item of [...cl.checkItems].sort((a, b) => a.pos - b.pos)) {
      const done = item.state === "complete";
      items.push({ label: `[${done ? "x" : " "}] ${item.name}  ${dim("(" + cl.name + ")")}`, value: { item, done } });
    }
  }
  if (!items.length) return toast("O cartão não tem checklist");
  pick("Marcar/desmarcar item", items, ({ item, done }) => run(async () => {
    await trello.setCheckItem(card.id, item.id, !done);
    await afterChange(card.id, done ? "Item desmarcado" : "Item concluído");
  }, { fatal: false }));
}

// ---------- login ----------

function startSetup() {
  state.view = "setup";
  state.message = "Precisamos de uma API key do Trello: em https://trello.com/power-ups/admin, "
    + "abra (ou crie) um Power-Up e copie a chave da aba \"API key\" (32 caracteres). O segredo não é necessário.";
  const askKey = () => ask("API key", (key) => {
    key = key.trim();
    if (!isApiKey(key)) {
      state.message = "Isso não parece uma API key (32 caracteres hexadecimais). Tente de novo.";
      return askKey();
    }
    askToken(key);
  }, { value: config.apiKey ?? "" });
  if (config.apiKey) askToken(config.apiKey);
  else askKey();
}

function askToken(apiKey) {
  const url = authorizeUrl(apiKey);
  openInBrowser(url);
  state.view = "setup";
  state.message = "Abri o navegador para autorizar o acesso. Clique em \"Permitir\" e cole aqui o token que o Trello mostrar. "
    + "Se o navegador não abriu, acesse:\n\n" + url;
  ask("Token", (token) => {
    token = token.trim();
    run(async () => {
      const client = new Trello({ apiKey, token });
      const me = await client.me();
      const file = saveConfig({ TRELLO_API_KEY: apiKey, TRELLO_TOKEN: token });
      config = { ...config, apiKey, token };
      trello = client;
      await loadBoards();
      toast(`Conectado como ${me.fullName}. Credenciais salvas em ${file}`);
    }, { fatal: false }).then(() => {
      if (!trello) {
        state.message = "Token recusado pelo Trello. Gere outro no link abaixo e cole de novo.\n\n" + url;
        askToken(apiKey);
      }
    });
  });
}

// ---------- teclado ----------

function quit() {
  out.write(ESC + "?25h" + ESC + "?1049l");
  process.exit(0);
}

const KEYS = {
  up: ["\x1b[A", "k"],
  down: ["\x1b[B", "j"],
  left: ["\x1b[D", "h"],
  right: ["\x1b[C", "l"],
  enter: ["\r", "\n"],
  back: ["\x1b", "\x7f", "\b"],
};
const is = (key, name) => KEYS[name].includes(key);

function onOverlayKey(key) {
  const o = state.overlay;
  if (key === "\x03") return quit();
  if (key === "\x1b") {
    state.overlay = null;
    if (state.view === "setup") return quit();
    return draw();
  }
  if (o.type === "input") {
    const newline = key.search(/[\r\n]/);
    if (newline >= 0 && !key.startsWith("\x1b")) {
      // Texto e Enter podem chegar no mesmo pedaço (digitação rápida, agentes).
      o.value += key.slice(0, newline).replace(/[\x00-\x1f\x7f]/g, "");
      state.overlay = null;
      o.onSubmit(o.value);
      return draw();
    } else if (key === "\x7f" || key === "\b") {
      o.value = o.value.slice(0, -1);
    } else if (key === "\x15") { // Ctrl+U limpa
      o.value = "";
    } else if (!key.startsWith("\x1b")) {
      o.value += key.replace(/[\x00-\x1f\x7f]/g, "");
    }
    return draw();
  }
  // picker: só setas aqui, para j/k não brigarem com nada
  if (key === "\x1b[A") o.index = Math.max(0, o.index - 1);
  if (key === "\x1b[B") o.index = Math.min(o.items.length - 1, o.index + 1);
  if (is(key, "enter") && o.items[o.index]) {
    state.overlay = null;
    o.onPick(o.items[o.index].value);
  }
  draw();
}

function onKey(key) {
  if (state.overlay) return onOverlayKey(key);
  if (key === "q" || key === "\x03") return quit();
  if (state.busy) return;

  switch (state.view) {
    case "error":
      if (key === "L") return startSetup();
      if (!trello) return;
      if (key === "r") return run(() => (state.board ? loadBoard(state.board) : loadBoards()));
      if (key === "b") return run(loadBoards);
      return;

    case "boards":
      if (is(key, "up")) state.boardIndex = Math.max(0, state.boardIndex - 1);
      if (is(key, "down")) state.boardIndex = Math.min(state.boards.length - 1, state.boardIndex + 1);
      if (is(key, "enter") && state.boards[state.boardIndex]) {
        const b = state.boards[state.boardIndex];
        return run(async () => {
          await loadBoard(b);
          saveConfig({ TRELLO_BOARD: b.shortLink }); // lembra o último quadro aberto
        });
      }
      if (is(key, "back") && state.board) state.view = "board";
      return draw();

    case "board": {
      const list = currentList();
      const card = selectedCard();
      const count = visibleCards(list).length;
      if (is(key, "left")) { state.listIndex = Math.max(0, state.listIndex - 1); state.cardIndex = 0; }
      if (is(key, "right")) { state.listIndex = Math.min(state.lists.length - 1, state.listIndex + 1); state.cardIndex = 0; }
      if (is(key, "up")) state.cardIndex = Math.max(0, state.cardIndex - 1);
      if (is(key, "down")) state.cardIndex = Math.max(0, Math.min(count - 1, state.cardIndex + 1));
      if (key === "\x1b" && state.filter) { state.filter = ""; state.cardIndex = 0; }
      if (key === "r") return run(() => loadBoard(state.board));
      if (key === "b") return run(loadBoards);
      if (key === "o") openInBrowser(card?.url ?? state.board.url);
      if (key === "/") return ask("Filtrar (nome, etiqueta, membro)", (f) => { state.filter = f.trim(); state.cardIndex = 0; draw(); }, { value: state.filter });
      if (key === "n" && list) return newCard(list);
      if (card) {
        if (is(key, "enter")) return run(() => openCard(card));
        if (key === "<" || key === ",") return moveCardSideways(card, -1);
        if (key === ">" || key === ".") return moveCardSideways(card, 1);
        if (key === "m") return moveCardPicker(card);
        if (key === "c") return commentCard(card);
        if (key === "e") return renameCard(card);
        if (key === "a") return archiveCard(card);
      }
      return draw();
    }

    case "card": {
      const card = state.card;
      const page = size().h - 2;
      const max = Math.max(0, state.cardLines.length - (size().h - 1));
      if (is(key, "up")) state.cardScroll = Math.max(0, state.cardScroll - 1);
      if (is(key, "down")) state.cardScroll = Math.min(max, state.cardScroll + 1);
      if (key === " " || key === "\x1b[6~") state.cardScroll = Math.min(max, state.cardScroll + page);
      if (key === "\x1b[5~") state.cardScroll = Math.max(0, state.cardScroll - page);
      if (key === "o") openInBrowser(card.url);
      if (key === "t") return toggleChecklist(card);
      if (key === "c") return commentCard(card);
      if (key === "m") return moveCardPicker(card);
      if (key === "e") return renameCard(card);
      if (key === "a") return archiveCard(card);
      if (is(key, "back")) state.view = "board";
      return draw();
    }
  }
}

// ---------- início ----------

config = loadConfig();
out.write(ESC + "?1049h" + ESC + "?25l" + ESC + "2J");
process.stdin.setRawMode?.(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", onKey);
out.on("resize", () => {
  if (state.card) state.cardLines = wrap(formatCard(state.card), size().w - 2);
  draw();
});

// Atualiza o quadro sozinho para ver mudanças feitas por outros (ou pelos agentes).
setInterval(() => {
  if (state.view === "board" && !state.overlay && !state.busy) {
    loadBoard(state.board, { silent: true }).then(draw, () => {});
  }
}, REFRESH_MS);

if (!config.apiKey || !config.token) {
  startSetup();
} else {
  trello = new Trello(config);
  run(() => (config.defaultBoard ? loadBoard(config.defaultBoard) : loadBoards()));
}
