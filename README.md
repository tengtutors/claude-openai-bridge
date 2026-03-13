# Claude OpenAI Bridge

Claude OpenAI Bridge is a small local tool that lets you control OpenAI Codex and Claude Code from your phone through Telegram.

It runs on your Mac, talks to your Telegram bot, and launches the local `codex` and `claude` CLIs inside the repos you allow. The goal is simple: text your bot from your phone and have your coding agents work on your machine.

## What It Does

- Connects to Telegram using long polling, so you do not need a public webhook
- Restricts access to your own Telegram user ID
- Lets you switch between Codex and Claude Code from chat
- Supports repo aliases like `/repo visual-claw`
- Streams agent output back to Telegram
- Auto-runs safe prompts and asks for approval on riskier ones
- Includes double-click start and stop launchers for macOS

## Best For

- Running quick coding tasks from your phone
- Checking project status while away from your desk
- Sending prompts to Codex or Claude Code without remote desktop
- Keeping execution on your own Mac instead of a hosted bridge

## How It Works

```text
Telegram on your phone
  -> your Telegram bot
  -> Claude OpenAI Bridge on your Mac
  -> Codex CLI or Claude Code CLI
  -> results streamed back to Telegram
```

## Requirements

- macOS or another machine that stays on while you use it
- Node.js 18+
- Telegram bot token
- Your Telegram numeric user ID
- OpenAI Codex installed locally
- Claude Code installed locally

## Installation

1. Clone the repo.

```bash
git clone <repo-url>
cd claude-openai-bridge
```

2. Copy the example config.

```bash
cp .env.example .env
```

3. Edit `.env` and set:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ALLOWED_USER_ID`
- `REPO_ALIASES`
- `CODEX_COMMAND` and `CLAUDE_COMMAND` if your install paths differ

4. Start the bridge.

```bash
npm start
```

## Telegram Usage

Core commands:

- `/help`
- `/use codex`
- `/use claude`
- `/repo <alias>`
- `/ask <prompt>`
- `/run <prompt>`
- `/status`
- `/reply <text>`
- `/approve`
- `/deny`
- `/stop`

Natural chat behavior:

- Send a normal message and the bridge will run it directly if it looks safe
- Start a message with `codex ` or `claude ` to switch tools conversationally
- Risky prompts are held for approval

Examples:

```text
/repo visual-claw
codex explain this repository
claude review the current architecture
/run fix the failing test in auth
```

## macOS Launchers

This repo includes double-click launchers:

- `start-telegram-bridge.command`
- `stop-telegram-bridge.command`

You can place them on your Desktop and launch the bridge from Finder.

## Configuration Notes

`REPO_ALIASES` is a comma-separated list of allowed repos:

```env
REPO_ALIASES=visual-claw=/Users/teng/visual claw,my-app=/Users/teng/code/my-app
```

Prompt safety behavior:

- `AUTO_APPROVE_SAFE_PROMPTS=true` lets simple prompts run immediately
- Riskier prompts get queued for `/approve`

Telegram behavior:

- `TELEGRAM_RESET_WEBHOOK_ON_START=true` clears any old webhook so long polling works cleanly

## Security Notes

- Access is locked to one Telegram user ID
- Only repos you list in `REPO_ALIASES` can be targeted
- The bridge is designed to keep execution local on your machine
- You should still be careful with `/run` and any prompt that can modify files or run commands

## Current Limitations

- This version is best for non-interactive task execution, not full desktop app mirroring
- Codex and Claude Code output styles vary by CLI mode
- Multi-turn session continuity is lightweight rather than a true shared app conversation

## Project Description

Telegram remote-control bridge for OpenAI Codex and Claude Code running locally on your Mac, with safe-by-default prompt handling and one-click launchers.
