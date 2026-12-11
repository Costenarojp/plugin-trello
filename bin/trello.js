#!/usr/bin/env node
// trello: Trello from the command line, made for people and coding agents.
// Run `trello help` for the commands.

import { createInterface } from "node:readline/promises";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig, isApiKey, authorizeUrl, missingCredentialsMessage } from "../src/config.js";
import { Trello, TrelloError, cardRef, findList } from "../src/trello.js";
import { formatCard, formatCardLine, formatDue } from "../src/format.js";

const HELP = `trello: browse Trello boards, lists and cards

Usage: trello <command> [args] [--json]

Read:
  boards                         Boards you can see
  lists  [--board B]             Lists of a board
  cards  [--board B] [--list L]  Open cards, grouped by list
  card   <card>                  One card: description, checklists, comments
  attachments <card> [--dir D] [--all]
                                 Download the card's images (prints, screenshots)
                                 and print their local paths; --all: every file
  search <text> [--board B]      Search cards (Trello search syntax)

Write:
  comment <card> <text>          Add a comment to a card
  move    <card> <list>          Move a card to another list of its board
  create  <list> <name> [--board B] [--desc D]   Create a card

  login [--reset]                Set up credentials interactively
  config                         Show where credentials are read from

<card> is a card shortLink, id or URL. <list> is a list name (or part of
it) or id. B is a board id, shortLink, URL or name; it defaults to
TRELLO_BOARD. --json prints the raw data instead of text.`;

