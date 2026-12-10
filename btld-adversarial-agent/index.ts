/* Generated with:

Build a tiny typescript proof of concept: https://github.com/earendil-works/pi/tree/main/packages/tui

My usecases is for the output (no input) of a bunch of orchestrated ai agents

I want:
- an updating task list, with ora style loading, like https://github.com/listr2/listr2
- some Tasks have a stream of ai output, we show the last few lines (Expand While Running, Collapse When Done)
- show a bottom bar that contains the total ai spent (TuiMainScreen)

Usecases:
- Show the output of an agent that ask questions and show another agent with more access answer those
- Show an agent estimate its own progress
- Show file globs the agent could potentially access - show it reading or writing individual files
*/

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { styleText } from 'node:util';
import {
  Box,
  Container,
  Loader,
  ProcessTerminal,
  Spacer,
  Text,
  TuiMainScreen,
  matchesKey,
} from '@earendil-works/pi-tui';

export interface TaskSpec {
  title: string;
  agent?: string;
  access?: string;
  scope?: string[];
}

export interface Task {
  start(note?: string): Task;
  stream(chunk: string): Task;
  progress(ratio: number, note?: string): Task;
  read(file: string): Task;
  write(file: string): Task;
  spend(usd: number): Task;
  ask(spec: { to: string; question: string; access?: string }): Task & { answer(text: string): void };
  complete(summary?: string): Task;
  fail(reason?: string): Task;
}

type FileOp = { op: 'R' | 'W'; file: string };
type Ctx = { tui: TuiMainScreen; streamLines: number; loaders: Set<Loader>; addSpend: (usd: number) => void };

// --- Pure formatters ---

const dim = (s: string) => styleText('dim', s);

function fmtLabel({ title, agent, access }: TaskSpec, detail = '') {
  const who = agent ? `${styleText('blue', `[${agent}]`)} ` : '';
  const tag = access ? dim(` (${access})`) : '';
  return `${who}${title}${tag}${detail ? dim(` — ${detail}`) : ''}`;
}

function fmtProgress(ratio: number, note = '') {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * 10);
  const bar = styleText('cyan', '█'.repeat(filled)) + dim('░'.repeat(10 - filled));
  return `${bar} ~${Math.round(clamped * 100)}%${note ? dim(` · ${note}`) : ''}`;
}

function fmtFileDigest(files: FileOp[]) {
  if (!files.length) return '';
  const reads = new Set(files.filter((f) => f.op === 'R').map((f) => f.file)).size;
  const writes = [...new Set(files.filter((f) => f.op === 'W').map((f) => f.file))];
  return [reads && `${reads}R`, writes.length && `${writes.length}W (${writes.join(', ')})`]
    .filter(Boolean)
    .join(' / ');
}

function fmtBody(s: { progress: string; scope?: string[]; files: FileOp[]; stream: string; streamLines: number }) {
  const lines: string[] = [];
  if (s.progress) lines.push(s.progress);
  if (s.scope?.length) lines.push(dim(`scope: ${s.scope.join(', ')}`));
  for (const { op, file } of s.files.slice(-4)) {
    lines.push(`${op === 'W' ? styleText('yellow', 'W') : styleText('cyan', 'R')} ${dim(file)}`);
  }
  if (s.stream) {
    for (const line of s.stream.trimEnd().split('\n').slice(-s.streamLines)) lines.push(dim(`│ ${line}`));
  }
  return lines.join('\n');
}

// --- Task & Dashboard ---

