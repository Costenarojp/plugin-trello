// Trello for the Herdr mod: credentials from the same .env as the CLI
// (~/.config/herdr-trello/.env) and a small REST client over the mod's fetch.
import { home, readTextFile, writeTextFile, exec } from "herdr";

const BASE = "https://api.trello.com/1";

export const configPath = () => `${home().replace(/\\/g, "/")}/.config/herdr-trello/.env`;

function parseEnv(text) {
  const out = {};
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    let value = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

export async function loadConfig() {
  const env = parseEnv(await readTextFile(configPath()));
  return { apiKey: env.TRELLO_API_KEY ?? null, token: env.TRELLO_TOKEN ?? null, board: env.TRELLO_BOARD ?? null };
}

// Sets keys in the .env, keeping its other lines (the CLI reads the same file).
export async function saveConfig(values) {
  const path = configPath();
  const current = await readTextFile(path);
  const pending = { ...values };
  const lines = (current ?? "").split(/\r?\n/).map((line) => {
    const key = line.split("=")[0].trim();
    if (!(key in pending)) return line;
    const v = pending[key];
    delete pending[key];
    return `${key}=${v}`;
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const [k, v] of Object.entries(pending)) lines.push(`${k}=${v}`);
  await writeTextFile(path, lines.join("\n") + "\n", current);
}

export const isApiKey = (s) => /^[0-9a-f]{32}$/i.test(s);

export const authorizeUrl = (apiKey) =>
  "https://trello.com/1/authorize?expiration=never&name=Herdr%20Trello&scope=read,write&response_type=token&key="
  + encodeURIComponent(apiKey);

function query(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

export class Trello {
  constructor({ apiKey, token }) {
    this.apiKey = apiKey;
    this.token = token;
  }

  async request(method, path, params = {}) {
    const url = `${BASE}${path}?${query({ ...params, key: this.apiKey, token: this.token })}`;
    const res = await fetch(url, { method, headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) throw new Error(`Trello ${res.status}: ${text.trim() || "error"}`);
    return text ? JSON.parse(text) : null;
  }

  me() { return this.request("GET", "/members/me", { fields: "fullName,username" }); }

  boards() { return this.request("GET", "/members/me/boards", { filter: "open", fields: "name,shortLink,url" }); }

  board(ref) { return this.request("GET", `/boards/${ref}`, { fields: "name,shortLink,url" }); }

  lists(boardId) { return this.request("GET", `/boards/${boardId}/lists`, { filter: "open", fields: "name,pos" }); }

  cards(boardId) {
    return this.request("GET", `/boards/${boardId}/cards`, {
      filter: "open",
      fields: "name,idList,due,dueComplete,labels,shortLink,url,pos,badges",
      members: true,
      member_fields: "fullName,username,initials",
    });
  }

  card(id) {
    return this.request("GET", `/cards/${id}`, {
      fields: "name,desc,idList,idBoard,due,dueComplete,labels,shortLink,url",
      list: true,
      list_fields: "name",
      members: true,
      member_fields: "fullName,username,initials",
      checklists: "all",
      checklist_fields: "name",
      actions: "commentCard",
      actions_limit: 50,
      attachments: true,
      attachment_fields: "name,url,mimeType,isUpload",
    });
  }

  // Uploaded attachments only download with the OAuth header (the plain URL answers 401).
  // fetch here gives text only, so curl writes the bytes.
  async download(url, path) {
    const auth = `Authorization: OAuth oauth_consumer_key="${this.apiKey}", oauth_token="${this.token}"`;
    const r = await exec("curl", ["-sSL", "--fail", "--create-dirs", "-o", path, "-H", auth, url], { timeout: 120000 });
    if (r.code !== 0) throw new Error(`Download failed: ${(r.stderr || "").trim() || r.code}`);
  }

  update(id, fields) { return this.request("PUT", `/cards/${id}`, fields); }
  comment(id, text) { return this.request("POST", `/cards/${id}/actions/comments`, { text }); }
  create(listId, name) { return this.request("POST", "/cards", { idList: listId, name, pos: "bottom" }); }
  setCheckItem(cardId, itemId, complete) {
    return this.request("PUT", `/cards/${cardId}/checkItem/${itemId}`, { state: complete ? "complete" : "incomplete" });
  }
}

// Trello's label colors (the _light/_dark variants fall back to the base color).
const LABEL_COLORS = {
  green: "#4bce97", yellow: "#e2b203", orange: "#faa53d", red: "#f87462", purple: "#9f8fef",
  blue: "#579dff", sky: "#6cc3e0", lime: "#94c748", pink: "#e774bb", black: "#8590a2",
};
export const labelColor = (color) => LABEL_COLORS[(color ?? "").split("_")[0]] ?? "#8590a2";

export const isImage = (att) => /^image\//.test(att.mimeType ?? "") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(att.name ?? "");
