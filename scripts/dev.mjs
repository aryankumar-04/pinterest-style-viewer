import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const HELPER_DIR = path.join(ROOT_DIR, 'search-helper');
const HELPER_VENV_DIR = path.join(HELPER_DIR, '.venv');
const HELPER_VENV_PYTHON = path.join(HELPER_VENV_DIR, 'Scripts', 'python.exe');
const HELPER_REQUIREMENTS = path.join(HELPER_DIR, 'requirements.txt');
const HELPER_REQ_STAMP = path.join(HELPER_VENV_DIR, '.requirements.sha256');
const HELPER_LOGS_DIR = path.join(HELPER_DIR, 'logs');
const HELPER_LOG_FILE = path.join(HELPER_LOGS_DIR, 'helper.log');
const HELPER_STATUS_FILE = path.join(HELPER_LOGS_DIR, 'helper-status.json');
const HELPER_HEALTH_URL = 'http://127.0.0.1:8765/health';
const API_HEALTH_URL = 'http://127.0.0.1:4545/api/health';
// Lightweight presence check using find_spec (never imports torch/sentence_transformers).
const REQUIRED_SPECS_CODE = [
  'import importlib.util, sys',
  'pkgs = ["torch", "sentence_transformers", "fastapi", "uvicorn", "cv2", "PIL", "psutil", "numpy"]',
  'missing = [p for p in pkgs if importlib.util.find_spec(p) is None]',
  'sys.stderr.write("Missing: " + ", ".join(missing) + "\\n") if missing else None',
  'sys.exit(1 if missing else 0)',
].join('; ');

const TIMING_ENABLED = process.env.MOSAIC_TIMING === '1';
const DEV_T0 = performance.now();

function logTiming(label) {
  if (!TIMING_ENABLED) return;
  const elapsed = Math.round(performance.now() - DEV_T0);
  console.log(`[timing +${elapsed}ms] ${label}`);
}

const HELPER_ONLY = process.argv.includes('--helper-only');
const IS_WIN = process.platform === 'win32';

const ownedChildren = [];
let shuttingDown = false;

function logSearch(msg) {
  console.log(`[search] ${msg}`);
}

function logSearchError(msg) {
  console.error(`[search] ${msg}`);
}

function logApi(msg) {
  console.log(`[api] ${msg}`);
}

