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

export interface TaskHandle {
  start(note?: string): TaskHandle;
  stream(chunk: string): TaskHandle;
  progress(ratio: number, note?: string): TaskHandle;
  file(op: string, file: string): TaskHandle;
  addSpend(usd: number): TaskHandle;
  ask(toAgent: string, question: string, toAccess?: string): TaskHandle & { answer(text: string): TaskHandle };
  complete(summary?: string): TaskHandle;
  fail(reason?: string): TaskHandle;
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
  const activeLoaders = new Set<Loader>();
  let unlisten: (() => void) | undefined;

  const updateSpend = () => {
    spendText.setText(`${styleText('bold', 'AI Spend:')} ${styleText('green', `$${totalUsd.toFixed(4)}`)}`);
    tui.requestRender();
  };
  updateSpend();

  const stopSync = () => {
    for (const l of activeLoaders) l.stop();
    activeLoaders.clear();
    unlisten?.();
    tui.stop();
  };

  unlisten = tui.addInputListener((data) => {
    if (matchesKey(data, 'ctrl+c')) {
      stopSync();
      process.exit(130);
    }
  });

  const addSpend = (usd: number) => {
    totalUsd += usd;
    updateSpend();
  };

  function makeTask(
    parent: Container | Box,
    {
      title,
      agent = '',
      access = '',
      scope = [],
    }: { title: string; agent?: string; access?: string; scope?: string[] },
  ): TaskHandle {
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
    let status = 'pending';
    let progressLine = '';
    let streamBuf = '';
    const fileOps: { op: 'R' | 'W'; file: string }[] = [];

    const stopLoader = () => {
      if (!loader) return;
      loader.stop();
      activeLoaders.delete(loader);
      loader = null;
    };

    const label = (extra = '') => {
      const who = agent ? `${styleText('blue', `[${agent}]`)} ` : '';
      const tag = access ? styleText('dim', ` (${access})`) : '';
      return `${who}${title}${tag}${extra ? styleText('dim', ` — ${extra}`) : ''}`;
    };

    const setStaticHeader = (icon: string, extra = '') => {
      stopLoader();
      header.clear();
      header.addChild(new Text(`${icon} ${label(extra)}`, 1, 0));
    };

    const setExpanded = (on: boolean) => {
      root.clear();
      root.addChild(header);
      if (on) root.addChild(body);
      root.addChild(children);
    };

    const syncBody = () => {
      const lines = [];
      if (progressLine) lines.push(progressLine);
      if (scope.length) lines.push(styleText('dim', `scope: ${scope.join(', ')}`));
      for (const { op, file } of fileOps.slice(-4)) {
        lines.push(`${op === 'W' ? styleText('yellow', 'W') : styleText('cyan', 'R')} ${styleText('dim', file)}`);
      }
      if (streamBuf) {
        for (const line of streamBuf.trimEnd().split('\n').slice(-streamLines)) {
          lines.push(styleText('dim', `│ ${line}`));
        }
      }
      bodyText.setText(lines.join('\n'));
      tui.requestRender();
    };

    const fileDigest = () => {
      if (!fileOps.length) return '';
      const r = new Set(fileOps.filter((f) => f.op === 'R').map((f) => f.file)).size;
      const w = [...new Set(fileOps.filter((f) => f.op === 'W').map((f) => f.file))];
      return [r && `${r}R`, w.length && `${w.length}W (${w.join(', ')})`].filter(Boolean).join(' / ');
    };

    setStaticHeader(styleText('dim', '○'));

    const handle: TaskHandle = {
      start(note = '') {
        stopLoader();
        status = 'running';
        loader = new Loader(
          tui,
          (s) => styleText('cyan', s),
          (s) => s,
          label(note),
        );
        activeLoaders.add(loader);
        header.clear();
        header.addChild(loader);
        setExpanded(true);
        syncBody();
        return handle;
      },
      stream(chunk) {
        streamBuf += chunk;
        syncBody();
        return handle;
      },
      progress(ratio, note = '') {
        const n = Math.round(Math.max(0, Math.min(1, ratio)) * 10);
        const bar = styleText('cyan', '█'.repeat(n)) + styleText('dim', '░'.repeat(10 - n));
        progressLine = `${bar} ~${Math.round(ratio * 100)}%${note ? styleText('dim', ` · ${note}`) : ''}`;
        syncBody();
        return handle;
      },
      file(op, file) {
        fileOps.push({ op: op.toUpperCase() === 'W' ? 'W' : 'R', file });
        syncBody();
        return handle;
      },
      addSpend(usd) {
        addSpend(usd);
        return handle;
      },
      ask(toAgent, question, toAccess = '') {
        setStaticHeader(styleText('yellow', '◐'), `waiting on ${toAgent}`);
        tui.requestRender();
        const qa = makeTask(children, { title: question, agent: toAgent, access: toAccess }).start();
        return {
          ...qa,
          answer(text) {
            qa.complete(`A: ${text}`);
            if (status === 'running') handle.start();
            return qa;
          },
        };
      },
      complete(summary = '') {
        status = 'done';
        setStaticHeader(styleText('green', '✔'), [summary, fileDigest()].filter(Boolean).join(' · '));
        setExpanded(false);
        tui.requestRender();
        return handle;
      },
      fail(reason = '') {
        status = 'failed';
        setStaticHeader(styleText('red', '✖'), reason);
        setExpanded(false);
        tui.requestRender();
        return handle;
      },
    };

    return handle;
  }

  return {
    start: () => tui.start(),
    addTask: (spec: Parameters<typeof makeTask>[1]) => makeTask(tasksRoot, spec),
    addSpend,
    async stop() {
      tui.requestRender();
      await new Promise<void>((r) => setImmediate(r));
      stopSync();
    },
  };
}

// --- Minimal usage example ---
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms + 3000));
  const ui = createDashboard({ streamLines: 3 });
  ui.start();

  // 1. File globs + live R/W + streaming + cross-agent Q&A handoff
  const t1 = ui.addTask({ title: 'Patch JWT rotation', agent: 'Patch', scope: ['src/auth/**/*.ts'] }).start();
  t1.file('R', 'src/auth/jwt.ts').stream('Hardcoded TTL found.\nNeed staging Vault role.\n').addSpend(0.0021);
  await wait(700);

  const qa = t1.ask('Security', 'Which Vault role for staging JWKS?', 'vault-ro');
  qa.stream('Querying policy store...\nMatched staging-jwks-ro (15m).\n').addSpend(0.0045);
  await wait(800);
  qa.answer('staging-jwks-ro (15m)');

  t1.file('W', 'src/auth/jwt.ts').stream('Patched loader & tests.\n').addSpend(0.0018);
  await wait(600);
  t1.complete('Bound staging-jwks-ro');

  // 2. Self-estimated progress (including downward revision)
  const t2 = ui.addTask({ title: 'Migrate sessions', agent: 'Refactor', scope: ['src/mw/*.ts'] }).start();
  t2.progress(0.5, '2/4 handlers').file('W', 'src/mw/session.ts').addSpend(0.0014);
  await wait(700);
  t2.progress(0.35, 'found WS handler').file('R', 'src/mw/ws.ts').addSpend(0.0012);
  await wait(700);
  t2.complete('Migrated 5 handlers');

  await ui.stop();
}
