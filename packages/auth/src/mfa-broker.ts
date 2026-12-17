import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Logger } from './types.js';

export interface CodePrompt {
  serviceName: string;
  account: string;
  /** How long to wait for a passcode before failing. */
  timeoutMs: number;
  /** Pre-check the "trust this browser" box. */
  trustDefault: boolean;
  /** Fire a desktop notification. */
  notify: boolean;
  logger?: Logger;
}

export interface CodeAnswer {
  code: string;
  trust: boolean;
  source: 'helper-page' | 'tty';
}

const runQuiet = (command: string, args: string[]): Promise<void> =>
  new Promise(resolve => execFile(command, args, () => resolve()));

async function notifyDesktop(title: string, message: string): Promise<void> {
  if (process.platform === 'darwin') {
    const script = `display notification "${message.replace(/"/g, '\\"')}" with title "${title.replace(/"/g, '\\"')}" sound name "Ping"`;
    await runQuiet('osascript', ['-e', script]);
  } else if (process.platform === 'linux') {
    await runQuiet('notify-send', ['-u', 'critical', title, message]);
  }
}

async function openBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  await runQuiet(command, args);
}

function helperHtml(nonce: string, prompt: CodePrompt): string {
  const checked = prompt.trustDefault ? ' checked' : '';
  return `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>SAP sign-in passcode</title>
<style>
 body{font:16px/1.5 -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f172a;color:#e2e8f0}
 .card{background:#1e293b;padding:32px;border-radius:16px;max-width:380px;width:100%;box-shadow:0 20px 50px #0008}
 h1{font-size:19px;margin:0 0 4px} .sub{color:#94a3b8;font-size:13px;margin:0 0 20px}
 input{width:100%;box-sizing:border-box;font:600 30px/1 ui-monospace,monospace;letter-spacing:.4em;text-align:center;
   padding:14px;border-radius:10px;border:1px solid #334155;background:#0f172a;color:#fff}
 button{margin-top:14px;width:100%;padding:13px;border:0;border-radius:10px;background:#0a6ed1;color:#fff;font:600 15px/1 system-ui;cursor:pointer}
 label{display:flex;gap:8px;align-items:center;margin-top:16px;font-size:13px;color:#94a3b8}
 .timer{font-size:12px;color:#64748b;text-align:center;margin-top:14px}
</style>
<div class=card>
 <h1>${prompt.serviceName} sign-in</h1>
 <p class=sub>Enter the 6-digit passcode for ${prompt.account}</p>
 <form method=POST action="/${nonce}/code">
  <input name=code inputmode=numeric autocomplete=one-time-code pattern="[0-9 ]*" maxlength=7 autofocus required>
  <label><input type=checkbox name=trust${checked}> Trust this browser</label>
  <button>Continue</button>
 </form>
 <div class=timer id=t></div>
</div>
<script>setInterval(()=>{t.textContent=30-new Date().getSeconds()%30+'s left in current passcode'},400)</script>`;
}

/**
 * Ask a human for a passcode without showing a browser window.
 *
 * A tiny loopback page (random port + nonce) is opened in the default browser
 * after a desktop notification; a TTY prompt is offered as well. The browser
 * performing the login stays headless the whole time.
 */
export async function promptForPasscode(prompt: CodePrompt): Promise<CodeAnswer> {
  const nonce = randomBytes(8).toString('hex');
  let resolveAnswer!: (answer: CodeAnswer) => void;
  let rejectAnswer!: (error: Error) => void;
  const answer = new Promise<CodeAnswer>((resolve, reject) => {
    resolveAnswer = resolve;
    rejectAnswer = reject;
  });

  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn();
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === `/${nonce}`) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(helperHtml(nonce, prompt));
      return;
    }
    if (url.pathname === `/${nonce}/code`) {
      let body = '';
      request.on('data', chunk => (body += chunk));
      request.on('end', () => {
        const form = new URLSearchParams(body);
        const code = (form.get('code') ?? '').replace(/\D/g, '');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<meta name=viewport content="width=device-width,initial-scale=1"><body style="font:16px system-ui;display:grid;place-items:center;min-height:100vh;background:#0f172a;color:#e2e8f0;text-align:center"><div><h1>Passcode submitted</h1><p style="color:#94a3b8;font-size:13px">You can close this tab.</p></div>');
        if (code.length >= 6) {
          settle(() => resolveAnswer({ code, trust: form.get('trust') === 'on', source: 'helper-page' }));
        }
      });
      return;
    }
    response.writeHead(404).end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const helperUrl = `http://127.0.0.1:${port}/${nonce}`;

  const closeServer = () => server.close();
  timer = setTimeout(() => {
    settle(() =>
      rejectAnswer(
        new Error(
          `No SAP passcode entered within ${Math.round(prompt.timeoutMs / 1000)}s. ` +
          `The passcode page is still reachable at ${helperUrl}`
        )
      )
    );
  }, prompt.timeoutMs);
  timer.unref?.();

  prompt.logger?.warn(`Waiting for SAP passcode: ${helperUrl}`);
  if (prompt.notify) await notifyDesktop('SAP MFA required', 'Open the passcode page to finish the sign-in');
  await openBrowser(helperUrl);

  // TTY fallback for CLI users: whatever arrives first wins.
  if (process.stdin.isTTY) {
    const readline = createInterface({ input: process.stdin, output: process.stderr });
    readline.question('SAP passcode: ', value => {
      const code = value.replace(/\D/g, '');
      readline.close();
      if (code.length >= 6) settle(() => resolveAnswer({ code, trust: prompt.trustDefault, source: 'tty' }));
    });
  }

  try {
    return await answer;
  } finally {
    closeServer();
  }
}