function writeHelperStatus(state, message) {
  try {
    fs.mkdirSync(HELPER_LOGS_DIR, { recursive: true });
    const payload = JSON.stringify(
      { state, message, updatedAt: new Date().toISOString() },
      null,
      2,
    );
    const tmpFile = `${HELPER_STATUS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, payload, 'utf-8');
    fs.renameSync(tmpFile, HELPER_STATUS_FILE);
  } catch {
    // Non-fatal; fallback status handled by Vite endpoint
  }
}

function readLastLogLines(count = 20) {
  try {
    if (!fs.existsSync(HELPER_LOG_FILE)) return [];
    const content = fs.readFileSync(HELPER_LOG_FILE, 'utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
    return lines.slice(-count);
  } catch {
    return [];
  }
}

function extractShortFailureReason(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (
      /^(ModuleNotFoundError|ImportError|RuntimeError|OSError|FileNotFoundError|SyntaxError|sqlite3\.\w+|ERROR:|ERROR\b)/.test(
        line,
      )
    ) {
      return line.length > 160 ? `${line.slice(0, 157)}...` : line;
    }
  }
  return '';
}

function reportHelperFailure(reason) {
  const lastLines = readLastLogLines(20);
  const shortDetail = extractShortFailureReason(lastLines);
  const displayMessage =
    shortDetail && !reason.includes(shortDetail)
      ? `${reason} (${shortDetail})`
      : reason;

  writeHelperStatus('failed', `Helper failed to start: ${displayMessage}`);
  logSearchError(`Helper failed to start: ${displayMessage}`);
  if (lastLines.length > 0) {
    console.error('[search] --- Last 20 lines of search-helper\\logs\\helper.log ---');
    for (const line of lastLines) {
      console.error(`[search]   ${line}`);
    }
    console.error('[search] --- End of helper log ---');
  }
  logSearch('Continuing in Basic search mode.');
}

async function fetchJsonWithTimeout(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getHelperHealth() {
  const data = await fetchJsonWithTimeout(HELPER_HEALTH_URL, 1500);
  return data && data.ok === true ? data : null;
}

async function isApiUp() {
  const data = await fetchJsonWithTimeout(API_HEALTH_URL, 1500);
  return Boolean(data && data.ok === true);
}

function findSystemPython() {
  const candidates = IS_WIN
    ? [
        { cmd: 'py', args: ['-3'] },
        { cmd: 'python', args: [] },
      ]
    : [
        { cmd: 'python3', args: [] },
        { cmd: 'python', args: [] },
      ];

  for (const cand of candidates) {
    try {
      const res = spawnSync(cand.cmd, [...cand.args, '--version'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
      if (res.status === 0) {
        return cand;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function getRequirementsHash() {
  try {
    const content = fs.readFileSync(HELPER_REQUIREMENTS);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

function readRequirementsStamp() {
  try {
    return fs.readFileSync(HELPER_REQ_STAMP, 'utf-8').trim();
  } catch {
    return null;
  }
}

function writeRequirementsStamp(hash) {
  try {
    fs.writeFileSync(HELPER_REQ_STAMP, `${hash}\n`, 'utf-8');
  } catch {
    // Non-fatal
  }
}

function checkVenvSpecsAsync() {
  if (!fs.existsSync(HELPER_VENV_PYTHON)) {
    return Promise.resolve({ ok: false, missing: true, detail: 'venv missing' });
  }
  return new Promise((resolve) => {
    const child = spawn(HELPER_VENV_PYTHON, ['-c', REQUIRED_SPECS_CODE], {
      cwd: HELPER_DIR,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ ok: false, missing: false, detail: 'spec check timed out' });
    }, 10000);

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, missing: false, detail: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true, missing: false, detail: '' });
      } else {
        const lastLine = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `exit code ${code}`;
        resolve({ ok: false, missing: false, detail: lastLine });
      }
    });
  });
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Process may already have exited
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const entry of ownedChildren) {
    if (entry.child && entry.child.pid && entry.child.exitCode === null) {
      killProcessTree(entry.child.pid);
    }
    if (entry.logStream) {
      try {
        entry.logStream.end();
      } catch {
        // Ignore stream close errors
      }
    }
  }
  process.exit(exitCode);
}

function registerExitHandlers() {
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('exit', () => {
    for (const entry of ownedChildren) {
      if (entry.child && entry.child.pid && entry.child.exitCode === null) {
        killProcessTree(entry.child.pid);
      }
    }
  });
}

function runStepWithLiveOutput(cmd, args, cwd, logStream, prefix = '[search:pip]') {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
      },
    });
    const entry = { child, logStream: null };
    ownedChildren.push(entry);

    const handleChunk = (chunk, isErr) => {
      logStream.write(chunk);
      const text = String(chunk);
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (isErr) {
          console.error(`${prefix} ${line}`);
        } else {
          console.log(`${prefix} ${line}`);
        }
      }
    };

    child.stdout.on('data', (chunk) => handleChunk(chunk, false));
    child.stderr.on('data', (chunk) => handleChunk(chunk, true));

    child.on('error', (err) => {
      logStream.write(`[spawn error] ${err.message}\n`);
      resolve({ ok: false, error: err.message });
    });
    child.on('close', (code) => {
      const idx = ownedChildren.indexOf(entry);
      if (idx >= 0) ownedChildren.splice(idx, 1);
      resolve({ ok: code === 0, code });
    });
  });
}

async function ensureHelperVenv(logStream) {
  const reqHash = getRequirementsHash();
  const hasVenvPython = fs.existsSync(HELPER_VENV_PYTHON);

  // Fast path: venv exists and requirements.txt stamp matches (no Python spawn, no pip).
  if (hasVenvPython && reqHash && readRequirementsStamp() === reqHash) {
    logTiming('venv check skipped (requirements stamp match)');
    return { ok: true, pythonPath: HELPER_VENV_PYTHON };
  }

  if (!fs.existsSync(HELPER_REQUIREMENTS)) {
    return {
      ok: false,
      reason: `Missing ${HELPER_REQUIREMENTS}.`,
    };
  }

  // If venv already exists (e.g. first run with stamp file), verify specs quickly without importing torch.
  const existingCheck = hasVenvPython
    ? await checkVenvSpecsAsync()
    : { ok: false, missing: true, detail: 'venv missing' };
  logTiming(`venv spec check: ok=${existingCheck.ok}`);

  if (existingCheck.ok) {
    if (reqHash) writeRequirementsStamp(reqHash);
    return { ok: true, pythonPath: HELPER_VENV_PYTHON };
  }

  const isFirstCreate = existingCheck.missing;
  if (isFirstCreate) {
    const sysPython = findSystemPython();
    if (!sysPython) {
      return {
        ok: false,
        reason: 'Python 3 was not found on PATH.',
      };
    }

    writeHelperStatus('installing', 'Creating Python environment (first run only)');
    logSearch('First run: creating search-helper\\.venv (one time)...');
    logStream.write(
      `\n=== [${new Date().toISOString()}] Creating venv with ${sysPython.cmd} ${sysPython.args.join(' ')} ===\n`,
    );

    const venvRes = await runStepWithLiveOutput(
      sysPython.cmd,
      [...sysPython.args, '-m', 'venv', HELPER_VENV_DIR],
      HELPER_DIR,
      logStream,
      '[search:venv]',
    );
    if (!venvRes.ok || !fs.existsSync(HELPER_VENV_PYTHON)) {
      return {
        ok: false,
        reason: 'Could not create search-helper\\.venv.',
      };
    }
  } else {
    logSearch(
      `Python environment is incomplete (${existingCheck.detail}). Installing missing packages...`,
    );
  }

  writeHelperStatus('installing', 'Installing packages (first run only)');
  logSearch('Installing search helper packages from requirements.txt (this may take a few minutes)...');
  logStream.write(
    `\n=== [${new Date().toISOString()}] Installing requirements.txt ===\n`,
  );

  const pipRes = await runStepWithLiveOutput(
    HELPER_VENV_PYTHON,
    ['-m', 'pip', 'install', '--progress-bar', 'off', '-r', 'requirements.txt'],
    HELPER_DIR,
    logStream,
    '[search:pip]',
  );
  if (!pipRes.ok) {
    return {
      ok: false,
      reason: `pip install failed (exit code ${pipRes.code ?? 'error'}).`,
    };
  }

  const verifyCheck = await checkVenvSpecsAsync();
  if (!verifyCheck.ok) {
    return {
      ok: false,
      reason: `Packages installed but package check failed: ${verifyCheck.detail}`,
    };
  }

  if (reqHash) writeRequirementsStamp(reqHash);
  logSearch('Package installation complete.');
  return { ok: true, pythonPath: HELPER_VENV_PYTHON };
}

async function startHelper() {
  if (!fs.existsSync(path.join(HELPER_DIR, 'run.py'))) {
    reportHelperFailure('search-helper\\run.py not found.');
    return null;
  }

  const existingHealth = await getHelperHealth();
  if (existingHealth) {
    if (existingHealth.model_loaded) {
      const countText =
        typeof existingHealth.items === 'number'
          ? ` (${existingHealth.items.toLocaleString()} items)`
          : '';
      writeHelperStatus('ready', `Smart search ready${countText}`);
      logSearch(`already running on http://127.0.0.1:8765${countText} (reusing)`);
    } else {
      writeHelperStatus('warming_up', 'Smart search is warming up (loading model)');
      logSearch('already running on http://127.0.0.1:8765 (warming up)');
    }
    return null;
  }

  fs.mkdirSync(HELPER_LOGS_DIR, { recursive: true });
  const logStream = fs.createWriteStream(HELPER_LOG_FILE, { flags: 'a' });

  writeHelperStatus('starting', 'Checking Python environment...');
  const venv = await ensureHelperVenv(logStream);
  if (!venv.ok) {
    await new Promise((r) => logStream.end(r));
    reportHelperFailure(venv.reason);
    return null;
  }

  writeHelperStatus('starting', 'Starting search helper...');
  logStream.write(`\n=== [${new Date().toISOString()}] Starting search helper ===\n`);
  logSearch('starting...');
  logTiming('helper spawn');

  const child = spawn(venv.pythonPath, ['run.py'], {
    cwd: HELPER_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
    },
  });

  const entry = { child, logStream };
  ownedChildren.push(entry);

  child.stdout.on('data', (chunk) => {
    logStream.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logStream.write(chunk);
  });

  let exitedEarly = false;
  child.on('error', (err) => {
    exitedEarly = true;
    logStream.write(`[spawn error] ${err.message}\n`);
    reportHelperFailure(`Could not spawn helper (${err.message})`);
  });
  child.on('exit', (code) => {
    if (!shuttingDown) {
      exitedEarly = true;
      if (code === 0) {
        writeHelperStatus('failed', 'Helper stopped.');
        logSearch('stopped');
      } else {
        // Allow buffered stderr data to flush to log file before reading last 20 lines
        setTimeout(() => {
          reportHelperFailure(`helper exited with code ${code ?? 'unknown'}`);
        }, 150);
      }
    }
  });

  // Poll /health in the background so Vite starts immediately.
  const pollReady = async () => {
    let sawWarmingUp = false;
    let sawHttpOk = false;
    for (let i = 0; i < 240; i += 1) {
      if (shuttingDown || exitedEarly) return;
      const health = await getHelperHealth();
      if (health) {
        if (!sawHttpOk) {
          sawHttpOk = true;
          logTiming('helper /health ok');
        }
        if (health.model_loaded) {
          logTiming('helper model_loaded=true');
          const countText =
            typeof health.items === 'number'
              ? ` (${health.items.toLocaleString()} items)`
              : '';
          const warning =
            typeof health.db_warning === 'string' && health.db_warning
              ? ` — ${health.db_warning}`
              : '';
          writeHelperStatus('ready', `Smart search ready${countText}${warning}`);
          logSearch(`ready${countText}${warning}`);
          return;
        }
        if (!sawWarmingUp) {
          sawWarmingUp = true;
          writeHelperStatus('warming_up', 'Smart search is warming up (loading model)');
          logSearch('warming up (loading CLIP model)...');
        }
      }
      await new Promise((r) => setTimeout(r, sawHttpOk ? 500 : 250));
    }
    if (!shuttingDown && !exitedEarly) {
      const msg = 'Helper is still starting (check search-helper\\logs\\helper.log if slow)';
      writeHelperStatus(sawWarmingUp ? 'warming_up' : 'starting', msg);
      logSearch(msg);
    }
  };
  void pollReady();

  return child;
}

