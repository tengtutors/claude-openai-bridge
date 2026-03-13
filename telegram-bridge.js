#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

loadDotEnv(path.resolve(__dirname, '.env'));

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_ALLOWED_USER_ID = process.env.TELEGRAM_ALLOWED_USER_ID || '';
const TELEGRAM_API_BASE = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
const POLL_TIMEOUT_SECONDS = clampInt(process.env.TELEGRAM_POLL_TIMEOUT, 30, 1, 50);
const OUTPUT_FLUSH_MS = clampInt(process.env.OUTPUT_FLUSH_MS, 1200, 250, 10_000);
const TELEGRAM_RESET_WEBHOOK_ON_START =
  (process.env.TELEGRAM_RESET_WEBHOOK_ON_START || 'true').toLowerCase() !== 'false';
const AUTO_APPROVE_SAFE_PROMPTS =
  (process.env.AUTO_APPROVE_SAFE_PROMPTS || 'true').toLowerCase() !== 'false';

const REPO_ALIASES = parseRepoAliases(process.env.REPO_ALIASES || '');

const ADAPTERS = {
  codex: createAdapterConfig('CODEX', 'codex'),
  claude: createAdapterConfig('CLAUDE', 'claude'),
};

const sessions = new Map();

if (!TELEGRAM_BOT_TOKEN) {
  console.error('Missing TELEGRAM_BOT_TOKEN in .env');
  process.exit(1);
}

if (!TELEGRAM_ALLOWED_USER_ID) {
  console.error('Missing TELEGRAM_ALLOWED_USER_ID in .env');
  process.exit(1);
}

async function main() {
  console.log('[bridge] starting Telegram bridge');
  console.log(`[bridge] repos: ${Object.keys(REPO_ALIASES).join(', ') || '(none configured)'}`);

  if (TELEGRAM_RESET_WEBHOOK_ON_START) {
    await resetWebhookIfNeeded();
  }

  let offset = 0;

  while (true) {
    try {
      const updates = await telegram('getUpdates', {
        offset,
        timeout: POLL_TIMEOUT_SECONDS,
        allowed_updates: ['message'],
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        await handleUpdate(update);
      }
    } catch (error) {
      if (error.message.includes('Telegram HTTP 409')) {
        console.error(
          '[bridge] polling error: Telegram returned 409 conflict. Another poller may be running, or a webhook is still set.'
        );
      } else {
        console.error('[bridge] polling error:', error.message);
      }
      await delay(2000);
    }
  }
}

async function resetWebhookIfNeeded() {
  try {
    const info = await telegram('getWebhookInfo', {});
    if (info && info.url) {
      console.log(`[bridge] clearing existing Telegram webhook: ${info.url}`);
      await telegram('deleteWebhook', {
        drop_pending_updates: false,
      });
    }
  } catch (error) {
    console.error('[bridge] could not inspect/reset webhook:', error.message);
  }
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message || !message.chat || !message.from) return;

  const userId = String(message.from.id);
  if (userId !== TELEGRAM_ALLOWED_USER_ID) {
    await sendMessage(message.chat.id, 'Access denied.');
    return;
  }

  const text = (message.text || '').trim();
  if (!text) return;

  const session = getSession(message.chat.id);

  if (text.startsWith('/')) {
    await handleCommand(session, text);
    return;
  }

  if (session.awaitingApproval && matchesApproval(text)) {
    await approvePendingTask(session);
    return;
  }

  if (session.awaitingApproval && matchesDenial(text)) {
    await denyPendingTask(session);
    return;
  }

  if (session.activeRun && canReplyToProcess(session.activeRun)) {
    writeToProcess(session, text);
    await sendMessage(session.chatId, `Sent input to ${session.activeTool}.`);
    return;
  }

  const parsed = parseNaturalMessage(text, session.activeTool);
  if (parsed.tool !== session.activeTool) {
    session.activeTool = parsed.tool;
    await sendMessage(session.chatId, `Switched to ${parsed.tool}.`);
  }

  await submitPrompt(session, parsed.prompt);
}