function createTask(ctx: Ctx, parent: Container | Box, spec: TaskSpec): Task {
  const root = new Container();
  const header = new Container();
  const body = new Box(2, 0);
  const bodyText = new Text('', 0, 0);
  const children = new Box(2, 0);
  body.addChild(bodyText);
  root.addChild(header);
  root.addChild(children);
  parent.addChild(root);

  let loader: Loader | null = null;
  let status: 'pending' | 'running' | 'waiting' | 'done' | 'failed' = 'pending';
  let note = '';
  let progress = '';
  let stream = '';
  let openAsks = 0;
  const files: FileOp[] = [];

  const stopLoader = () => {
    if (!loader) return;
    loader.stop();
    ctx.loaders.delete(loader);
    loader = null;
  };

  const setHeader = (icon: string, detail = '') => {
    stopLoader();
    header.clear();
    header.addChild(new Text(`${icon} ${fmtLabel(spec, detail)}`, 1, 0));
  };

  const setExpanded = (on: boolean) => {
    root.clear();
    root.addChild(header);
    if (on) root.addChild(body);
    root.addChild(children);
  };

  const renderBody = () => {
    bodyText.setText(fmtBody({ progress, scope: spec.scope, files, stream, streamLines: ctx.streamLines }));
    ctx.tui.requestRender();
  };

  const recordFile = (op: 'R' | 'W', file: string) => {
    files.push({ op, file });
    renderBody();
    return task;
  };

  setHeader(dim('○'));

  const task: Task = {
    start(nextNote = '') {
      stopLoader();
      status = 'running';
      note = nextNote;
      loader = new Loader(
        ctx.tui,
        (s) => styleText('cyan', s),
        (s) => s,
        fmtLabel(spec, note),
      );
      ctx.loaders.add(loader);
      header.clear();
      header.addChild(loader);
      setExpanded(true);
      renderBody();
      return task;
    },
    stream(chunk) {
      stream += chunk;
      renderBody();
      return task;
    },
    progress(ratio, nextNote) {
      progress = fmtProgress(ratio, nextNote);
      renderBody();
      return task;
    },
    read: (file) => recordFile('R', file),
    write: (file) => recordFile('W', file),
    spend(usd) {
      ctx.addSpend(usd);
      return task;
    },
    ask({ to, question, access }) {
      openAsks++;
      if (status === 'running') status = 'waiting';
      setHeader(styleText('yellow', '◐'), `waiting on ${to}`);
      ctx.tui.requestRender();

      const qa = createTask(ctx, children, { title: question, agent: to, access }).start();
      let answered = false;
      return Object.assign(qa, {
        answer(text: string) {
          if (answered) return;
          answered = true;
          qa.complete(`A: ${text}`);
          if (--openAsks === 0 && status === 'waiting') task.start(note);
        },
      });
    },
    complete(summary = '') {
      status = 'done';
      setHeader(styleText('green', '✔'), [summary, fmtFileDigest(files)].filter(Boolean).join(' · '));
      setExpanded(false);
      ctx.tui.requestRender();
      return task;
    },
    fail(reason = '') {
      status = 'failed';
      setHeader(styleText('red', '✖'), reason);
      setExpanded(false);
      ctx.tui.requestRender();
      return task;
    },
  };

  return task;
}

export function createDashboard({ streamLines = 4 } = {}) {
  const tui = new TuiMainScreen(new ProcessTerminal());
  const tasksRoot = new Container();
  const spendText = new Text('', 0, 0);
  const spendBar = new Box(1, 0, (s) => styleText(['bgBlack', 'white'], s));
  spendBar.addChild(spendText);

  tui.addChild(tasksRoot);
  tui.addChild(new Spacer(1));
  tui.addChild(spendBar);

  let totalUsd = 0;
  const loaders = new Set<Loader>();
  let unlisten: (() => void) | undefined;

  const addSpend = (usd: number) => {
    totalUsd += usd;
    spendText.setText(`${styleText('bold', 'AI Spend:')} ${styleText('green', `$${totalUsd.toFixed(4)}`)}`);
    tui.requestRender();
  };
  addSpend(0);

  const teardown = () => {
    for (const l of loaders) l.stop();
    loaders.clear();
    unlisten?.();
    tui.stop();
  };

  unlisten = tui.addInputListener((data) => {
    if (matchesKey(data, 'ctrl+c')) {
      teardown();
      process.exit(130);
    }
  });

  const ctx: Ctx = { tui, streamLines, loaders, addSpend };

  return {
    start: () => tui.start(),
    task: (spec: TaskSpec) => createTask(ctx, tasksRoot, spec),
    addSpend,
    async stop() {
      tui.requestRender();
      await new Promise<void>((r) => setImmediate(r));
      teardown();
    },
  };
}

// --- Minimal usage example ---

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const ui = createDashboard({ streamLines: 3 });
  ui.start();

  const t1 = ui.task({ title: 'Patch JWT rotation', agent: 'Patch', scope: ['src/auth/**/*.ts'] }).start();
  t1.read('src/auth/jwt.ts').stream('Hardcoded TTL found.\nNeed staging Vault role.\n').spend(0.0021);
  await wait(1200);

  const qa = t1.ask({ to: 'Security', access: 'vault-ro', question: 'Which Vault role for staging JWKS?' });
  qa.stream('Querying policy store...\nMatched staging-jwks-ro (15m).\n').spend(0.0045);
  await wait(1200);
  qa.answer('staging-jwks-ro (15m)');

  t1.write('src/auth/jwt.ts').stream('Patched loader & tests.\n').spend(0.0018);
  await wait(1000);
  t1.complete('Bound staging-jwks-ro');

  const t2 = ui.task({ title: 'Migrate sessions', agent: 'Refactor', scope: ['src/mw/*.ts'] }).start();
  t2.progress(0.5, '2/4 handlers').write('src/mw/session.ts').spend(0.0014);
  await wait(1200);
  t2.progress(0.35, 'found WS handler').read('src/mw/ws.ts').spend(0.0012);
  await wait(1200);
  t2.complete('Migrated 5 handlers');
  await wait(200);
  await ui.stop();
}