async function startApiServerIfNeeded() {
  if (await isApiUp()) {
    logApi('already running on http://127.0.0.1:4545 (reusing)');
    return null;
  }

  const serverEntry = path.join(ROOT_DIR, 'server', 'index.mjs');
  if (!fs.existsSync(serverEntry)) {
    return null;
  }

  const child = spawn(process.execPath, [serverEntry], {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  ownedChildren.push({ child, logStream: null });

  child.stdout.on('data', (chunk) => {
    const line = String(chunk).trim();
    if (line) logApi(line);
  });
  child.stderr.on('data', (chunk) => {
    const line = String(chunk).trim();
    if (line) logApi(line);
  });
  child.on('exit', (code) => {
    if (!shuttingDown && code && code !== 0) {
      logApi(`Warning: API server exited with code ${code}`);
    }
  });

  return child;
}

function startVite() {
  const viteBin = path.join(ROOT_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [viteBin, '--host'], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
  ownedChildren.push({ child, logStream: null });

  child.on('error', (err) => {
    console.error(`[viewer] Failed to start Vite: ${err.message}`);
    shutdown(1);
  });
  child.on('exit', (code) => {
    shutdown(code ?? 0);
  });
  return child;
}

async function main() {
  registerExitHandlers();

  if (HELPER_ONLY) {
    writeHelperStatus('starting', 'Checking Python environment...');
    const helper = await startHelper();
    if (!helper) {
      if (await getHelperHealth()) {
        return;
      }
      process.exit(1);
    }
    helper.on('exit', (code) => {
      shutdown(code ?? 0);
    });
    return;
  }

  logTiming('dev script start');
  writeHelperStatus('starting', 'Starting search helper...');
  // Start helper, Express API server, and Vite strictly in parallel so nothing blocks the viewer.
  void startHelper().catch((err) => {
    reportHelperFailure(err.message);
  });
  void startApiServerIfNeeded().catch((err) => {
    logApi(`Warning: could not start API server: ${err.message}`);
  });
  logTiming('vite spawn');
  startVite();
}

main();