async function handleCommand(session, text) {
  const [command, ...rest] = text.split(' ');
  const argText = rest.join(' ').trim();

  switch (command.toLowerCase()) {
    case '/start':
    case '/help':
      await sendMessage(
        session.chatId,
        [
          'Phone bridge commands:',
          '/use codex|claude',
          '/repo <alias>',
          '/ask <prompt>',
          '/run <prompt>',
          '/status',
          '/reply <text>',
          '/approve',
          '/deny',
          '/stop',
          '',
          'Plain text runs directly when it looks safe.',
          'Start a message with "codex " or "claude " to switch naturally.',
        ].join('\n')
      );
      return;

    case '/use':
      await handleUse(session, argText);
      return;

    case '/repo':
      await handleRepo(session, argText);
      return;

    case '/ask':
      if (!argText) {
        await sendMessage(session.chatId, 'Usage: /ask <prompt>');
        return;
      }
      await submitPrompt(session, argText);
      return;

    case '/run':
      if (!argText) {
        await sendMessage(session.chatId, 'Usage: /run <prompt>');
        return;
      }
      await forceRunPrompt(session, argText);
      return;

    case '/reply':
      if (!argText) {
        await sendMessage(session.chatId, 'Usage: /reply <text>');
        return;
      }
      if (!session.activeRun || !canReplyToProcess(session.activeRun)) {
        await sendMessage(session.chatId, 'No interactive process is waiting for input.');
        return;
      }
      writeToProcess(session, argText);
      await sendMessage(session.chatId, `Sent input to ${session.activeTool}.`);
      return;

    case '/approve':
      await approvePendingTask(session);
      return;

    case '/deny':
      await denyPendingTask(session);
      return;

    case '/status':
      await sendMessage(session.chatId, formatStatus(session));
      return;

    case '/stop':
      await stopActiveRun(session);
      return;

    default:
      await sendMessage(session.chatId, 'Unknown command. Use /help.');
  }
}

async function handleUse(session, toolName) {
  const normalized = toolName.trim().toLowerCase();
  if (!ADAPTERS[normalized]) {
    await sendMessage(session.chatId, 'Choose /use codex or /use claude');
    return;
  }

  session.activeTool = normalized;
  await sendMessage(session.chatId, `Active tool set to ${normalized}.`);
}

async function handleRepo(session, alias) {
  const repo = REPO_ALIASES[alias.trim()];
  if (!repo) {
    const available = Object.keys(REPO_ALIASES);
    await sendMessage(
      session.chatId,
      available.length
        ? `Unknown repo alias. Available: ${available.join(', ')}`
        : 'No repos configured yet. Set REPO_ALIASES in .env.'
    );
    return;
  }

  session.cwd = repo;
  await sendMessage(session.chatId, `Repo set to ${alias.trim()} -> ${repo}`);
}

async function queueTaskForApproval(session, prompt) {
  if (!session.cwd) {
    await sendMessage(session.chatId, 'Choose a repo first with /repo <alias>.');
    return;
  }

  if (session.activeRun) {
    await sendMessage(session.chatId, 'A run is already active. Use /stop or /reply first.');
    return;
  }

  session.awaitingApproval = {
    tool: session.activeTool,
    prompt,
    createdAt: Date.now(),
  };

  await sendMessage(
    session.chatId,
    [
      `Queued for ${session.activeTool} in ${path.basename(session.cwd)}.`,
      '',
      truncate(prompt, 600),
      '',
      'Reply /approve to run or /deny to cancel.',
    ].join('\n')
  );
}

async function submitPrompt(session, prompt) {
  if (!session.cwd) {
    await sendMessage(session.chatId, 'Choose a repo first with /repo <alias>.');
    return;
  }

  if (session.activeRun) {
    await sendMessage(session.chatId, 'A run is already active. Use /stop or /reply first.');
    return;
  }

  const normalizedPrompt = prompt.trim();
  if (!normalizedPrompt) {
    await sendMessage(session.chatId, 'Please send a prompt.');
    return;
  }

  if (AUTO_APPROVE_SAFE_PROMPTS && isSafePrompt(normalizedPrompt)) {
    await launchTask(session, session.activeTool, normalizedPrompt, { announceMode: 'natural' });
    return;
  }

  await queueTaskForApproval(session, normalizedPrompt);
}

async function forceRunPrompt(session, prompt) {
  if (!session.cwd) {
    await sendMessage(session.chatId, 'Choose a repo first with /repo <alias>.');
    return;
  }

  if (session.activeRun) {
    await sendMessage(session.chatId, 'A run is already active. Use /stop or /reply first.');
    return;
  }

  const normalizedPrompt = prompt.trim();
  if (!normalizedPrompt) {
    await sendMessage(session.chatId, 'Please send a prompt.');
    return;
  }

  await launchTask(session, session.activeTool, normalizedPrompt, { announceMode: 'forced' });
}

async function approvePendingTask(session) {
  if (!session.awaitingApproval) {
    await sendMessage(session.chatId, 'Nothing is waiting for approval.');
    return;
  }

  const pending = session.awaitingApproval;
  session.awaitingApproval = null;
  await launchTask(session, pending.tool, pending.prompt);
}

