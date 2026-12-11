// Minimal Trello REST client (https://developer.atlassian.com/cloud/trello/rest/).
// Uses the global fetch of Node 18+, no dependencies.

const BASE = "https://api.trello.com/1";

export class TrelloError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export class Trello {
  constructor({ apiKey, token }) {
    this.apiKey = apiKey;
    this.token = token;
  }

  async request(method, path, params = {}) {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("token", this.token);

    const res = await fetch(url, { method, headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) {
      // Trello answers plain text errors ("invalid token", "board not found").
      throw new TrelloError(`Trello ${res.status}: ${text.trim() || res.statusText}`, res.status);
    }
    return text ? JSON.parse(text) : null;
  }

  get(path, params) { return this.request("GET", path, params); }
  post(path, params) { return this.request("POST", path, params); }
  put(path, params) { return this.request("PUT", path, params); }

  boards() {
    return this.get("/members/me/boards", { filter: "open", fields: "name,shortLink,url,desc" });
  }

  // Accepts a board id, its shortLink, its URL or (case-insensitive) its name.
  async resolveBoard(ref) {
    if (!ref) throw new TrelloError("No board given and TRELLO_BOARD is not set");
    const fromUrl = /trello\.com\/b\/([A-Za-z0-9]+)/.exec(ref);
    const key = fromUrl ? fromUrl[1] : ref;
    if (/^[0-9a-f]{24}$/i.test(key) || /^[A-Za-z0-9]{8}$/.test(key)) {
      try {
        return await this.get(`/boards/${key}`, { fields: "name,shortLink,url,desc" });
      } catch (e) {
        if (e.status !== 404 && e.status !== 400) throw e;
      }
    }
    const boards = await this.boards();
    const wanted = ref.toLowerCase();
    const match = boards.find((b) => b.name.toLowerCase() === wanted)
      ?? boards.find((b) => b.name.toLowerCase().includes(wanted));
    if (!match) throw new TrelloError(`Board not found: ${ref}`, 404);
    return match;
  }

  lists(boardId) {
    return this.get(`/boards/${boardId}/lists`, { filter: "open", fields: "name,pos" });
  }

  cards(boardId) {
    return this.get(`/boards/${boardId}/cards`, {
      filter: "open",
      fields: "name,idList,due,dueComplete,labels,idMembers,shortLink,url,pos,dateLastActivity",
      members: true,
      member_fields: "fullName,username",
    });
  }

  card(cardRef) {
    return this.get(`/cards/${cardRef}`, {
      fields: "name,desc,idList,idBoard,due,dueComplete,labels,shortLink,url,dateLastActivity",
      list: true,
      list_fields: "name",
      board: true,
      board_fields: "name,shortLink",
      members: true,
      member_fields: "fullName,username",
      checklists: "all",
      checklist_fields: "name",
      actions: "commentCard",
      actions_limit: 50,
      attachments: true,
      attachment_fields: "name,url",
    });
  }

  search(query, { boardId, limit = 20 } = {}) {
    return this.get("/search", {
      query,
      modelTypes: "cards",
      idBoards: boardId,
      cards_limit: limit,
      card_fields: "name,idList,idBoard,shortLink,url,due,labels",
      card_board: true,
      card_list: true,
    });
  }

  comment(cardRef, text) {
    return this.post(`/cards/${cardRef}/actions/comments`, { text });
  }

  moveCard(cardRef, listId) {
    return this.put(`/cards/${cardRef}`, { idList: listId });
  }

  createCard(listId, name, desc) {
    return this.post("/cards", { idList: listId, name, desc, pos: "bottom" });
  }

  updateCard(cardRef, fields) {
    return this.put(`/cards/${cardRef}`, fields);
  }

  setCheckItem(cardId, checkItemId, complete) {
    return this.put(`/cards/${cardId}/checkItem/${checkItemId}`, {
      state: complete ? "complete" : "incomplete",
    });
  }

  attachments(cardRef) {
    return this.get(`/cards/${cardRef}/attachments`, { fields: "name,url,mimeType,isUpload,bytes,date" });
  }

  // Uploaded files only download with the OAuth header (the plain URL answers 401).
  async download(url) {
    const res = await fetch(url, {
      headers: { Authorization: `OAuth oauth_consumer_key="${this.apiKey}", oauth_token="${this.token}"` },
    });
    if (!res.ok) throw new TrelloError(`Download failed (${res.status}): ${url}`, res.status);
    return Buffer.from(await res.arrayBuffer());
  }

  me() {
    return this.get("/members/me", { fields: "fullName,username" });
  }
}

// Card short reference: shortLink, id, or a card URL.
export function cardRef(ref) {
  const m = /trello\.com\/c\/([A-Za-z0-9]+)/.exec(ref);
  return m ? m[1] : ref;
}

export function findList(lists, ref) {
  const wanted = ref.toLowerCase();
  return lists.find((l) => l.id === ref)
    ?? lists.find((l) => l.name.toLowerCase() === wanted)
    ?? lists.find((l) => l.name.toLowerCase().includes(wanted));
}