function parseArgs(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (name === "json" || name === "help") opts[name] = true;
      else if (next !== undefined) { opts[name] = next; i++; }
      else opts[name] = true;
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

function print(json, data, text) {
  if (json) console.log(JSON.stringify(data, null, 2));
  else console.log(text());
}

async function main() {
  const { args, opts } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = args;

  if (!command || command === "help" || opts.help) {
    console.log(HELP);
    return;
  }

  const config = loadConfig();

  if (command === "login") {
    await login(config, opts);
    return;
  }

  if (command === "config") {
    print(opts.json, {
      files: config.files,
      has_api_key: Boolean(config.apiKey),
      has_token: Boolean(config.token),
      default_board: config.defaultBoard ?? null,
    }, () => [
      "Config files (first match wins, after the environment):",
      ...config.files.map((f) => "  " + f),
      `API key: ${config.apiKey ? "set" : "missing"}`,
      `Token:   ${config.token ? "set" : "missing"}`,
      `Default board: ${config.defaultBoard ?? "(none)"}`,
    ].join("\n"));
    return;
  }

  if (!config.apiKey || !config.token) {
    console.error(missingCredentialsMessage(config.files));
    process.exitCode = 2;
    return;
  }

  const trello = new Trello(config);
  const board = () => trello.resolveBoard(opts.board ?? config.defaultBoard);

  switch (command) {
    case "boards": {
      const boards = await trello.boards();
      print(opts.json, boards, () => boards.map((b) => `${b.shortLink}  ${b.name}`).join("\n") || "(no boards)");
      break;
    }

    case "lists": {
      const b = await board();
      const lists = await trello.lists(b.id);
      print(opts.json, lists, () => [`# ${b.name}`, ...lists.map((l) => `${l.id}  ${l.name}`)].join("\n"));
      break;
    }

    case "cards": {
      const b = await board();
      const [lists, cards] = await Promise.all([trello.lists(b.id), trello.cards(b.id)]);
      let shown = lists;
      if (opts.list) {
        const l = findList(lists, opts.list);
        if (!l) throw new TrelloError(`List not found: ${opts.list}`);
        shown = [l];
      }
      const byList = shown.map((l) => ({
        ...l,
        cards: cards.filter((c) => c.idList === l.id).sort((x, y) => x.pos - y.pos),
      }));
      print(opts.json, { board: b, lists: byList }, () => {
        const out = [`# ${b.name}  (${b.url})`];
        for (const l of byList) {
          out.push("", `## ${l.name} (${l.cards.length})`);
          for (const c of l.cards) out.push(formatCardLine(c));
        }
        return out.join("\n");
      });
      break;
    }

    case "card": {
      if (!rest[0]) throw new TrelloError("Usage: trello card <card>");
      const c = await trello.card(cardRef(rest[0]));
      print(opts.json, c, () => formatCard(c));
      break;
    }

    case "attachments": {
      if (!rest[0]) throw new TrelloError("Usage: trello attachments <card> [--dir D] [--all]");
      const ref = cardRef(rest[0]);
      const c = await trello.card(ref);
      const dir = opts.dir ?? join(homedir(), ".cache", "herdr-trello", c.shortLink);
      mkdirSync(dir, { recursive: true });
      const out = [];
      for (const a of await trello.attachments(c.id)) {
        const isImage = /^image\//.test(a.mimeType ?? "") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(a.name);
        if (!a.isUpload) { out.push({ name: a.name, url: a.url, link: true }); continue; }
        if (!isImage && !opts.all) { out.push({ name: a.name, url: a.url, skipped: true }); continue; }
        const file = join(dir, `${a.id.slice(-6)}-${a.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")}`);
        if (!existsSync(file)) writeFileSync(file, await trello.download(a.url));
        out.push({ name: a.name, path: file, image: isImage });
      }
      print(opts.json, out, () => [
        `# ${c.name}`,
        ...out.map((a) => a.path ? `${a.image ? "image" : "file "}  ${a.path}`
          : a.link ? `link   ${a.url}  (${a.name})`
          : `skip   ${a.name}  (not an image; --all downloads it)`),
      ].join("\n") || "(no attachments)");
      break;
    }

    case "search": {
      const query = rest.join(" ");
      if (!query) throw new TrelloError("Usage: trello search <text>");
      const b = opts.board ? await board() : null;
      const r = await trello.search(query, { boardId: b?.id });
      print(opts.json, r.cards, () => r.cards.map((c) =>
        `${c.shortLink}  ${c.name}  [${c.board?.name ?? "?"} / ${c.list?.name ?? "?"}]${formatDue(c)}`,
      ).join("\n") || "(no cards)");
      break;
    }

    case "comment": {
      const [ref, ...words] = rest;
      if (!ref || !words.length) throw new TrelloError("Usage: trello comment <card> <text>");
      const r = await trello.comment(cardRef(ref), words.join(" "));
      print(opts.json, r, () => "Comment added.");
      break;
    }

    case "move": {
      const [ref, ...listWords] = rest;
      if (!ref || !listWords.length) throw new TrelloError("Usage: trello move <card> <list>");
      const c = await trello.card(cardRef(ref));
      const lists = await trello.lists(c.idBoard);
      const l = findList(lists, listWords.join(" "));
      if (!l) throw new TrelloError(`List not found: ${listWords.join(" ")}`);
      const r = await trello.moveCard(c.id, l.id);
      print(opts.json, r, () => `Moved "${c.name}" to "${l.name}".`);
      break;
    }

    case "create": {
      const [listRef, ...nameWords] = rest;
      if (!listRef || !nameWords.length) throw new TrelloError("Usage: trello create <list> <name>");
      const b = await board();
      const l = findList(await trello.lists(b.id), listRef);
      if (!l) throw new TrelloError(`List not found: ${listRef}`);
      const c = await trello.createCard(l.id, nameWords.join(" "), opts.desc);
      print(opts.json, c, () => `Created ${c.shortLink} "${c.name}" in "${l.name}": ${c.url}`);
      break;
    }

    default:
      throw new TrelloError(`Unknown command: ${command}\n\n${HELP}`);
  }
}

async function login(config, opts) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let apiKey = config.apiKey;
    if (!apiKey || opts.reset) {
      console.log('API key: https://trello.com/power-ups/admin -> your Power-Up -> "API key" tab.');
      apiKey = (await rl.question("API key: ")).trim();
      if (!isApiKey(apiKey)) throw new TrelloError("That is not an API key (32 hex characters).");
    }
    console.log("\nOpen this URL, click Allow and paste the token it shows:\n" + authorizeUrl(apiKey) + "\n");
    const token = (await rl.question("Token: ")).trim();
    const me = await new Trello({ apiKey, token }).me();
    const file = saveConfig({ TRELLO_API_KEY: apiKey, TRELLO_TOKEN: token });
    console.log(`Logged in as ${me.fullName} (@${me.username}). Saved to ${file}`);
  } finally {
    rl.close();
  }
}

main().catch((e) => {
  console.error(e instanceof TrelloError ? e.message : e.stack ?? String(e));
  process.exitCode = 1;
});