async function denyPendingTask(session) {
  if (!session.awaitingApproval) {
    await sendMessage(session.chatId, 'Nothing is waiting for approval.');
    return;
  }

  session.awaitingApproval = null;
  await sendMessage(session.chatId, 'Canceled pending task.');
}

async function launchTask(session, toolName, prompt, options = {}) {
  const adapter = ADAPTERS[toolName];
  if (!adapter.command) {
    await sendMessage(session.chatId, `Adapter ${toolName} is not configured in .env.`);
    return;
  }

  const args = buildArgs(adapter.args, {
    cwd: session.cwd,
    prompt,
  });

  const child = spawn(adapter.command, args, {
    cwd: session.cwd,
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const run = {
    toolName,
    prompt,
    child,
    buffer: [],
    flushTimer: null,
    startedAt: Date.now(),
    awaitingInput: false,
  };

  session.activeRun = run;

  child.stdout.on('data', (chunk) => {
    handleProcessOutput(session, chunk.toString(), false);
  });

  child.stderr.on('data', (chunk) => {
    handleProcessOutput(session, chunk.toString(), true);
  });

  child.on('error', async (error) => {
    clearRunFlush(run);
    session.activeRun = null;
    await sendMessage(session.chatId, `${toolName} failed to start: ${error.message}`);
  });

  child.on('close', async (code, signal) => {
    flushRunOutputNow(session);
    clearRunFlush(run);
    session.activeRun = null;
    await sendMessage(
      session.chatId,
      `${toolName} finished with ${signal ? `signal ${signal}` : `exit code ${code}`}.`
    );
  });

  if (adapter.promptMode === 'stdin') {
    child.stdin.write(prompt + '\n');
    if (adapter.closeStdinAfterPrompt) {
      child.stdin.end();
    }
  }

  const announceMode = options.announceMode || 'manual';
  const modeLabel =
    announceMode === 'natural'
      ? 'Running'
      : announceMode === 'forced'
        ? 'Running immediately'
        : 'Starting';

  await sendMessage(
    session.chatId,
    [
      `${modeLabel} ${toolName} in ${path.basename(session.cwd)}.`,
      `Command: ${adapter.command} ${args.join(' ')}`.trim(),
    ].join('\n')
  );
}

function handleProcessOutput(session, text, isError) {
  const run = session.activeRun;
  if (!run) return;

  const clean = sanitizeOutput(text, isError);
  if (!clean) return;

  run.buffer.push(clean);
  run.awaitingInput = /(?:continue|approve|confirm|yes\/no|\[y\/n\]|press enter)/i.test(clean);

  if (!run.flushTimer) {
    run.flushTimer = setTimeout(() => {
      flushRunOutputNow(session);
    }, OUTPUT_FLUSH_MS);
  }
}

function flushRunOutputNow(session) {
  const run = session.activeRun;
  if (!run || run.buffer.length === 0) return;

  const text = run.buffer.join('');
  run.buffer = [];
  clearRunFlush(run);

  const prefix = run.awaitingInput ? `${run.toolName} is waiting for input:\n` : '';
  void sendChunkedMessage(session.chatId, prefix + text);
}

function clearRunFlush(run) {
  if (run.flushTimer) {
    clearTimeout(run.flushTimer);
    run.flushTimer = null;
  }
}

function writeToProcess(session, text) {
  if (!session.activeRun) return;
  session.activeRun.child.stdin.write(text + '\n');
  session.activeRun.awaitingInput = false;
}

function canReplyToProcess(run) {
  return run && !run.child.killed;
}

async function stopActiveRun(session) {
  if (!session.activeRun) {
    await sendMessage(session.chatId, 'No active run.');
    return;
  }

  const run = session.activeRun;
  run.child.kill('SIGTERM');
  await sendMessage(session.chatId, `Stopping ${run.toolName}...`);
}

function getSession(chatId) {
  if (!sessions.has(chatId)) {
    sessions.set(chatId, {
      chatId,
      activeTool: 'codex',
      cwd: firstRepoPath(),
      awaitingApproval: null,
      activeRun: null,
    });
  }

  return sessions.get(chatId);
}

function firstRepoPath() {
  const first = Object.keys(REPO_ALIASES)[0];
  return first ? REPO_ALIASES[first] : '';
}

function formatStatus(session) {
  const parts = [
    `tool: ${session.activeTool}`,
    `repo: ${session.cwd || '(not set)'}`,
    `pending approval: ${session.awaitingApproval ? 'yes' : 'no'}`,
    `active run: ${session.activeRun ? session.activeRun.toolName : 'none'}`,
    `safe auto-run: ${AUTO_APPROVE_SAFE_PROMPTS ? 'on' : 'off'}`,
  ];

  if (session.activeRun) {
    parts.push(`running for: ${Math.round((Date.now() - session.activeRun.startedAt) / 1000)}s`);
  }

  return parts.join('\n');
}

function parseNaturalMessage(text, activeTool) {
  const trimmed = text.trim();
  const match = trimmed.match(/^(codex|claude)\s*[:,-]?\s+([\s\S]+)$/i);
  if (!match) {
    return { tool: activeTool, prompt: trimmed };
  }

  return {
    tool: match[1].toLowerCase(),
    prompt: match[2].trim(),
  };
}

function isSafePrompt(prompt) {
  const normalized = prompt.toLowerCase();
  const riskyPatterns = [
    /\b(edit|change|modify|update|rewrite|refactor|implement|create|delete|remove|rename|move)\b/,
    /\b(commit|push|merge|rebase|checkout|branch|cherry-pick)\b/,
    /\b(npm|pnpm|yarn|pip|brew|apt|install|uninstall|upgrade)\b/,
    /\b(run|execute|start|stop|restart)\s+(tests?|commands?|scripts?|server|build|deploy)/,
    /\b(shell|terminal|bash|zsh|command|script)\b/,
    /\b(fix|patch)\b.*\b(file|code|bug|test)\b/,
    /\b(write to|save to|apply changes|make changes)\b/,
    /\bgit\b/,
  ];

  return !riskyPatterns.some((pattern) => pattern.test(normalized));
}

function createAdapterConfig(prefix, fallbackCommand) {
  return {
    command: process.env[`${prefix}_COMMAND`] || fallbackCommand,
    args: splitArgs(process.env[`${prefix}_ARGS`] || ''),
    promptMode: (process.env[`${prefix}_PROMPT_MODE`] || 'argv').toLowerCase(),
    closeStdinAfterPrompt:
      (process.env[`${prefix}_CLOSE_STDIN_AFTER_PROMPT`] || 'false').toLowerCase() === 'true',
  };
}

function buildArgs(args, values) {
  return args.map((part) => replaceTemplate(part, values));
}

function replaceTemplate(text, values) {
  return text
    .replaceAll('{cwd}', values.cwd || '')
    .replaceAll('{prompt}', values.prompt || '');
}

function splitArgs(text) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|[^\s]+/g;
  let match;
  while ((match = re.exec(text))) {
    tokens.push(unescapeQuotes(match[1] ?? match[2] ?? match[0]));
  }
  return tokens;
}

function unescapeQuotes(text) {
  return text.replace(/\\(["'])/g, '$1');
}

function parseRepoAliases(input) {
  return input
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .reduce((acc, entry) => {
      const idx = entry.indexOf('=');
      if (idx <= 0) return acc;
      const alias = entry.slice(0, idx).trim();
      const repoPath = path.resolve(entry.slice(idx + 1).trim());
      if (alias && fs.existsSync(repoPath)) {
        acc[alias] = repoPath;
      }
      return acc;
    }, {});
}

function sanitizeOutput(text, isError) {
  const clean = text.replace(/\r/g, '').trim();
  if (!clean) return '';
  return `${isError ? '[stderr] ' : ''}${clean}\n`;
}

function truncate(text, maxLength) {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + '...';
}

function matchesApproval(text) {
  return /^\/approve$/i.test(text) || /^(yes|y)$/i.test(text);
}

function matchesDenial(text) {
  return /^\/deny$/i.test(text) || /^(no|n)$/i.test(text);
}

async function sendChunkedMessage(chatId, text) {
  const chunks = [];
  const maxSize = 3500;

  for (let start = 0; start < text.length; start += maxSize) {
    chunks.push(text.slice(start, start + maxSize));
  }

  for (const chunk of chunks) {
    await sendMessage(chatId, chunk);
  }
}

async function sendMessage(chatId, text) {
  await telegram('sendMessage', {
    chat_id: chatId,
    text,
  });
}

async function telegram(method, payload) {
  const response = await fetch(`${TELEGRAM_API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Telegram HTTP ${response.status}`);
  }

  const json = await response.json();
  if (!json.ok) {
    throw new Error(`Telegram API error: ${json.description || 'unknown error'}`);
  }

  return json.result;
}

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;

  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([\w.]+)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = stripQuotes(rawValue.trim());
  }
}

function stripQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function clampInt(value, fallback, min, max) {
  const num = Number.parseInt(value, 10);
  if (Number.isNaN(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error('[bridge] fatal:', error);
  process.exit(1);
});
