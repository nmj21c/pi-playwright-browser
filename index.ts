/**
 * Playwright Browser Automation Extension
 *
 * Runs Playwright in a Microsoft Docker container (mcr.microsoft.com/playwright)
 * in headless mode. Provides browser automation tools for the LLM.
 *
 * Tools:
 *   browser_navigate   - Navigate to a URL
 *   browser_screenshot - Take a screenshot of the page
 *   browser_click      - Click an element by CSS selector
 *   browser_type       - Type text into an input element
 *   browser_select     - Select a dropdown option
 *   browser_evaluate   - Execute JavaScript in page context
 *   browser_content    - Get HTML source or text content
 *   browser_wait       - Wait for a selector or timeout
 *   browser_script     - Run arbitrary Playwright JavaScript
 *   browser_close      - Reset browser state
 *
 * Commands:
 *   /playwright status   - Show container status
 *   /playwright start    - Start container manually
 *   /playwright stop     - Stop container
 *   /playwright restart  - Restart container
 *   /playwright logs     - Show container logs
 *
 * Requirements: Docker must be installed and running.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const execAsync = promisify(execFile);

// ── Docker Configuration ───────────────────────────────────────────────────

const DOCKER_IMAGE = "mcr.microsoft.com/playwright:v1.50.0-jammy";
const CONTAINER_NAME = "pi-playwright";
const SHARED_VOLUME = "pi-playwright-shared";
const CONTAINER_SHARED = "/workspace/shared";

// ── State ──────────────────────────────────────────────────────────────────

let containerRunning = false;
let browserActive = false;
let sessionId = "";

// ── Docker Helpers ─────────────────────────────────────────────────────────

async function dockerExec(args: string[]): Promise<string> {
  const { stdout } = await execAsync("docker", args);
  return stdout;
}

async function dockerExecRaw(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execAsync("docker", args);
}

async function dockerExecInContainer(cmd: string): Promise<string> {
  const { stdout, stderr } = await execAsync("docker", ["exec", CONTAINER_NAME, "sh", "-c", cmd]);
  return stdout || stderr;
}

// ── Container Lifecycle ────────────────────────────────────────────────────

async function startContainer(): Promise<boolean> {
  // Check if already running
  try {
    const status = await dockerExec(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME]);
    if (status.trim() === "true") {
      containerRunning = true;
      return true;
    }
  } catch {
    // Container doesn't exist yet
  }

  // Clean up old container
  await execAsync("docker", ["stop", CONTAINER_NAME]).catch(() => {});
  await execAsync("docker", ["rm", CONTAINER_NAME]).catch(() => {});

  // Create shared volume
  await execAsync("docker", ["volume", "inspect", SHARED_VOLUME]).catch(async () => {
    await execAsync("docker", ["volume", "create", SHARED_VOLUME]);
  });

  // Start container
  const startResult = await execAsync("docker", [
    "run", "-d",
    "--name", CONTAINER_NAME,
    "--rm",
    "--cap-add=SYS_ADMIN",
    "--network=host",
    "-v", `${SHARED_VOLUME}:${CONTAINER_SHARED}`,
    DOCKER_IMAGE,
    "tail", "-f", "/dev/null",
  ]);

  // Extract playwright version from image tag and install matching version
  const match = DOCKER_IMAGE.match(/v(\d+\.\d+\.\d+)/);
  if (match) {
    const version = match[1];
    try {
      await execAsync("docker", [
        "exec", "-w", "/workspace", CONTAINER_NAME,
        "npm", "install", `playwright@${version}`,
      ]);
    } catch {
      // If exact version not available, try major.minor
      try {
        const [major, minor] = version.split(".");
        await execAsync("docker", [
          "exec", "-w", "/workspace", CONTAINER_NAME,
          "npm", "install", `playwright@${major}.${minor}`,
        ]);
      } catch {
        // Use whatever npm installs as latest
      }
    }
  }

  // Wait for container to be ready
  await new Promise((r) => setTimeout(r, 2000));

  try {
    const status = await dockerExec(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME]);
    if (status.trim() === "true") {
      containerRunning = true;
      return true;
    }
  } catch {
    // ignore
  }

  return false;
}

async function stopContainer(): Promise<void> {
  try {
    await execAsync("docker", ["stop", CONTAINER_NAME]);
  } catch {
    // ignore
  }
  containerRunning = false;
  browserActive = false;
}

// ── Script Execution ───────────────────────────────────────────────────────

function getSessionDir(): string {
  if (!sessionId) {
    sessionId = `sess_${Date.now()}`;
  }
  return join(CONTAINER_SHARED, sessionId);
}

function buildNavBlock(): string {
  return `
const _fs = require('fs');
const _urlPath = '${getSessionDir()}/url.txt';
if (_fs.existsSync(_urlPath)) {
  const _url = _fs.readFileSync(_urlPath, 'utf-8').trim();
  await page.goto(_url, { waitUntil: 'domcontentloaded', timeout: 30000 });
}`;
}

async function writeScriptToContainer(name: string, script: string): Promise<string> {
  const dir = getSessionDir();
  await dockerExecInContainer(`mkdir -p ${dir}`);

  // Use base64 encoding to safely write the script
  const encoded = Buffer.from(script).toString("base64");
  const scriptPath = join(dir, `${name}.js`); // CommonJS .js
  await dockerExecInContainer(`echo '${encoded}' | base64 -d > '${scriptPath}'`);
  return scriptPath;
}

async function executePlaywrightScript(userScript: string, label: string): Promise<unknown> {
  if (!containerRunning) {
    const ok = await startContainer();
    if (!ok) throw new Error("Failed to start Playwright Docker container. Ensure Docker is running.");
  }

  const resultPath = join(getSessionDir(), "result.json");

  // Wrap user script with boilerplate (CommonJS - .js extension)
  const wrapped = `
const { chromium } = require('playwright');
const _fs = require('fs');
const _dir = '${getSessionDir()}';
const _resultPath = '${resultPath}';

function _setResult(data) {
  _fs.writeFileSync(_resultPath, JSON.stringify({ ok: true, data }));
}

async function _main() {
  try {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
${buildNavBlock()}

    // User script (browser and page are available)
${userScript}

    await browser.close();
  } catch (err) {
    _fs.writeFileSync(_resultPath, JSON.stringify({ ok: false, error: err.message }));
  }
}

_main();
`;

  const scriptPath = await writeScriptToContainer(label, wrapped);

  // Execute
  // Use CommonJS (.js) since playwright in Docker uses npm (not ESM by default)
  // The wrapped script uses require() internally
  const { stdout, stderr } = await execAsync("docker", [
    "exec",
    "-w",
    "/workspace",
    CONTAINER_NAME,
    "node",
    scriptPath,
  ]);
  if (stderr && !stderr.includes("(Use `node --")) {
    // Log stderr but don't fail yet - result file is the source of truth
  }

  // Wait for result
  await new Promise((r) => setTimeout(r, 500));

  try {
    const raw = await dockerExecInContainer(`cat ${resultPath}`);
    return JSON.parse(raw);
  } catch (e: any) {
    return { ok: false, error: `No result produced. stderr: ${stderr ?? ""}` };
  }
}

async function saveUrl(url: string): Promise<void> {
  if (!containerRunning) return;
  const dir = getSessionDir();
  const encoded = Buffer.from(url).toString("base64");
  await dockerExecInContainer(`mkdir -p ${dir} && echo '${encoded}' | base64 -d > ${dir}/url.txt`);
}

async function readFileFromContainer(filename: string): Promise<string> {
  const filepath = join(getSessionDir(), filename);
  return dockerExecInContainer(`cat ${filepath}`);
}

// ── Extension Definition ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  pi.registerFlag("no-browser", {
    description: "Disable Playwright browser automation",
    type: "boolean",
    default: false,
  });

  // ── browser_navigate ──
  pi.registerTool({
    name: "browser_navigate",
    label: "Browser Navigate",
    description: "Navigate the headless browser to a URL",
    promptSnippet: "Navigate headless browser to a URL",
    parameters: Type.Object({
      url: Type.String({ description: "URL to navigate to (e.g., https://example.com)" }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Navigating to ${params.url}...` }] });
      const result = await executePlaywrightScript(
        `
await page.goto('${params.url.replace(/'/g, "\\'")}', { waitUntil: 'domcontentloaded', timeout: 30000 });
_setResult({ title: await page.title(), url: page.url() });
`,
        "navigate",
      );

      if ((result as any).ok) {
        const data = (result as any).data;
        await saveUrl(data.url || params.url);
        browserActive = true;
        return { content: [{ type: "text", text: `Navigated successfully.\n\nTitle: ${data.title}\nURL: ${data.url}` }] };
      }
      return { content: [{ type: "text", text: `Navigation failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_screenshot ──
  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser Screenshot",
    description: "Take a screenshot of the current page or a specific element",
    promptSnippet: "Take a screenshot (full page or element by selector)",
    parameters: Type.Object({
      selector: Type.Optional(Type.String({
        description: "CSS selector of element to screenshot. Omit for full page.",
      })),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "Taking screenshot..." }] });

      const screenshotCode = params.selector
        ? `const el = await page.locator('${params.selector.replace(/'/g, "\\'")}'.trim()).first(); await el.screenshot().then(b => b.toString('base64'))`
        : `await page.screenshot().then(b => b.toString('base64'))`;

      const result = await executePlaywrightScript(
        `
const b64 = ${screenshotCode};
_setResult({ format: 'base64', encoding: 'png', data: b64 });
`,
        "screenshot",
      );

      if ((result as any).ok) {
        const data = (result as any).data;
        return {
          content: [
            { type: "text", text: `Screenshot captured (${data.data?.length ?? 0} bytes base64).` },
            ...(data.data ? [{ type: "image", source: { type: "base64", mediaType: "image/png", data: data.data } }] : []),
          ],
        };
      }
      return { content: [{ type: "text", text: `Screenshot failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_click ──
  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description: "Click an element on the page by CSS selector",
    promptSnippet: "Click an element by CSS selector",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the element to click (e.g., '#submit-btn', 'button[type=submit]')" }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Clicking ${params.selector}...` }] });
      const result = await executePlaywrightScript(
        `
await page.locator('${params.selector.replace(/'/g, "\\'")}'.trim()).first().click();
await page.waitForLoadState('domcontentloaded');
_setResult({ title: await page.title(), url: page.url() });
`,
        "click",
      );

      if ((result as any).ok) {
        const data = (result as any).data;
        await saveUrl(data.url);
        return { content: [{ type: "text", text: `Clicked: ${params.selector}\n\nTitle: ${data.title}\nURL: ${data.url}` }] };
      }
      return { content: [{ type: "text", text: `Click failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_type ──
  pi.registerTool({
    name: "browser_type",
    label: "Browser Type",
    description: "Type text into an input element by CSS selector",
    promptSnippet: "Type text into an input element by CSS selector",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the input element" }),
      text: Type.String({ description: "Text to type into the element" }),
      clear: Type.Optional(Type.Boolean({ description: "Clear existing value before typing", default: false })),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Typing into ${params.selector}...` }] });
      const encoded = Buffer.from(params.text).toString("base64");
      const result = await executePlaywrightScript(
        `
const el = await page.locator('${params.selector.replace(/'/g, "\\'")}'.trim()).first();
${params.clear ? "await el.clear();" : ""}
const text = Buffer.from('${encoded}', 'base64').toString('utf-8');
await el.fill(text);
_setResult({ success: true, chars: text.length });
`,
        "type",
      );

      if ((result as any).ok) {
        return { content: [{ type: "text", text: `Typed ${params.clear ? "(cleared first) " : ""}into: ${params.selector} (${(result as any).data?.chars ?? 0} chars)` }] };
      }
      return { content: [{ type: "text", text: `Type failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_select ──
  pi.registerTool({
    name: "browser_select",
    label: "Browser Select",
    description: "Select an option in a <select> dropdown by value",
    promptSnippet: "Select dropdown option by CSS selector and value",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the <select> element" }),
      value: Type.String({ description: "The value attribute of the option to select" }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Selecting in ${params.selector}...` }] });
      const result = await executePlaywrightScript(
        `
await page.selectOption('${params.selector.replace(/'/g, "\\'")}'.trim(), '${params.value.replace(/'/g, "\\'")}');
_setResult({ success: true });
`,
        "select",
      );

      if ((result as any).ok) {
        return { content: [{ type: "text", text: `Selected '${params.value}' in: ${params.selector}` }] };
      }
      return { content: [{ type: "text", text: `Select failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_evaluate ──
  pi.registerTool({
    name: "browser_evaluate",
    label: "Browser Evaluate",
    description: "Execute JavaScript in the browser page context and return the result",
    promptSnippet: "Evaluate JavaScript expression in page context",
    parameters: Type.Object({
      expression: Type.String({
        description:
          "JavaScript expression to evaluate in the page. Has access to window, document, etc. " +
          "The expression is evaluated as-is in the browser context.",
      }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "Evaluating JavaScript..." }] });
      const encoded = Buffer.from(params.expression).toString("base64");
      const result = await executePlaywrightScript(
        `
const expr = Buffer.from('${encoded}', 'base64').toString('utf-8');
const value = await page.evaluate(expr);
_setResult({ value: JSON.stringify(value) });
`,
        "evaluate",
      );

      if ((result as any).ok) {
        return { content: [{ type: "text", text: `Result: ${(result as any).data?.value ?? "undefined"}` }] };
      }
      return { content: [{ type: "text", text: `Evaluation failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_content ──
  pi.registerTool({
    name: "browser_content",
    label: "Browser Content",
    description: "Get the HTML source or visible text of the current page",
    promptSnippet: "Get page HTML source or visible text content",
    parameters: Type.Object({
      type: Type.String({
        description: "'html' for full HTML source, 'text' for visible text",
        enum: ["html", "text"],
      }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Getting ${params.type} content...` }] });
      const outPath = join(getSessionDir(), `content_${params.type}.txt`);
      const result = await executePlaywrightScript(
        `
const content = ${params.type === "html" ? "await page.content()" : "await page.textContent('body')"};
require('fs').writeFileSync('${outPath}', content);
_setResult({ length: content.length });
`,
        "content",
      );

      if ((result as any).ok) {
        const content = await readFileFromContainer(`content_${params.type}.txt`);
        const display = content.length > 8000 ? content.slice(0, 8000) + "\n\n...(truncated)" : content;
        return {
          content: [{ type: "text", text: `${params.type.toUpperCase()} (${(result as any).data?.length ?? 0} chars):\n\n${display}` }],
        };
      }
      return { content: [{ type: "text", text: `Content retrieval failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_wait ──
  pi.registerTool({
    name: "browser_wait",
    label: "Browser Wait",
    description: "Wait for a CSS selector to appear or wait for a given number of milliseconds",
    promptSnippet: "Wait for a selector to appear or a timeout in ms",
    parameters: Type.Object({
      target: Type.String({
        description: "CSS selector to wait for, or milliseconds as a string (e.g., '2000')",
      }),
      mode: Type.Optional(Type.String({
        description: "'selector' to wait for element, 'timeout' to wait for ms",
        enum: ["selector", "timeout"],
        default: "selector",
      })),
    }),
    async execute(_id, params, _signal, onUpdate) {
      const msg = params.mode === "timeout" ? `Waiting ${params.target}ms...` : `Waiting for ${params.target}...`;
      onUpdate?.({ content: [{ type: "text", text: msg }] });

      if (params.mode === "timeout") {
        const ms = parseInt(params.target, 10);
        const result = await executePlaywrightScript(
          `
await new Promise(r => setTimeout(r, ${ms}));
_setResult({ waited: ${ms} });
`,
          "wait",
        );
        return (result as any).ok
          ? { content: [{ type: "text", text: `Waited ${ms}ms` }] }
          : { content: [{ type: "text", text: `Wait failed: ${(result as any).error}` }], isError: true };
      }

      const result = await executePlaywrightScript(
        `
await page.waitForSelector('${params.target.replace(/'/g, "\\'")}', { timeout: 30000 });
_setResult({ found: true });
`,
        "wait",
      );
      return (result as any).ok
        ? { content: [{ type: "text", text: `Selector found: ${params.target}` }] }
        : { content: [{ type: "text", text: `Wait failed: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_script ──
  pi.registerTool({
    name: "browser_script",
    label: "Browser Script",
    description:
      "Run arbitrary Playwright JavaScript for complex browser operations. " +
      "Use 'await page' and 'await browser' (already launched). " +
      "Call _setResult(data) to return data back.",
    promptSnippet:
      "Run arbitrary Playwright JS. page and browser are pre-launched. Call _setResult(data) to return.",
    parameters: Type.Object({
      script: Type.String({
        description:
          "Playwright JavaScript. page and browser are already launched. " +
          "Use _setResult(data) to return a result object. Example: " +
          "await page.goto('https://example.com'); _setResult({ title: await page.title() });",
      }),
    }),
    async execute(_id, params, _signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "Running custom Playwright script..." }] });
      const result = await executePlaywrightScript(params.script, "custom");
      if ((result as any).ok) {
        return {
          content: [{ type: "text", text: `Script result: ${JSON.stringify((result as any).data ?? "no data")}` }],
        };
      }
      return { content: [{ type: "text", text: `Script error: ${(result as any).error}` }], isError: true };
    },
  });

  // ── browser_close ──
  pi.registerTool({
    name: "browser_close",
    label: "Browser Close",
    description: "Reset the browser session state (clears saved URL)",
    promptSnippet: "Close browser session and reset state",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, onUpdate) {
      browserActive = false;
      sessionId = "";
      onUpdate?.({ content: [{ type: "text", text: "Browser session reset." }] });
      return { content: [{ type: "text", text: "Browser session reset." }] };
    },
  });

  // ── /playwright command ──
  pi.registerCommand("playwright", {
    description: "Manage Playwright Docker container (status, start, stop, restart, logs)",
    getArgumentCompletions: (prefix) => {
      const cmds = ["status", "start", "stop", "restart", "logs"];
      return cmds.filter((c) => c.startsWith(prefix)).map((c) => ({ value: c, label: c }));
    },
    handler: async (args, ctx) => {
      const cmd = args?.trim().toLowerCase() || "status";

      switch (cmd) {
        case "status": {
          try {
            const running = (await dockerExec(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME])).trim() === "true";
            ctx.ui.notify(
              [
                `Playwright Browser Extension`,
                `Container: ${CONTAINER_NAME}`,
                `Image: ${DOCKER_IMAGE}`,
                `Running: ${running}`,
                `Browser Active: ${browserActive}`,
              ].join("\n"),
              "info",
            );
          } catch {
            ctx.ui.notify("Container not found. Run /playwright start", "warning");
          }
          break;
        }
        case "start": {
          const ok = await startContainer();
          ctx.ui.notify(ok ? "Container started!" : "Failed to start container", ok ? "success" : "error");
          break;
        }
        case "stop": {
          await stopContainer();
          ctx.ui.notify("Container stopped", "success");
          break;
        }
        case "restart": {
          await stopContainer();
          const ok = await startContainer();
          ctx.ui.notify(ok ? "Container restarted!" : "Failed to restart", ok ? "success" : "error");
          break;
        }
        case "logs": {
          try {
            const logs = await dockerExec(["logs", "--tail", "30", CONTAINER_NAME]);
            ctx.ui.notify(logs || "(empty)", "info");
          } catch (e: any) {
            ctx.ui.notify(`Error: ${e.message}`, "error");
          }
          break;
        }
        default:
          ctx.ui.notify(`Usage: /playwright [status|start|stop|restart|logs]`, "warning");
      }
    },
  });

  // ── Lifecycle ──

  pi.on("session_start", async (_event, ctx) => {
    if (pi.getFlag("no-browser")) {
      ctx.ui.notify("Playwright browser disabled via --no-browser", "warning");
      return;
    }

    try {
      await execAsync("docker", ["--version"]);
      ctx.ui.setStatus("playwright", "🌐 Playwright ready");
    } catch {
      ctx.ui.setStatus("playwright", "⚠ Docker not found");
      ctx.ui.notify("Playwright extension: Docker not found. Install Docker to use browser automation.", "warning");
    }
  });

  pi.on("session_shutdown", async () => {
    browserActive = false;
    containerRunning = false;
  });
}
