---
name: trello
description: Read and update the team's Trello boards (boards, lists/columns, cards, comments) with the `trello` CLI. Use when the user mentions Trello, the board ("quadro"), a column or list ("coluna", "lista"), a card ("cartão"), or asks what to work on next.
---

# Trello

The `trello` CLI (from the herdr Trello plugin) talks to Trello with the
user's credentials. Every command prints readable text; add `--json` for
the raw data.

## Read

```bash
trello boards                          # boards you can see
trello cards                           # open cards of the default board, by list
trello cards --list "Doing"            # one list only
trello cards --board "Other board"     # another board (id, shortLink, URL or name)
trello card <card>                     # description, checklists, comments
trello attachments <card>              # download its images (prints) and print their paths
trello search "login bug"              # Trello search syntax
```

A "column" (coluna) on the board is a Trello list: `trello cards --list "<part of its name>"`.
The default board comes from TRELLO_BOARD (set by `trello login` or the .env); pass `--board` for others.

`<card>` is the card's shortLink (the 8-char code printed by `cards`), id
or URL.

## Write (only when the user asked for it)

```bash
trello comment <card> "Fixed in abc1234, ready for review"
trello move <card> "Done"
trello create "To Do" "Card title" --desc "Details"
```

## Workflow

1. When given a card, read it with `trello card <card>` before starting:
   the description, checklists and comments are the spec.
   If it has image attachments (screenshots, mockups of screens), run
   `trello attachments <card>` and open the printed image files: they are
   often the real spec. Attachment URLs need auth, so never fetch them directly.
2. Do not move, comment on or create cards unless the user asked you to.
3. If a command fails with "credentials not found", tell the user to run
   `trello config` and fill in the .env it points to; never ask for the
   token in the chat.
