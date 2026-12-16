/**
 * EcoLint — reduce Claude token usage and encourage greener code.
 *
 * A zero-dependency VS Code extension in plain CommonJS JavaScript:
 *  - Status bar token / CO2 tracker
 *  - Clipboard cleaner for Claude prompts
 *  - Green code scanner with diagnostics
 *  - Webview dashboard + Markdown impact report
 */
'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');

/** Green code constraint prepended to cleaned prompts when enabled. */
const GREEN_PROMPT =
  '[Green Code Constraint: Optimize for minimal CPU cycles, low memory allocation, O(n) complexity, and zero redundant API/DB calls.]';

/** Interval used by the Auto-Clean Clipboard feature. */
const AUTO_CLEAN_INTERVAL_MS = 2500;

/** Minimum clipboard size before Auto-Clean considers content "noisy". */
const AUTO_CLEAN_MIN_CHARS = 300;

/** Grams of CO2 estimated per anti-pattern found by the green code scanner. */
const CO2_PER_ANTIPATTERN = 0.5;

/** Grams of CO2 per smartphone charge (used for real-world equivalents). */
const CO2_PER_PHONE_CHARGE = 8;

/** Assumed USD cost per Claude token. */
const PRICE_PER_TOKEN = 0.000003;

/** Grams of CO2 per 1,000 tokens not sent to an LLM. */
const CO2_PER_1K_TOKENS = 0.2;

/** Max entries kept in the activity history log. */
const MAX_HISTORY = 50;

/** Clipboard length above which the pre-flight heavy-clipboard alert fires. */
const PREFLIGHT_MIN_CHARS = 1500;

/** How often the pre-flight watcher samples the clipboard. */
const PREFLIGHT_INTERVAL_MS = 3000;

/** Shared stats file (~/.ecolint-stats.json) that EcoLint and the Claude Code
 *  hook maintain together: EcoLint banks clipboard/green-code savings and the
 *  hook banks savings from background Claude Code sessions. */
const SHARED_STATS_FILE = path.join(os.homedir(), '.ecolint-stats.json');

/** Standalone Node.js hook installed by "Connect to Claude Code". */
const ECOLINT_HOOK_PATH = path.join(os.homedir(), '.ecolint', 'claude-hook.js');

/** Stat keys kept in sync between the extension and the shared stats file. */
const SHARED_STATS_KEYS = ['tokensSaved', 'moneySaved', 'tokenCo2Saved', 'greenCo2Saved'];

/** Folders ignored by the workspace green audit. */
const AUDIT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'vendor', 'venv', '.venv', '__pycache__'
]);

/** Files larger than this are skipped by the workspace audit (minified vendor blobs). */
const AUDIT_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Cap on files read per audit pass so huge repos stay snappy. */
const AUDIT_MAX_FILES = 2000;

/** Green-score points subtracted from a file's 100 per anti-pattern. */
const AUDIT_PENALTY_PER_FIX = 10;

/** Lockfiles whose diff sections are pure noise. */
const LOCKFILE_RE = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)/;

/* ------------------------------------------------------------------ helpers */

/** Format an integer with thousand separators. */
function formatNumber(n) {
  return Math.round(n).toLocaleString('en-US');
}

/** Format a (tiny) USD amount sensibly. */
function formatMoney(n) {
  return n >= 0.01 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

/**
 * Pure text cleanup pipeline for noisy logs / diffs.
 *
 * 1. Drops lockfile diff sections (package-lock.json, yarn.lock, pnpm-lock.yaml).
 * 2. Strips PASS / ✓ / ✔ lines.
 * 3. Collapses consecutive identical lines into "<line> (repeated Nx)".
 * 4. Collapses 3+ consecutive newlines into 2.
 * 5. Optionally prepends the green code constraint prompt.
 *
 * Returns a report object. Savings (tokensSaved, moneySaved, tokenCo2Saved) are
 * computed from raw.length minus the cleaned body length WITHOUT the green code
 * header (bodyLength), so prepending the constraint can never cancel out
 * tokens saved.
 */
function cleanText(raw, greenPromptEnabled) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const kept = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Drop whole lockfile diff sections until the next diff header.
    if (line.startsWith('diff --git') && LOCKFILE_RE.test(line)) {
      i++;
      while (i < lines.length && !lines[i].startsWith('diff --git')) {
        i++;
      }
      if (i < lines.length) {
        // Step back so the next diff header is processed normally.
        i--;
      }
      continue;
    }

    // Drop passing-test noise lines.
    if (/^\s*(PASS|✓|✔)/.test(line)) {
      continue;
    }

    kept.push(line);
  }

  // Collapse runs of consecutive identical lines.
  const collapsed = [];
  let runLength = 1;
  let prev = null;
  for (const line of kept) {
    if (line === prev && line.trim() !== '' && collapsed.length > 0) {
      collapsed[collapsed.length - 1] = `${line} (repeated ${++runLength}x)`;
    } else {
      collapsed.push(line);
      prev = line;
      runLength = 1;
    }
  }

  const body = collapsed.join('\n').replace(/\n{3,}/g, '\n\n');
  const text = greenPromptEnabled ? `${GREEN_PROMPT}\n\n${body}` : body;

  // Savings are measured against the cleaned body, header excluded.
  const tokensSaved = Math.max(0, Math.round((raw.length - body.length) / 4));

  return {
    text,
    bodyLength: body.length,
    tokensSaved,
    moneySaved: tokensSaved * PRICE_PER_TOKEN,
    tokenCo2Saved: (tokensSaved / 1000) * CO2_PER_1K_TOKENS
  };
}

/**
 * Heuristic used by Auto-Clean: only compress content that looks like noisy
 * logs / diffs (never code someone is purposefully pasting, and never text
 * that was already cleaned, which prevents a clipboard write loop).
 */
function looksNoisy(text) {
  if (typeof text !== 'string' || text.length < AUTO_CLEAN_MIN_CHARS) {
    return false;
  }
  if (text.startsWith(GREEN_PROMPT)) {
    return false; // already cleaned
  }
  if (/^\s*(PASS|✓|✔)/m.test(text)) {
    return true;
  }
  if (/^diff --git .*lock/m.test(text) && LOCKFILE_RE.test(text)) {
    return true;
  }
  const lines = text.split('\n');
  let run = 1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === lines[i - 1] && lines[i].trim() !== '') {
      run++;
      if (run >= 4) {
        return true;
      }
    } else {
      run = 1;
    }
  }
  return false;
}

/* ------------------------------------------------------ quick fixes (code actions) */

const QUICK_FIX_TITLES = {
  'full-lodash-import': "EcoLint: Replace with import debounce from 'lodash/debounce'",
  'select-star': 'EcoLint: Replace SELECT * with SELECT id, name',
  'fast-interval': 'EcoLint: Change setInterval delay to 5000ms',
  'call-in-loop': 'EcoLint: Add TODO comment to batch API calls outside the loop',
  'var-declaration': 'EcoLint: Replace var with let',
  'log-in-loop': 'EcoLint: Comment out logging inside the hot loop'
};

/**
 * Pure helper: compute a quick-fix edit for one line given an EcoLint diagnostic
 * code. Returns an edit descriptor relative to the line, or null when the
 * pattern can no longer be located (e.g. the file changed after the scan).
 */
function computeQuickFixEdit(code, lineText) {
  switch (code) {
    case 'full-lodash-import':
      if (/import\s+_\s+from\s+['"]lodash['"]/.test(lineText)) {
        return { kind: 'replace-line', text: "import debounce from 'lodash/debounce'" };
      }
      return null;

    case 'select-star': {
      const m = /SELECT\s+\*/i.exec(lineText);
      return m
        ? { kind: 'replace-range', startIndex: m.index, endIndex: m.index + m[0].length, text: 'SELECT id, name' }
        : null;
    }

    case 'fast-interval': {
      const m = /setInterval\s*\(\s*[^,)]+,\s*(\d+)\s*\)/.exec(lineText);
      if (!m) {
        return null;
      }
      // The delay literal is the last digits before the closing paren, so
      // lastIndexOf keeps us correct even if the callback name has digits.
      const delayStart = m.index + m[0].lastIndexOf(m[1]);
      return { kind: 'replace-range', startIndex: delayStart, endIndex: delayStart + m[1].length, text: '5000' };
    }

    case 'call-in-loop': {
      const indent = /^[\t ]*/.exec(lineText)[0];
      return { kind: 'insert-before', text: `${indent}// TODO: Batch API calls using Promise.all() outside loop\n` };
    }

    case 'var-declaration': {
      const m = /\bvar(?=\s)/.exec(lineText);
      if (!m) {
        return null;
      }
      const prev = m.index === 0 ? '' : lineText[m.index - 1];
      if (prev !== '' && /[.\w$]/.test(prev)) {
        return null; // .var / name-var forms: not a declaration
      }
      return { kind: 'replace-range', startIndex: m.index, endIndex: m.index + 3, text: 'let' };
    }

    case 'log-in-loop': {
      // Mirrors computeGreenFixPlan: only whole-statement log lines are
      // commentable without breaking surrounding code.
      if (!/^(?:console\.log|print)\s*\(/.test(lineText.trim())) {
        return null;
      }
      const indent = /^[\t ]*/.exec(lineText)[0];
      return {
        kind: 'replace-line',
        text: `${indent}// ${lineText.trim()} // ${GREEN_RULES.logMarker}`
      };
    }

    default:
      return null;
  }
}

/* ------------------------------------------------ heavy library import checks */

/** Attribute calls that are trivially replaceable with built-in math functions. */
const BASIC_MATH_ATTRIBUTES = ['mean', 'average', 'sum', 'min', 'max', 'median', 'abs', 'sqrt'];

/**
 * File-level analysis for heavy library imports: was numpy/pandas imported under
 * its common alias, yet only used for basic math? An unused import (zero
 * attributions beyond the import itself) or one whose every usage is a trivial
 * built-in equivalent (sum/mean/min/...) means the heavyweight module load is
 * pure energy waste.
 */
function computeHeavyImportFacts(fileText) {
  const facts = {
    np: { library: 'numpy', alias: 'np', imported: false, usageCount: 0, onlyBasicMath: true },
    pd: { library: 'pandas', alias: 'pd', imported: false, usageCount: 0, onlyBasicMath: true }
  };
  if (/import\s+numpy\s+as\s+np\b/.test(fileText)) {
    facts.np.imported = true;
    const usages = fileText.match(/\bnp\.[A-Za-z_][A-Za-z0-9_]*/g) || [];
    facts.np.usageCount = usages.length;
    facts.np.onlyBasicMath = usages.every((name) => BASIC_MATH_ATTRIBUTES.includes(name.slice(3)));
  }
  if (/import\s+pandas\s+as\s+pd\b/.test(fileText)) {
    facts.pd.imported = true;
    const usages = fileText.match(/\bpd\.[A-Za-z_][A-Za-z0-9_]*/g) || [];
    facts.pd.usageCount = usages.length;
    facts.pd.onlyBasicMath = usages.every((name) => BASIC_MATH_ATTRIBUTES.includes(name.slice(3)));
  }
  return facts;
}

/* ------------------------------------------------- green code fix computation */

/**
 * Shared rule patterns + loop-context analysis used by BOTH scanGreenCode and
 * the fix plan so the two can never disagree about what counts as "inside a
 * hot loop". Supported loop contexts:
 *  - JS/TS brace loops (for/while/.forEach/.map) via the original
 *    brace-depth stack tracking;
 *  - brace-less single-statement loops whose body starts on the following line;
 *  - single-line loop+call pairs (`for (const x of xs) await fetch(x);`);
 *  - Python `for x in ...:` / `while ...:` loops tracked by indentation.
 */
const GREEN_RULES = {
  loopPattern: /\bfor\s*\(|\bwhile\s*\(|\.forEach\s*\(|\.map\s*\(/,
  callPattern: /(?:await\s+fetch\s*\(|\.query\s*\()/,
  jsonPattern: /JSON\.(?:stringify|parse)\s*\(/,
  logPattern: /(?:console\.log|print)\s*\(/,
  selectStar: /SELECT\s+\*/i,
  fullLodash: /import\s+_\s+from\s+['"]lodash['"]/,
  fastInterval: /setInterval\s*\(\s*[^,)]+,\s*(\d+)\s*\)/,
  varDecl: /\bvar(?=\s)/,
  uncachedLength: /for\s*\(\s*(?:var|let)\s+(\w+)\s*=\s*0\s*;\s*\1\s*<\s*([\w\.\[\]]+)\.length\s*;\s*\1\s*\+\+\s*\)/,
  logMarker: '[EcoLint] Avoid I/O logging inside hot loops',
  batchTip: 'EcoLint Green Tip: Batch requests with Promise.all() outside loop to avoid N+1 energy waste',
  jsonTip: 'EcoLint Green Tip: Hoist JSON.stringify/JSON.parse outside this loop — repeated (de)serialization wastes CPU cycles',
  lengthMarker: '[EcoLint] cached array length'
};

/**
 * Index-based loop-context report for one source block.
 *   inLoop[i]        true when line i is inside any tracked loop
 *   ownLoop[i]       true when line i itself starts a loop
 *   callLines        lines in a loop holding await fetch / .query(
 *   jsonLines        lines in a loop holding JSON.stringify/JSON.parse
 *   logLines         lines in a loop holding console.log / print
 *   callTipTargets   loop lines that should get a batching tip above
 *   jsonTipTargets   loop lines that should get a JSON tip above
 */
function analyzeGreenLoops(lines) {
  const inLoop = new Array(lines.length).fill(false);
  const ownLoop = new Array(lines.length).fill(false);
  const callLines = new Set();
  const jsonLines = new Set();
  const logLines = new Set();
  const callTipTargets = new Set();
  const jsonTipTargets = new Set();

  const isPyLoop = (trimmed) =>
    trimmed.indexOf('{') === -1 &&
    trimmed.indexOf('}') === -1 &&
    trimmed.indexOf(';') === -1 &&
    (/^for\s+[\w, ]*\s*in\s+.*:$/.test(trimmed) || /^while\s+[^(){}]+:$/.test(trimmed));

  let braceDepth = 0;
  const openLoops = []; // { bodyDepth, startLine }
  let pendingBodyLine = -1; // body line of a brace-less loop
  let pendingSourceLoop = -1; // its own loop line
  const pyLoops = []; // { indent, line }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const loopMatch = GREEN_RULES.loopPattern.exec(line);
    const wasStatementBody = pendingBodyLine === i;
    const statementLoopLine = pendingSourceLoop;
    pendingBodyLine = -1;
    pendingSourceLoop = -1;

    if (loopMatch) {
      ownLoop[i] = true;
      if (line.indexOf('{', loopMatch.index) !== -1) {
        openLoops.push({ bodyDepth: braceDepth + 1, startLine: i });
      } else {
        pendingBodyLine = i + 1;
        pendingSourceLoop = i;
      }
    }

    // Python loops: a line whose own body closes when indentation returns.
    const trimmed = line.trim();
    const pyIndent = /^[\t ]*/.exec(line)[0].length;
    if (line !== '') {
      while (pyLoops.length > 0 && pyIndent <= pyLoops[pyLoops.length - 1].indent) {
        pyLoops.pop();
      }
      if (isPyLoop(trimmed)) {
        pyLoops.push({ indent: pyIndent, line: i });
      }
    }

    const inBraceLoop = openLoops.length > 0;
    const inPy = pyLoops.length > 0;
    const inside = inBraceLoop || wasStatementBody || inPy;
    inLoop[i] = inside;

    if (!inside && !loopMatch) {
      // Still walk braces: function bodies opened inline still count toward depth.
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth--;
          while (openLoops.length > 0 && braceDepth < openLoops[openLoops.length - 1].bodyDepth) {
            openLoops.pop();
          }
        }
      }
      continue;
    }

    // Tip target for calls on this line: innermost enclosing loop line.
    let target = -1;
    if (inBraceLoop) {
      target = openLoops[openLoops.length - 1].startLine;
    } else if (inPy) {
      target = pyLoops[pyLoops.length - 1].line;
    } else if (wasStatementBody) {
      target = statementLoopLine;
    } else if (loopMatch) {
      target = i;
    }

    if (GREEN_RULES.callPattern.test(line) && target >= 0) {
      callLines.add(i);
      callTipTargets.add(target);
    }
    if (GREEN_RULES.jsonPattern.test(line) && target >= 0) {
      jsonLines.add(i);
      jsonTipTargets.add(target);
    }
    if (GREEN_RULES.logPattern.test(line) && target >= 0) {
      logLines.add(i);
    }

    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
        while (openLoops.length > 0 && braceDepth < openLoops[openLoops.length - 1].bodyDepth) {
          openLoops.pop();
        }
      }
    }
  }

  return { inLoop, ownLoop, callLines, jsonLines, logLines, callTipTargets, jsonTipTargets };
}

/**
 * Pure analysis of a code block: collects everything a green-code auto-fix
 * would change, as edit descriptors computed against the ORIGINAL snapshot,
 * plus the number of distinct fixes. Does no editor interaction whatsoever.
 *
 * Op kinds:
 *   { kind: 'insert',  line, character, text }                    -> insert text at a position
 *   { kind: 'replace', line, startCharacter, endCharacter, text }  -> replace a range within one line
 *
 * Transformations the fix plan applies (loop context from analyzeGreenLoops,
 * including brace loops, single-statement loops, single-line loops and
 * Python for/while loops):
 *   1. Full lodash import    -> tree-shaken debounce import.
 *   2. SELECT * (any case)  -> SELECT id, created_at with an inline note.
 *   3. setInterval < 1s     -> 5000 ms with an inline note.
 *   4. var declarations     -> let.
 *   5. for-loop over arr.length -> cached const above the loop.
 *   6. console.log / print in loops -> commented out with an I/O marker.
 *   7. Loops holding fetch/query calls -> batching tip above the loop.
 *   8. Loops holding JSON.stringify/parse -> hoisting tip above the loop.
 * Idempotent: fixed lines carry 'EcoLint' markers that block re-fixing.
 */
function computeGreenFixPlan(code, languageId = 'javascript') {
  const isPython = languageId === 'python';
  const commentToken = isPython ? '#' : '//';
  const lines = code.split('\n');
  const ops = [];
  let fixCount = 0;
  const analysis = analyzeGreenLoops(lines);
  const clearLines = new Set([...analysis.callLines, ...analysis.jsonLines]);

  /* Phase A: tip comments above loops holding network/database calls.
     The tip goes above the innermost enclosing loop line, including
     statement-body and single-line loops. */
  for (const target of Array.from(analysis.callTipTargets).sort((a, b) => a - b)) {
    if (lines[target - 1] && lines[target - 1].includes('EcoLint Green Tip')) {
      continue; // already tipped by a previous auto-fix
    }
    const indent = /^[\t ]*/.exec(lines[target])[0];
    ops.push({
      kind: 'insert',
      line: target,
      character: 0,
      text: `${indent}${commentToken} ${GREEN_RULES.batchTip}\n`
    });
    fixCount++;
  }

  /* Phase A2: tip comments above loops (de)serializing JSON each iteration. */
  for (const target of Array.from(analysis.jsonTipTargets).sort((a, b) => a - b)) {
    if (lines[target - 1] && lines[target - 1].includes('EcoLint Green Tip')) {
      continue; // already tipped by a previous auto-fix
    }
    const indent = /^[\t ]*/.exec(lines[target])[0];
    ops.push({
      kind: 'insert',
      line: target,
      character: 0,
      text: `${indent}${commentToken} ${GREEN_RULES.jsonTip}\n`
    });
    fixCount++;
  }

  /* Phase A3: comment out per-iteration console.log / print calls that are
     the whole statement (multi-statement lines stay honestly flagged). */
  for (const i of Array.from(analysis.logLines).sort((a, b) => a - b)) {
    const line = lines[i];
    if (line.includes(GREEN_RULES.logMarker)) {
      continue; // already commented out by a previous auto-fix
    }
    if (!/^(?:console\.log|print)\s*\(/.test(line.trim())) {
      continue; // cannot safely comment: other code shares this line
    }
    const indent = /^[\t ]*/.exec(line)[0];
    ops.push({
      kind: 'replace',
      line: i,
      startCharacter: 0,
      endCharacter: line.length,
      text: `${indent}${commentToken} ${line.trim()} ${commentToken} ${GREEN_RULES.logMarker}`
    });
    fixCount++;
  }

  /* Phase B: whole-line / in-line replacements. A line can fire several rules
     at once (e.g. `var rows = db.query('SELECT * ...')`), each edit targeting
     its own non-overlapping character range. */
  const usedLenVars = new Set();
  const lenVarUsed = (name) => new RegExp(`\\b${name}\\b`).test(code) || usedLenVars.has(name);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    // Never touch comment-only lines (docs, tips inserted by earlier runs).
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    const lodashMatch = GREEN_RULES.fullLodash.exec(line);
    if (lodashMatch && !line.includes('EcoLint: tree-shaken import')) {
      ops.push({
        kind: 'replace',
        line: i,
        startCharacter: 0,
        endCharacter: line.length,
        text: "import debounce from 'lodash/debounce' // EcoLint: tree-shaken import"
      });
      fixCount++;
      continue; // whole line rewritten, no other rule makes sense
    }

    const selectMatch = GREEN_RULES.selectStar.exec(line);
    if (selectMatch) {
      ops.push({
        kind: 'replace',
        line: i,
        startCharacter: selectMatch.index,
        endCharacter: selectMatch.index + selectMatch[0].length,
        text: 'SELECT id, created_at /* EcoLint: specify needed columns */'
      });
      fixCount++;
    }

    const intervalMatch = GREEN_RULES.fastInterval.exec(line);
    if (intervalMatch) {
      const delay = Number(intervalMatch[1]);
      if (delay < 1000 && !line.includes('EcoLint: reduced polling frequency')) {
        const delayStart = intervalMatch.index + intervalMatch[0].lastIndexOf(intervalMatch[1]);
        ops.push({
          kind: 'replace',
          line: i,
          startCharacter: delayStart,
          endCharacter: delayStart + intervalMatch[1].length,
          text: '5000'
        });
        ops.push({
          kind: 'insert',
          line: i,
          character: line.length,
          text: ' // EcoLint: reduced polling frequency'
        });
        fixCount++;
      }
    }

    // var -> let (first declaration on the line; skips .var / name-var forms).
    const varMatch = GREEN_RULES.varDecl.exec(line);
    if (varMatch) {
      const prev = varMatch.index === 0 ? '' : line[varMatch.index - 1];
      if (prev === '' || !/[.\w$]/.test(prev)) {
        ops.push({
          kind: 'replace',
          line: i,
          startCharacter: varMatch.index,
          endCharacter: varMatch.index + 3,
          text: 'let'
        });
        fixCount++;
      }
    }

    // Uncached array .length in a classic counted for-loop:
    //   for (let i = 0; i < arr.length; i++)  ->  hoist a cached length above.
    const lengthMatch = GREEN_RULES.uncachedLength.exec(line);
    if (lengthMatch) {
      const arrayExpr = lengthMatch[2];
      const tail = /([A-Za-z_$][\w$]*)$/.exec(arrayExpr);
      const base = tail ? tail[1] : 'n';
      let lenVar = `${base}Len`;
      let n = 1;
      while (lenVarUsed(lenVar)) {
        lenVar = `${base}Len${++n}`;
      }
      usedLenVars.add(lenVar);
      const headerStart = line.indexOf(lengthMatch[0]);
      const lengthStart = headerStart + lengthMatch[0].lastIndexOf(`${arrayExpr}.length`);
      const indent = /^[\t ]*/.exec(line)[0];
      ops.push({
        kind: 'insert',
        line: i,
        character: 0,
        text: `${indent}const ${lenVar} = ${arrayExpr}.length; ${commentToken} ${GREEN_RULES.lengthMarker}\n`
      });
      ops.push({
        kind: 'replace',
        line: i,
        startCharacter: lengthStart,
        endCharacter: lengthStart + `${arrayExpr}.length`.length,
        text: lenVar
      });
      fixCount++;
    }
  }

  return { lines, ops, fixCount, callLinesInTippedLoops: clearLines };
}

/**
 * Pure helper: returns { fixedCode, fixCount } — exactly what a green-code
 * auto-fix would write if applied to `code` — without modifying anything.
 */
function computeGreenFixedCode(code, languageId = 'javascript') {
  const { lines, ops, fixCount } = computeGreenFixPlan(code, languageId);
  // Apply bottom-right up so each op's original positions stay valid.
  const sortedOps = ops.slice().sort((a, b) => {
    const ac = a.kind === 'insert' ? a.character : a.startCharacter;
    const bc = b.kind === 'insert' ? b.character : b.startCharacter;
    return (b.line - a.line) || (bc - ac);
  });
  for (const op of sortedOps) {
    const line = lines[op.line] === undefined ? '' : lines[op.line];
    if (op.kind === 'insert') {
      const at = Math.min(op.character, line.length);
      const merged = line.slice(0, at) + op.text + line.slice(at);
      lines.splice(op.line, 1, ...merged.split('\n'));
    } else {
      lines[op.line] = line.slice(0, op.startCharacter) + op.text + line.slice(op.endCharacter);
    }
  }
  return { fixedCode: lines.join('\n'), fixCount };
}

/* ------------------------------------------ eco impact certificate (webview) */

/**
 * Shields.io markdown badge for a repo README, reflecting lifetime savings
 * (tokens + grams of CO2). Pure function of its two inputs, so it is safe to
 * test outside VS Code. Mirrors the live example:
 * ![](https://img.shields.io/badge/EcoLint_Saved-3,504_tokens_|_41.42g_CO2-10b981)
 */
function buildBadgeMarkdown(tokensSaved, totalCo2) {
  const report = `${formatNumber(tokensSaved)}_tokens_|_${totalCo2.toFixed(2)}g_CO2`;
  return `![EcoLint](https://img.shields.io/badge/EcoLint_Saved-${report}-10b981)`;
}

/**
 * Builds the dark-emerald "Impact Certificate" HTML rendered in the full-tab
 * certificate webview. Pure function of its input object, so it is safe to
 * test outside VS Code.
 */
function buildCertificateHtml(cert) {
  const badges = [
    { icon: '🪙', label: 'Tokens Saved', value: cert.tokens },
    { icon: '💵', label: 'Money Saved ($)', value: cert.money },
    { icon: '⚡', label: 'CO2 Saved from Fewer Tokens (g)', value: cert.tokenCo2 },
    { icon: '🌱', label: 'CO2 Saved from Green Code (g)', value: cert.greenCo2 }
  ]
    .map(
      (b) => `
        <div class="badge">
          <div class="badge-icon">${b.icon}</div>
          <div class="badge-value">${b.value}</div>
          <div class="badge-label">${b.label}</div>
        </div>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  * { box-sizing: border-box; margin: 0; }
  body {
    background: radial-gradient(1100px 620px at 15% -10%, #0c3a2a 0%, #03121a 62%);
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 36px 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #cdeee2;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .certificate {
    width: 100%;
    max-width: 720px;
    padding: 3px;
    background: linear-gradient(140deg, #6ee7b7 0%, #0d9474 22%, #033526 50%, #0d9474 78%, #6ee7b7 100%);
    border-radius: 20px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  }
  .cert-inner {
    background: #06181d;
    border-radius: 17px;
    border: 1px solid rgba(110, 231, 183, 0.25);
    padding: 46px 42px 36px;
    position: relative;
    overflow: hidden;
  }
  .cert-inner::before {
    content: "";
    position: absolute;
    inset: 10px;
    border: 1px dashed rgba(110, 231, 183, 0.35);
    border-radius: 12px;
    pointer-events: none;
  }
  .ornament {
    text-align: center;
    font-size: 13px;
    letter-spacing: 5px;
    color: #5ce6b8;
    margin-bottom: 20px;
  }
  h1 {
    text-align: center;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: 2px;
    text-transform: uppercase;
    color: #f0fdf4;
    margin-bottom: 10px;
    text-shadow: 0 0 22px rgba(94, 231, 183, 0.45);
  }
  .issuer {
    text-align: center;
    color: #86efc6;
    font-size: 14px;
    letter-spacing: 1px;
    margin-bottom: 30px;
  }
  .date {
    text-align: center;
    font-size: 11px;
    color: #7fb8a6;
    letter-spacing: 1.8px;
    text-transform: uppercase;
    margin-bottom: 34px;
  }
  .badges {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 16px;
    margin-bottom: 34px;
  }
  .badge {
    background: linear-gradient(160deg, #0b2b31 0%, #071e23 100%);
    border: 1px solid rgba(110, 231, 183, 0.28);
    border-radius: 14px;
    padding: 20px 14px 16px;
    text-align: center;
  }
  .badge-icon { font-size: 22px; margin-bottom: 8px; }
  .badge-value {
    font-size: 28px;
    font-weight: 700;
    color: #6ee7b7;
    margin-bottom: 6px;
  }
  .badge-label {
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 1px;
    text-transform: uppercase;
    color: #8fd8bb;
  }
  .total-banner {
    text-align: center;
    background: linear-gradient(140deg, rgba(13, 148, 116, 0.35), rgba(6, 24, 29, 0.6));
    border: 1px solid rgba(110, 231, 183, 0.5);
    border-radius: 14px;
    padding: 24px 16px 20px;
    margin-bottom: 26px;
    box-shadow: inset 0 0 30px rgba(94, 231, 183, 0.12);
  }
  .total-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 2.5px;
    text-transform: uppercase;
    color: #9ee7d4;
    margin-bottom: 10px;
  }
  .total-value {
    font-size: 40px;
    font-weight: 800;
    color: #fffee8;
    text-shadow: 0 0 26px rgba(94, 231, 183, 0.7);
  }
  .total-value .unit { font-size: 19px; font-weight: 600; color: #9ee7d4; padding-left: 6px; }
  .total-equivalent {
    margin-top: 10px;
    font-size: 13px;
    color: #a9f2cd;
  }
  .divider {
    text-align: center;
    color: #4c9f88;
    font-size: 12px;
    letter-spacing: 6px;
    margin-bottom: 26px;
  }
  .footnote {
    text-align: center;
    font-size: 12px;
    color: #7fb8a6;
    line-height: 1.6;
    margin-bottom: 32px;
  }
  .actions { text-align: center; }
  .actions button { margin: 0 6px; }
  .actions button {
    background: linear-gradient(180deg, #10b981, #059669);
    color: #03281f;
    font-weight: 700;
    font-size: 14px;
    letter-spacing: 0.5px;
    border: none;
    border-radius: 999px;
    padding: 12px 26px;
    cursor: pointer;
    box-shadow: 0 8px 22px rgba(16, 185, 129, 0.35);
  }
  .actions button:hover { filter: brightness(1.08); }
  .actions button.ghost {
    background: transparent;
    border: 1px solid rgba(110, 231, 183, 0.55);
    color: #6ee7b7;
    box-shadow: none;
  }
  .actions button.ghost:hover { background: rgba(110, 231, 183, 0.12); filter: none; }
  @media print {
    .actions { display: none; }
    body { background: #06181d; padding: 0; }
    .certificate { box-shadow: none; }
  }
</style>
</head>
<body>
  <div class="certificate">
    <div class="cert-inner">
      <div class="ornament">✦ ✦ ✦</div>
      <h1>Official Sustainability Impact Certificate</h1>
      <div class="issuer">🌿 Certified by EcoLint, the green linter 🌿</div>
      <div class="date">Issued ${cert.issued}</div>
      <div class="badges">${badges}
      </div>
      <div class="total-banner">
        <div class="total-label">Total Combined Carbon Avoided</div>
        <div class="total-value">${cert.totalCo2}<span class="unit">g CO₂ avoided</span></div>
        <div class="total-equivalent">≈ ${cert.charges} smartphone charges avoided (8 g CO₂ per charge)</div>
      </div>
      <div class="divider">✦ 🌿 ✦ 🌿 ✦</div>
      <p class="footnote">${cert.reductionNote}<br>Cumulative impact on this machine — every Claude request you trim and every anti-pattern you fix keeps energy waste out of the world.</p>
      <div class="actions">
        <button id="badgeBtn" class="ghost">📋 Copy GitHub README Badge</button><button id="printBtn">🖨 Print / Save as PDF</button>
      </div>
    </div>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById("printBtn").addEventListener("click", function () { window.print(); });
    document.getElementById("badgeBtn").addEventListener("click", function () {
      vscode.postMessage({ type: "copyBadge" });
    });
  </script>
</body>
</html>`;
}

/* ------------------------------------------------------- workspace audit core */

/**
 * Core workspace green audit. `files` is a list of { name, languageId, text } —
 * all file-system access happens in auditWorkspace(), which keeps this a pure
 * function of its inputs. The repo-wide Green Health Score starts at 100 and
 * drops by AUDIT_PENALTY_PER_FIX points per anti-pattern, averaged over every
 * scanned file, so mostly-clean repos stay green while dense offenders sink it.
 */
function auditGreenWorkspace(files) {
  let totalFixes = 0;
  let filesWithIssues = 0;
  let dirtiestFile = null;
  for (const file of files) {
    // computeGreenFixPlan returns a batch object; fixCount is the op total.
    const plan = computeGreenFixPlan(file.text, file.languageId);
    const fixes = plan ? plan.fixCount || 0 : 0;
    totalFixes += fixes;
    if (fixes > 0) {
      filesWithIssues++;
      if (!dirtiestFile || fixes > dirtiestFile.fixes) {
        dirtiestFile = { name: file.name, fixes };
      }
    }
  }
  const filesScanned = files.length;
  const avgFixesPerFile = filesScanned > 0 ? totalFixes / filesScanned : 0;
  return {
    filesScanned,
    totalFixes,
    filesWithIssues,
    dirtiestFile,
    score: Math.min(100, Math.max(0, Math.round(100 - avgFixesPerFile * AUDIT_PENALTY_PER_FIX)))
  };
}

/* ------------------------------------------------- shared stats · Claude Code */

/** Loads ~/.ecolint-stats.json. Returns null when missing or unreadable. */
function readSharedStatsFile() {
  try {
    return JSON.parse(fs.readFileSync(SHARED_STATS_FILE, 'utf8'));
  } catch (err) {
    return null;
  }
}

/** Writes the shared stats file (best effort; never throws). */
function writeSharedStatsFile(stats) {
  const out = {};
  for (const key of SHARED_STATS_KEYS) {
    const value = stats ? stats[key] : 0;
    out[key] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }
  try {
    fs.writeFileSync(SHARED_STATS_FILE, JSON.stringify(out, null, 2) + '\n');
  } catch (err) {
    // Unwritable home dir: EcoLint keeps working from globalState.
  }
}

/** Heading that opens the auto-managed CLAUDE.md constraint section. */
const GREEN_CONSTRAINT_HEADING = '## EcoLint Green Code Constraint';

/** The section appended to the workspace's CLAUDE.md while the Green Code
 *  Constraint setting is on. Claude Code reads CLAUDE.md as standing agent
 *  instructions, so this mirrors the GREEN_PROMPT constraint outside VS Code. */
const GREEN_CONSTRAINT_MD = `${GREEN_CONSTRAINT_HEADING}

- **Minimal CPU cycles.** Avoid tight polling and busy-waiting (never sleep under ~1 s in a loop), compute values once and reuse them, and defer work until it is actually needed.
- **Low memory allocation.** Import only the parts of a library that are used (never whole libraries or datasets), reuse buffers instead of re-allocating them, and stream large files rather than reading them fully into memory.
- **O(n) complexity.** Process data in a single pass, use hash-based look-ups instead of nested scans, and keep loop bodies free of anything that re-iterates the same data.
- **Zero redundant API/DB calls.** Never call APIs or query the database inside loops: hoist the call out of the loop, batch related requests, and cache repeated identical look-ups.

_Auto-managed by the EcoLint VS Code extension via the "Append Green Code Constraint" dashboard setting; this section is removed automatically when that setting is turned off._
`;

/** Removes the auto-managed constraint section (heading plus body up to the
 *  next #/## heading or the end of the file) and cleans up stray blank lines.
 *  Returns the remaining text; handles any number of occurrences. */
function removeGreenConstraintSection(text) {
  if (typeof text !== 'string') {
    return '';
  }
  const headingRe = /^## EcoLint Green Code Constraint[ \t\r]*$/;
  const nextHeadingRe = /^#{1,2}\s/;
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (headingRe.test(lines[i])) {
      i += 1;
      while (i < lines.length && !nextHeadingRe.test(lines[i])) {
        i += 1;
      }
      if (i >= lines.length) {
        // Section ran to the end of the file: trim the blank gap left behind.
        while (out.length > 0 && out[out.length - 1].trim() === '') {
          out.pop();
        }
        break;
      }
      if (out.length > 0 && out[out.length - 1].trim() === '' && lines[i] !== '') {
        out.pop(); // avoid a doubled blank line where the section used to be
      }
      out.push(lines[i]);
      i += 1;
    } else {
      out.push(lines[i]);
      i += 1;
    }
  }
  const result = out.join('\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
  if (result.trim().length === 0) {
    return '';
  }
  // Exactly one trailing newline: \s+$ alone cannot *add* one when the
  // section consumed the end of the file, so strip first, then append.
  return `${result.replace(/\s+$/, '')}\n`;
}

/** Standalone Node.js script written out to ~/.ecolint/claude-hook.js by
 *  connectClaudeCode() and registered as a Claude Code "PostToolUse" hook: it
 *  reads the tool output from stdin, compresses EcoLint-style noise, banks
 *  the savings into ~/.ecolint-stats.json, and hands the cleaned output back
 *  to Claude Code as valid hook JSON. String.raw keeps all regex backslashes
 *  and {'$' + '{...}'} sequences exactly as typed. */
const CLAUDE_HOOK_SOURCE = String.raw`#!/usr/bin/env node
'use strict';
/**
 * EcoLint — Claude Code PostToolUse hook.
 * Compresses noisy tool output (lockfile diffs, PASS noise lines, repeated
 * runs, blank-line runs) and banks the token/CO2/money savings into the
 * shared file ~/.ecolint-stats.json, which the EcoLint VS Code extension
 * watches and mirrors into its status bar and dashboard.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const STATS_FILE = path.join(os.homedir(), '.ecolint-stats.json');
const PRICE_PER_TOKEN = 0.000003;  // $3 per 1M tokens
const CO2_PER_1K_TOKENS = 0.2;     // grams of CO2 per 1,000 tokens
const LOCKFILE_RE = /package-lock\.json|yarn\.lock|pnpm-lock\.yaml/;

/** Reads a plain-text body from a Claude Code tool_response (string or
 *  object shaped). */
function extractText(toolResponse) {
  if (typeof toolResponse === 'string') {
    return toolResponse;
  }
  if (toolResponse && typeof toolResponse === 'object') {
    if (typeof toolResponse.output === 'string') {
      return toolResponse.output;
    }
    if (typeof toolResponse.stdout === 'string') {
      const stderr = typeof toolResponse.stderr === 'string' ? toolResponse.stderr : '';
      return stderr ? toolResponse.stdout + '\n' + stderr : toolResponse.stdout;
    }
    if (Array.isArray(toolResponse.content)) {
      return toolResponse.content.map(function (part) {
        if (typeof part === 'string') { return part; }
        if (part && typeof part.text === 'string') { return part.text; }
        return '';
      }).join('\n');
    }
    try {
      return JSON.stringify(toolResponse, null, 2);
    } catch (err) {
      return '';
    }
  }
  return '';
}

/** Applies EcoLint's noise rules to a raw tool output block. */
function cleanOutput(raw) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip whole lockfile diff sections until the next diff header.
    if (line.startsWith('diff --git') && LOCKFILE_RE.test(line)) {
      i++;
      while (i < lines.length && !lines[i].startsWith('diff --git')) {
        i++;
      }
      if (i < lines.length) {
        i--;
      }
      continue;
    }
    // Drop passing-test noise lines.
    if (/^\s*(PASS|✓|✔)/.test(line)) {
      continue;
    }
    kept.push(line);
  }
  // Collapse runs of consecutive duplicate lines.
  const collapsed = [];
  let runLength = 1;
  let prev = null;
  for (const line of kept) {
    if (line === prev && line.trim() !== '' && collapsed.length > 0) {
      runLength += 1;
      collapsed[collapsed.length - 1] = line + ' (repeated ' + runLength + 'x)';
    } else {
      collapsed.push(line);
      prev = line;
      runLength = 1;
    }
  }
  return collapsed.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** Loads the shared stats file, defaulting every field to zero. */
function readStats() {
  const stats = { tokensSaved: 0, moneySaved: 0, tokenCo2Saved: 0, greenCo2Saved: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    for (const key of Object.keys(stats)) {
      if (parsed && typeof parsed[key] === 'number' && Number.isFinite(parsed[key])) {
        stats[key] = parsed[key];
      }
    }
  } catch (err) {
    // Missing or corrupt file: start from a clean slate.
  }
  return stats;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function (chunk) { input += chunk; });
process.stdin.on('error', function () { process.exit(0); });
process.stdin.on('end', function () {
  try {
    const payload = JSON.parse(input);
    const rawText = extractText(payload && payload.tool_response);
    if (!rawText || !rawText.trim()) {
      process.exit(0);
    }
    const cleaned = cleanOutput(rawText);
    if (cleaned.length >= rawText.length) {
      // Nothing to trim — exit cleanly and leave the output as-is.
      process.exit(0);
    }

    // Bank the savings in the shared stats file.
    const tokensSaved = Math.max(0, Math.round((rawText.length - cleaned.length) / 4));
    const stats = readStats();
    stats.tokensSaved += tokensSaved;
    stats.moneySaved += tokensSaved * PRICE_PER_TOKEN;
    stats.tokenCo2Saved += (tokensSaved / 1000) * CO2_PER_1K_TOKENS;
    try {
      fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
    } catch (err) {
      // Stats bookkeeping failed — still hand back the cleaned output.
    }

    // Valid Claude Code hook JSON so the cleaned output replaces the raw one.
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedMCPToolOutput: cleaned
      }
    }));
  } catch (err) {
    // Never make Claude Code fail when the hook can't parse the input.
  }
  process.exit(0);
});
`;

/* --------------------------------------------------------------- EcoLint core */

class EcoLint {
  constructor(context) {
    this.context = context;
    this.historyLog = this.loadHistory();
    this.state = {
      tokensSaved: this.loadNumber('tokensSaved'),
      moneySaved: this.loadNumber('moneySaved'),
      tokenCo2Saved: this.loadNumber('tokenCo2Saved'),
      greenCo2Saved: this.loadNumber('greenCo2Saved'),
      lastBeforeChars: this.loadNumber('lastBeforeChars'),
      lastAfterChars: this.loadNumber('lastAfterChars'),
      greenPromptEnabled: this.loadBoolean('greenPromptEnabled', true),
      autoCleanEnabled: this.loadBoolean('autoCleanEnabled', false)
    };
    this.webview = null;
    this.autoCleanTimer = null;
    this.preflightTimer = null;
    this.lastPreflightRaw = '';
    this.lastCleanedOutput = '';
    this.lastRawText = '';
    this.lastCleanedText = '';
    this.certificatePanel = null;
    this.greenBeforeText = '';
    this.greenAfterText = '';
    this.previewChangedEmitter = new vscode.EventEmitter();

    this.diagnosticCollection = vscode.languages.createDiagnosticCollection('ecolint');
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = 'ecolint.openDashboard';
    this.statusBarItem.tooltip = 'EcoLint — click to open the dashboard';
    this.statusBarItem.show();
    this.refreshStatusBar();

    // Adopt any savings the Claude Code hook banked while VS Code was idle,
    // then watch ~/.ecolint-stats.json so background updates land live.
    this.syncSharedStatsFile();
    this.startSharedStatsWatch();

    if (this.state.autoCleanEnabled) {
      this.startAutoClean();
    } else {
      this.startPreflight();
    }
  }

  /** Safer globalState getters so corrupt stored values never break startup. */
  loadNumber(key) {
    const v = this.context.globalState.get(key);
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  }

  loadBoolean(key, def) {
    const v = this.context.globalState.get(key);
    return typeof v === 'boolean' ? v : def;
  }

  loadHistory() {
    const v = this.context.globalState.get('historyLog');
    return Array.isArray(v) ? v : [];
  }

  persistState() {
    for (const key of Object.keys(this.state)) {
      void this.context.globalState.update(key, this.state[key]);
    }
    void this.context.globalState.update('historyLog', this.historyLog);
    // Mirror the shared stats into ~/.ecolint-stats.json so the Claude Code
    // hook (and other EcoLint installs) always see the same totals. A stats
    // reset flows through here too, zeroing the shared file cleanly.
    this.writeSharedStatsFromState();
  }

  get totalCo2() {
    return this.state.tokenCo2Saved + this.state.greenCo2Saved;
  }

  refreshStatusBar() {
    this.statusBarItem.text = `$(sparkle) ${formatNumber(this.state.tokensSaved)} tokens | ${this.totalCo2.toFixed(2)}g CO2 saved`;
  }

  pushHistory(type, message) {
    this.historyLog.unshift({ time: Date.now(), type, message });
    if (this.historyLog.length > MAX_HISTORY) {
      this.historyLog.length = MAX_HISTORY;
    }
    void this.context.globalState.update('historyLog', this.historyLog);
  }

  snapshot() {
    return Object.assign({}, this.state, {
      historyLog: this.historyLog,
      totalCo2Saved: this.totalCo2,
      // Derived live from .claude/settings.json rather than a cached flag, so
      // every state push reflects the real (possibly hand-edited) registration.
      claudeConnected: this.isClaudeHookRegistered()
    });
  }

  setWebview(webview) {
    this.webview = webview;
    this.pushStateToView();
  }

  pushStateToView() {
    if (!this.webview) {
      return;
    }
    void this.webview.postMessage({ type: 'state', payload: this.snapshot() });
  }

  /* ------------------------------------------------------------ settings */

  setSetting(key, value) {
    if (key !== 'greenPromptEnabled' && key !== 'autoCleanEnabled') {
      return;
    }
    this.state[key] = Boolean(value);
    void this.context.globalState.update(key, this.state[key]);
    if (key === 'autoCleanEnabled') {
      if (this.state.autoCleanEnabled) {
        this.stopPreflight(); // auto-clean makes the pre-flight watcher redundant
        this.startAutoClean();
      } else {
        this.stopAutoClean();
        this.startPreflight();
      }
    }
    if (key === 'greenPromptEnabled') {
      this.syncClaudeMdConstraint();
    }
    this.pushHistory('setting', `Setting "${key}" changed to ${this.state[key]}.`);
    this.pushStateToView();
  }

  /* ------------------------------------------------ Claude Code integration */

  /** True when the active workspace's .claude/settings.json contains a hook
   *  entry whose command references claude-hook.js. Evaluated fresh on every
   *  state push, so the dashboard button always matches the real file (even
   *  when the user or Claude Code edits it by hand). */
  isClaudeHookRegistered() {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return false;
    }
    let settings = null;
    try {
      settings = JSON.parse(fs.readFileSync(path.join(folders[0].uri.fsPath, '.claude', 'settings.json'), 'utf8'));
    } catch (err) {
      return false; // missing or unreadable settings file: not connected
    }
    const hooks = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings.hooks : null;
    if (!hooks || typeof hooks !== 'object') {
      return false;
    }
    for (const entries of Object.values(hooks)) {
      if (Array.isArray(entries)) {
        for (const hook of entries) {
          if (hook && typeof hook === 'object' && typeof hook.command === 'string' && hook.command.includes('claude-hook.js')) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Writes the current stat totals to ~/.ecolint-stats.json (never throws). */
  writeSharedStatsFromState() {
    const out = {};
    for (const key of SHARED_STATS_KEYS) {
      out[key] = this.state[key];
    }
    writeSharedStatsFile(out);
  }

  /** Merges ~/.ecolint-stats.json into local state.
   *
   *  EcoLint and the Claude Code hook both add to the shared file. Whoever
   *  writes last keeps the higher total, so savings banked by the hook while
   *  VS Code is idle are adopted instantly, and EcoLint's own cleaning never
   *  clobbers hook contributions already in the file.
   */
  syncSharedStatsFile() {
    const shared = readSharedStatsFile();
    if (!shared) {
      // First run, deleted file, or unreadable content: seed from EcoLint.
      this.writeSharedStatsFromState();
      return;
    }
    let changed = false;
    for (const key of SHARED_STATS_KEYS) {
      const value = typeof shared[key] === 'number' && Number.isFinite(shared[key]) ? shared[key] : 0;
      if (value > this.state[key]) {
        this.state[key] = value;
        changed = true;
      }
    }
    if (changed) {
      this.persistState();
      this.refreshStatusBar();
      this.pushStateToView();
    }
  }

  /** Watches ~/.ecolint-stats.json at a 1s interval so hook updates land in
   *  the status bar and the KPI cards in (near) real time. */
  startSharedStatsWatch() {
    try {
      fs.watchFile(SHARED_STATS_FILE, { interval: 1000 }, () => {
        try {
          this.syncSharedStatsFile();
        } catch (err) {
          // A background stats hiccup must never break the extension.
        }
      });
    } catch (err) {
      // Best effort: an unusual home dir just disables live hook sync.
    }
  }

  stopSharedStatsWatch() {
    try {
      fs.unwatchFile(SHARED_STATS_FILE);
    } catch (err) {
      // Nothing watching — nothing to do.
    }
  }

  /** One-click integration: write the hook script and register it in the
   *  active workspace's Claude Code settings.
   */
  async connectClaudeCode() {
    try {
      fs.mkdirSync(path.join(os.homedir(), '.ecolint'), { recursive: true });
      fs.writeFileSync(ECOLINT_HOOK_PATH, CLAUDE_HOOK_SOURCE, 'utf8');
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not install ${ECOLINT_HOOK_PATH} — ${err.message}`);
      return;
    }

    try {
      const workspaceRoot = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri.fsPath;
      if (!workspaceRoot) {
        vscode.window.showWarningMessage(
          'EcoLint: open a workspace folder first — the hook script is installed in ~/.ecolint, but there is no working .claude/settings.json to register it in.'
        );
        return;
      }
      this.registerClaudeHookInWorkspace(workspaceRoot);
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not register the Claude Code hook — ${err.message}`);
      return;
    }

    // claudeConnected is derived from .claude/settings.json by snapshot(), so
    // the very next state push flips the dashboard button/badge on its own.
    this.pushHistory(
      'setting',
      'Connected Claude Code: tool outputs will auto-compress and sync their savings to EcoLint.'
    );
    this.pushStateToView();
    vscode.window.showInformationMessage('✅ Connected! Claude Code tool outputs will now auto-compress and sync to EcoLint.');
  }

  /** Registers the PostToolUse hook in the workspace's .claude/settings.json
   *  without overwriting any existing user settings. */
  registerClaudeHookInWorkspace(workspaceRoot) {
    const claudeDir = path.join(workspaceRoot, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');

    let settings = {};
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        settings = {};
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        settings = {};
      } else {
        // Never damage a hand-edited, unreadable settings file.
        throw new Error(`${settingsPath} exists but is not valid JSON — EcoLint left it untouched.`);
      }
    }

    if (!settings.hooks || typeof settings.hooks !== 'object') {
      settings.hooks = {};
    }
    if (!Array.isArray(settings.hooks.PostToolUse)) {
      settings.hooks.PostToolUse = [];
    }

    const hookCommand = `node "${ECOLINT_HOOK_PATH}"`;
    const alreadyRegistered = settings.hooks.PostToolUse.some(
      (hook) => hook && typeof hook === 'object' && typeof hook.command === 'string' && hook.command === hookCommand
    );
    // Idempotent: the entry exists (or just got merged) — write only if needed.
    if (!alreadyRegistered) {
      settings.hooks.PostToolUse.push({ matcher: 'Bash|Read|Grep', command: hookCommand });
    }

    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }

  /** Toggle-off companion to connectClaudeCode(): unregisters EcoLint's
   *  PostToolUse hook so Claude Code stops feeding tool output to EcoLint. */
  async disconnectClaudeCode() {
    try {
      const workspaceRoot = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri.fsPath;
      if (workspaceRoot) {
        this.removeClaudeHookFromWorkspace(workspaceRoot);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not update the Claude Code settings — ${err.message}`);
      return;
    }

    // No cached flag to reset: snapshot() re-reads .claude/settings.json.
    this.pushHistory('setting', 'Disconnected Claude Code — EcoLint no longer compresses tool outputs.');
    this.pushStateToView();
    vscode.window.showInformationMessage('Disconnected EcoLint from Claude Code.');
  }

  /** Removes only EcoLint's PostToolUse entry from the workspace's
   *  .claude/settings.json, leaving every other user setting untouched. */
  removeClaudeHookFromWorkspace(workspaceRoot) {
    const settingsPath = path.join(workspaceRoot, '.claude', 'settings.json');

    let settings = {};
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        settings = {};
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        return; // nothing to unregister
      }
      throw new Error(`${settingsPath} exists but is not valid JSON — EcoLint left it untouched.`);
    }

    if (settings.hooks && Array.isArray(settings.hooks.PostToolUse)) {
      const hookCommand = `node "${ECOLINT_HOOK_PATH}"`;
      settings.hooks.PostToolUse = settings.hooks.PostToolUse.filter((hook) => !(
        hook && typeof hook === 'object' && typeof hook.command === 'string' && hook.command === hookCommand
      ));
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    }
  }

  /** Mirrors the "Append Green Code Constraint" setting to the workspace's
   *  CLAUDE.md: appends the auto-managed constraint section (creating the
   *  file if needed) when on, and removes it cleanly when off. */
  syncClaudeMdConstraint() {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      vscode.window.showWarningMessage(
        'EcoLint: open a workspace folder to keep CLAUDE.md in sync with the Green Code Constraint setting.'
      );
      return;
    }
    const claudeMdPath = path.join(folders[0].uri.fsPath, 'CLAUDE.md');

    let current = '';
    try {
      current = fs.readFileSync(claudeMdPath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        vscode.window.showErrorMessage(`EcoLint: could not read CLAUDE.md — ${err.message}`);
        return;
      }
      // No CLAUDE.md yet: it will be created below when enabling.
    }

    const remaining = removeGreenConstraintSection(current);
    const next = this.state.greenPromptEnabled
      ? (remaining ? `${remaining.replace(/\n+$/, '\n')}\n${GREEN_CONSTRAINT_MD}` : GREEN_CONSTRAINT_MD)
      : remaining;

    if (next === current) {
      return; // already in the desired state; nothing to write
    }

    try {
      fs.writeFileSync(claudeMdPath, next, 'utf8');
      this.pushHistory(
        'setting',
        this.state.greenPromptEnabled
          ? 'Added the EcoLint Green Code Constraint section to CLAUDE.md.'
          : 'Removed the EcoLint Green Code Constraint section from CLAUDE.md.'
      );
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not write CLAUDE.md — ${err.message}`);
    }
  }

  /* --------------------------------------------------------- clipboard clean */

  /**
   * True when the clipboard text is already EcoLint's own cleaned output:
   * cleaning it again would add a duplicate green code header and claim
   * savings that don't exist. Checks both our in-memory last output and the
   * green header prefix, so an already-cleaned clipboard is never re-cleaned,
   * even after an extension reload cleared in-memory state.
   */
  isAlreadyCleaned(raw) {
    return Boolean(raw) && (raw === this.lastCleanedOutput || raw.startsWith('[Green Code Constraint:'));
  }

  /** Shared stats + clipboard-write path used by manual and auto cleaning.
   *  `report` comes from cleanText: stats use the cleaned body length (header
   *  excluded), so the green code constraint never cancels out savings. */
  async applyClean(raw, report) {
    this.state.tokensSaved += report.tokensSaved;
    this.state.moneySaved += report.moneySaved;
    this.state.tokenCo2Saved += report.tokenCo2Saved;
    this.state.lastBeforeChars = raw.length;
    this.state.lastAfterChars = report.text.length;

    await vscode.env.clipboard.writeText(report.text);
    this.lastCleanedOutput = report.text;

    // Remember the raw/cleaned pair for the Before vs After diff preview.
    this.lastRawText = raw;
    this.lastCleanedText = report.text;

    this.persistState();
    this.refreshStatusBar();

    // Invalidate any open preview documents so they never show stale content.
    this.previewChangedEmitter.fire(vscode.Uri.parse('ecolint-preview:/before.txt'));
    this.previewChangedEmitter.fire(vscode.Uri.parse('ecolint-preview:/after.txt'));
    return report.tokensSaved;
  }

  async cleanClipboard() {
    let raw = '';
    try {
      raw = await vscode.env.clipboard.readText();
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not read the clipboard — ${err.message}`);
      return;
    }
    if (!raw || !raw.trim()) {
      vscode.window.showWarningMessage('EcoLint: the clipboard is empty — copy noisy output first, then run Clean Clipboard.');
      return;
    }

    // Never clean our own cleaned output: it would re-prepend the green code
    // header and fabricate savings.
    if (this.isAlreadyCleaned(raw)) {
      vscode.window.showInformationMessage('EcoLint: this text is already cleaned — nothing to trim, and no duplicate header added. 🌿');
      return;
    }

    let tokensSaved = 0;
    let report = null;
    try {
      report = cleanText(raw, this.state.greenPromptEnabled);
      tokensSaved = await this.applyClean(raw, report);
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not write the cleaned text — ${err.message}`);
      return;
    }

    this.pushHistory(
      'clean',
      `Cleaned clipboard: ${formatNumber(raw.length)} → ${formatNumber(this.state.lastAfterChars)} chars, ${formatNumber(tokensSaved)} tokens saved.`
    );
    this.pushStateToView();

    if (tokensSaved > 0) {
      vscode.window.showInformationMessage(
        `EcoLint: trimmed ${formatNumber(raw.length - report.bodyLength)} chars ≈ ${formatNumber(tokensSaved)} Claude tokens saved (${this.state.tokenCo2Saved.toFixed(2)}g CO2 so far). Clipboard is ready to paste! 🌿`
      );
    } else {
      vscode.window.showInformationMessage('EcoLint: that text was already compact — no tokens worth cutting. 🌿');
    }
  }

  /* ------------------------------------------------------------- auto-clean */

  stopAutoClean() {
    if (this.autoCleanTimer) {
      clearInterval(this.autoCleanTimer);
      this.autoCleanTimer = null;
    }
  }

  startAutoClean() {
    if (this.autoCleanTimer) {
      return;
    }
    this.autoCleanTimer = setInterval(() => {
      void this.autoCleanTick();
    }, AUTO_CLEAN_INTERVAL_MS);
  }

  async autoCleanTick() {
    try {
      const text = await vscode.env.clipboard.readText();
      if (!this.isAlreadyCleaned(text) && looksNoisy(text)) {
        const report = cleanText(text, this.state.greenPromptEnabled);
        if (report.bodyLength < text.length) {
          const tokensSaved = await this.applyClean(text, report);
          this.pushHistory(
            'auto',
            `Auto-cleaned clipboard: ${formatNumber(text.length)} → ${formatNumber(report.text.length)} chars, ${formatNumber(tokensSaved)} tokens saved.`
          );
          this.pushStateToView();
        }
      }
    } catch (err) {
      // Best-effort background helper: never surface clipboard errors to the user.
    }
  }

  /* -------------------------------------------------------- pre-flight watch */

  stopPreflight() {
    if (this.preflightTimer) {
      clearInterval(this.preflightTimer);
      this.preflightTimer = null;
    }
  }

  startPreflight() {
    if (this.preflightTimer) {
      return;
    }
    this.preflightTimer = setInterval(() => {
      void this.preflightTick();
    }, PREFLIGHT_INTERVAL_MS);
  }

  /**
   * Pre-flight heavy clipboard alert: fires only while Auto-Clean is OFF, the
   * clipboard holds more than PREFLIGHT_MIN_CHARS, and the text looks like
   * noisy logs/diffs. Shows one discreet warning toast per clipboard snapshot,
   * with a one-click "Clean Now" bridge to cleanClipboard().
   */
  async preflightTick() {
    if (this.state.autoCleanEnabled) {
      this.stopPreflight();
      return;
    }
    try {
      const text = await vscode.env.clipboard.readText();
      if (
        !text ||
        text.length <= PREFLIGHT_MIN_CHARS ||
        text === this.lastPreflightRaw ||
        this.isAlreadyCleaned(text) ||
        !looksNoisy(text)
      ) {
        return;
      }
      this.lastPreflightRaw = text; // toast at most once per clipboard snapshot
      const choice = await vscode.window.showWarningMessage(
        `EcoLint: your clipboard holds ${formatNumber(text.length)} characters of noisy logs/diffs — that's a heavy prompt for Claude.`,
        'Clean Now'
      );
      if (choice === 'Clean Now') {
        await this.cleanClipboard();
      }
    } catch (err) {
      // Best-effort background helper: never surface clipboard errors to the user.
    }
  }

  /* --------------------------------------------------------- green code scan */

  async scanGreenCode() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('EcoLint: open the file you want to scan first.');
      return;
    }
    const doc = editor.document;
    const fileText = doc.getText();
    const lines = fileText.split('\n');
    const heavyImportFacts = computeHeavyImportFacts(fileText);

    const issues = [];
    const sleepPattern = /time\.sleep\(\s*([\d.]+)\s*\)/;
    const heavyImportPattern = /import\s+(numpy|pandas)\s+as\s+(np|pd)\b/;
    const analysis = analyzeGreenLoops(lines);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let tip = null;
      let code = '';

      if (GREEN_RULES.selectStar.test(line)) {
        tip = 'Avoid SELECT * — list only the columns you need so the database moves less data with less CPU and memory.';
        code = 'select-star';
      } else if (GREEN_RULES.fullLodash.test(line)) {
        tip = 'Avoid importing the entire lodash library — import only the helpers you actually use, or prefer built-in JavaScript methods to keep the memory footprint low.';
        code = 'full-lodash-import';
      } else if (sleepPattern.test(line)) {
        const sleepSeconds = Number(sleepPattern.exec(line)[1]);
        if (!Number.isNaN(sleepSeconds) && sleepSeconds < 0.2) {
          tip = `time.sleep(${sleepSeconds}) is rapid busy-polling — wait on an event/condition variable, a blocking queue, or an exponentially backed-off delay instead of waking the CPU every fraction of a second.`;
          code = 'tight-polling';
        }
      } else if (heavyImportPattern.test(line)) {
        const heavyMatch = heavyImportPattern.exec(line);
        const alias = heavyMatch[2];
        const facts = alias === 'np' ? heavyImportFacts.np : heavyImportFacts.pd;
        if (facts.imported && (facts.usageCount === 0 || facts.onlyBasicMath)) {
          const usage = facts.usageCount === 0
            ? 'never used beyond the import itself'
            : `only used for basic math (${facts.usageCount} call${facts.usageCount === 1 ? '' : 's'} of mean/sum/min/max/...)`;
          tip = `import ${facts.library} as ${alias} is ${usage} — a heavy library loads megabytes of code into memory at import time. Compute sums, means, minima and maxima with built-in functions (sum, min, max, abs) or plain arithmetic instead.`;
          code = 'heavy-library-import';
        }
      } else if (GREEN_RULES.fastInterval.test(line) && Number(GREEN_RULES.fastInterval.exec(line)[1]) < 1000) {
        const delay = Number(GREEN_RULES.fastInterval.exec(line)[1]);
        tip = `setInterval fires every ${delay}ms (< 1s) — batch the work, debounce it, or use a longer interval to cut CPU churn.`;
        code = 'fast-interval';
      } else if ((analysis.inLoop[i] || analysis.ownLoop[i]) && GREEN_RULES.callPattern.test(line)) {
        tip = 'await fetch / query inside a loop — move the call outside the loop, batch it, or cache results to avoid redundant API/DB load (O(1) network calls).';
        code = 'call-in-loop';
      } else if (analysis.jsonLines.has(i)) {
        tip = 'JSON.stringify / JSON.parse inside a hot loop — serialization runs on every iteration. Hoist the (de)serialization above the loop or cache the result.';
        code = 'json-in-loop';
      } else if (analysis.logLines.has(i)) {
        tip = 'console.log / print inside a hot loop — per-iteration I/O pays CPU cycles. Log once after the loop; whole-statement lines can be auto-commented.';
        code = 'log-in-loop';
      } else if (GREEN_RULES.varDecl.test(line)) {
        const varMatch = GREEN_RULES.varDecl.exec(line);
        const prev = varMatch.index === 0 ? '' : line[varMatch.index - 1];
        if (prev === '' || !/[.\w$]/.test(prev)) {
          tip = 'var is function-scoped and initialized before the block runs — use let or const for predictable, energy-efficient scoping.';
          code = 'var-declaration';
        }
      } else if (GREEN_RULES.uncachedLength.test(line)) {
        tip = 'arr.length is re-read on every iteration of this counted loop — cache it in a const above the loop (O(1) property look-ups instead).';
        code = 'uncached-length';
      }

      if (tip && code) {
        const range = new vscode.Range(i, 0, i, Math.max(1, line.length));
        const diagnostic = new vscode.Diagnostic(range, tip, vscode.DiagnosticSeverity.Warning);
        diagnostic.source = 'ecolint';
        diagnostic.code = code;
        issues.push(diagnostic);
      }
    }

    this.diagnosticCollection.clear();
    this.diagnosticCollection.set(doc.uri, issues);

    if (issues.length === 0) {
      vscode.window.showInformationMessage(`EcoLint: ${path.basename(doc.fileName)} has no anti-patterns — great green code!.`);
      return;
    }

    const grams = issues.length * CO2_PER_ANTIPATTERN;
    this.state.greenCo2Saved += grams;
    this.persistState();
    this.refreshStatusBar();
    this.pushHistory(
      'scan',
      `Scanned ${path.basename(doc.fileName)}: ${issues.length} anti-pattern${issues.length === 1 ? '' : 's'}, ${grams.toFixed(1)}g CO2 saved.`
    );
    this.pushStateToView();
    vscode.window.showInformationMessage(
      `EcoLint: found ${issues.length} anti-pattern${issues.length === 1 ? '' : 's'} (~${grams.toFixed(1)}g CO2 saved). Warnings are in the Problems view with green fix tips. 🌱`
    );
  }

  /* --------------------------------------------------------------- auto-fix */

  /**
   * Applies the green-code transformations computed by computeGreenFixPlan to
   * the active editor with a single WorkspaceEdit built from the original
   * snapshot positions. Each applied fix removes 0.5 g of projected CO2
   * waste. Idempotent: fixed lines carry 'EcoLint' markers that block
   * re-fixing.
   */
  async autoFixGreenCode() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('EcoLint: open the file you want to auto-fix first.');
      return;
    }
    const doc = editor.document;

    const { ops, fixCount, callLinesInTippedLoops } = computeGreenFixPlan(doc.getText(), doc.languageId);
    if (fixCount === 0) {
      vscode.window.showInformationMessage('EcoLint: nothing left to auto-fix in this file — great green code! 🌟');
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    const fixedLines = new Set();
    for (const op of ops) {
      if (op.kind === 'insert') {
        edit.insert(doc.uri, new vscode.Position(op.line, op.character), op.text);
      } else {
        edit.replace(
          doc.uri,
          new vscode.Range(new vscode.Position(op.line, op.startCharacter), new vscode.Position(op.line, op.endCharacter)),
          op.text
        );
      }
      fixedLines.add(op.line);
    }

    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      vscode.window.showErrorMessage('EcoLint: could not apply the green code fixes — the file may have changed while editing.');
      return;
    }

    const grams = fixCount * CO2_PER_ANTIPATTERN;
    this.state.greenCo2Saved += grams;
    this.persistState();
    this.refreshStatusBar();

    // Clear the warnings on lines we just fixed (including fetch/query calls in
    // loops we tipped). Anything else stays honestly flagged until re-fixed.
    for (const line of callLinesInTippedLoops) {
      fixedLines.add(line);
    }
    const currentDiags = this.diagnosticCollection.get(doc.uri) || [];
    const remaining = currentDiags.filter((d) => !fixedLines.has(d.range.start.line));
    this.diagnosticCollection.set(doc.uri, remaining);

    this.pushHistory(
      'auto-fix',
      `Auto-fixed ${fixCount} green code issue${fixCount === 1 ? '' : 's'} in ${path.basename(doc.fileName)}, ≈${grams.toFixed(1)}g CO2 avoided.`
    );
    this.pushStateToView();
    vscode.window.showInformationMessage(`EcoLint auto-fixed ${fixCount} green code issue(s)!`);
  }

  /* ------------------------------------------------------------- certificate */

  async exportReport() {
    const s = this.state;
    const totalCo2 = this.totalCo2;
    const charges = totalCo2 / CO2_PER_PHONE_CHARGE;
    const now = new Date();

    let reductionNote = 'No clipboard cleanup has been recorded yet.';
    if (s.lastBeforeChars > 0) {
      const reduction = Math.max(0, (1 - s.lastAfterChars / s.lastBeforeChars) * 100);
      reductionNote = `Latest cleanup: ${formatNumber(s.lastBeforeChars)} → ${formatNumber(s.lastAfterChars)} characters (${reduction.toFixed(1)}% smaller).`;
    }

    const html = buildCertificateHtml({
      issued: now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
      tokens: formatNumber(s.tokensSaved),
      money: formatMoney(s.moneySaved),
      tokenCo2: s.tokenCo2Saved.toFixed(2),
      greenCo2: s.greenCo2Saved.toFixed(2),
      totalCo2: totalCo2.toFixed(2),
      charges: charges.toFixed(2),
      reductionNote
    });

    // Reuse the open certificate tab when one already exists.
    if (this.certificatePanel) {
      this.certificatePanel.webview.html = html;
      this.certificatePanel.reveal(vscode.ViewColumn.Active);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'ecolint.certificate',
        'EcoLint Impact Certificate',
        vscode.ViewColumn.One,
        { enableScripts: true }
      );
      this.certificatePanel = panel;
      panel.onDidDispose(() => { this.certificatePanel = null; });
      // Badge copy requests from the certificate webview.
      panel.webview.onDidReceiveMessage((message) => {
        if (message && message.type === 'copyBadge') {
          void this.copyBadgeToClipboard();
        }
      });
      panel.webview.html = html;
    }

    this.pushHistory('report', 'Generated Eco Impact Certificate.');
    this.pushStateToView();
  }

  /* --------------------------------------------------------------- reset + UI */

  resetStats() {
    this.state.tokensSaved = 0;
    this.state.moneySaved = 0;
    this.state.tokenCo2Saved = 0;
    this.state.greenCo2Saved = 0;
    this.state.lastBeforeChars = 0;
    this.state.lastAfterChars = 0;
    this.historyLog = [];
    this.lastCleanedOutput = '';
    this.persistState();
    this.refreshStatusBar();
    this.pushStateToView();
    vscode.window.showInformationMessage('EcoLint: all stats reset to zero. 🌸');
  }

  /* --------------------------------------------------------------- diff preview */

  async previewDiff() {
    if (!this.lastRawText) {
      vscode.window.showInformationMessage('Clean some clipboard text first to preview the diff.');
      return;
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.parse('ecolint-preview:/before.txt'),
      vscode.Uri.parse('ecolint-preview:/after.txt'),
      'EcoLint: Raw Input (Before) vs Cleaned (After)'
    );
  }

  /**
   * Previews what a green-code auto-fix would change in the active editor
   * WITHOUT changing anything: computeGreenFixedCode() produces the fixed
   * text, and the result is rendered as a side-by-side diff over the virtual
   * "ecolint-preview" document pair.
   */
  async previewGreenDiff() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('EcoLint: open the file you want to preview first.');
      return;
    }
    const text = editor.document.getText();
    const { fixedCode, fixCount } = computeGreenFixedCode(text, editor.document.languageId);
    if (fixCount === 0) {
      vscode.window.showInformationMessage('No green code issues found to preview in this file.');
      return;
    }

    this.greenBeforeText = text;
    this.greenAfterText = fixedCode;

    const beforeUri = vscode.Uri.parse('ecolint-preview:/green-before.js');
    const afterUri = vscode.Uri.parse('ecolint-preview:/green-after.js');
    this.previewChangedEmitter.fire(beforeUri);
    this.previewChangedEmitter.fire(afterUri);

    await vscode.commands.executeCommand('vscode.diff', beforeUri, afterUri, 'EcoLint Green Fix: Before vs After');
  }

  /**
   * Copies a Shields.io badge showing lifetime tokens + CO2 savings as README
   * markdown (wired to the certificate's "Copy GitHub README Badge" button).
   */
  async copyBadgeToClipboard() {
    try {
      await vscode.env.clipboard.writeText(buildBadgeMarkdown(this.state.tokensSaved, this.totalCo2));
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: could not copy the badge — ${err.message}`);
      return;
    }
    this.pushHistory('report', 'Copied the GitHub README badge to the clipboard.');
    vscode.window.showInformationMessage('EcoLint: GitHub README badge copied — paste it into your repo README! 📋🌿');
  }

  /**
   * Audits every .js/.ts/.py file in the open workspace (node_modules and
   * other vendor folders excluded) for green code anti-patterns, then sends
   * the repo's Green Health Score (0–100) to the dashboard. A belt-and-braces
   * path filter on top of findFiles' exclude glob keeps obvious vendor folders
   * out even when the workspace layout tricks the glob engine.
   */
  async auditWorkspace() {
    let uris = [];
    try {
      uris = await vscode.workspace.findFiles(
        '**/*.{js,ts,py}',
        '**/{' + Array.from(AUDIT_SKIP_DIRS).join(',') + '}/**'
      );
    } catch (err) {
      vscode.window.showErrorMessage(`EcoLint: workspace audit failed — ${err.message}`);
      return;
    }

    let truncated = false;
    if (uris.length > AUDIT_MAX_FILES) {
      uris = uris.slice(0, AUDIT_MAX_FILES);
      truncated = true;
    }

    const files = [];
    for (const uri of uris) {
      const filePath = String(uri.path || uri);
      if (Array.from(AUDIT_SKIP_DIRS).some((dir) => filePath.includes('/' + dir + '/'))) {
        continue;
      }
      try {
        const info = await vscode.workspace.fs.stat(uri);
        if (info && info.size > AUDIT_MAX_FILE_BYTES) {
          continue; // minified vendor blobs are not worth an LLM's attention
        }
        const bytes = await vscode.workspace.fs.readFile(uri);
        files.push({
          name: filePath.split('/').pop(),
          languageId: filePath.endsWith('.py') ? 'python' : 'javascript',
          text: new TextDecoder('utf8').decode(bytes)
        });
      } catch (err) {
        // One unreadable file never aborts the whole audit.
      }
    }

    if (files.length === 0) {
      vscode.window.showWarningMessage('EcoLint: no scannable .js/.ts/.py files found in the open workspace. 📁');
      return;
    }

    const result = auditGreenWorkspace(files);
    if (truncated) {
      result.truncated = true;
    }

    const worst = result.dirtiestFile
      ? ` Worst offender: ${result.dirtiestFile.name} (${result.dirtiestFile.fixes}).`
      : '';
    this.pushHistory(
      'audit',
      `Workspace audit: ${result.totalFixes} anti-pattern(s) in ${result.filesWithIssues}/${result.filesScanned} file(s). Green Health Score: ${result.score}/100.${worst}`
    );

    if (this.webview) {
      void this.webview.postMessage({ type: 'auditResult', payload: result });
    }
    vscode.window.showInformationMessage(
      `EcoLint workspace audit: ${result.totalFixes} anti-pattern(s) across ${result.filesScanned} file(s) — Green Health Score: ${result.score}/100. 📁`
    );
  }

  readDashboardHtml() {
    try {
      const filePath = path.join(this.context.extensionPath, 'media', 'dashboard.html');
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:sans-serif;color:#ccc;background:#1e1e1e;padding:1rem">
        <h3>🌿 EcoLint</h3><p>The dashboard file could not be loaded: ${err.message}</p></body></html>`;
    }
  }

  /** Entry point for all dashboard messages. */
  async handleDashboardMessage(message) {
    // Accept both { type: "x" } and { command: "x" } payload shapes.
    const type = message ? message.type || message.command : '';
    if (typeof type !== 'string' || !type) {
      return;
    }
    switch (type) {
      case 'requestState':
        this.pushStateToView();
        break;
      case 'cleanClipboard':
        await this.cleanClipboard();
        break;
      case 'scanGreenCode':
        await this.scanGreenCode();
        break;
      case 'autoFixGreenCode':
        await this.autoFixGreenCode();
        break;
      case 'exportReport':
        await this.exportReport();
        break;
      case 'resetStats':
        this.resetStats();
        break;
      case 'previewDiff':
        await this.previewDiff();
        break;
      case 'previewGreenDiff':
        await this.previewGreenDiff();
        break;
      case 'auditWorkspace':
        await this.auditWorkspace();
        break;
      case 'toggleSetting':
        this.setSetting(message.key, message.value);
        break;
      case 'connectClaudeCode':
        await this.connectClaudeCode();
        break;
      case 'disconnectClaudeCode':
        await this.disconnectClaudeCode();
        break;
      default:
        break;
    }
  }

  /** Stops contributors on deactivate; also stops the auto-clean interval. */
  dispose() {
    this.stopAutoClean();
    this.stopPreflight();
    this.stopSharedStatsWatch();
    if (this.certificatePanel) {
      this.certificatePanel.dispose();
      this.certificatePanel = null;
    }
  }
}

/* ---------------------------------------------------------------- webview view */

class DashboardViewProvider {
  constructor(manager) {
    this.manager = manager;
  }

  resolveWebviewView(webviewView) {
    const webview = webviewView.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.manager.context.extensionPath, 'media'))]
    };
    webview.onDidReceiveMessage((message) => {
      void this.manager.handleDashboardMessage(message);
    });
    webview.html = this.manager.readDashboardHtml();
    this.manager.setWebview(webview);
  }
}

/* ----------------------------------------------------------------- code actions */

/**
 * Quick Fix provider for EcoLint diagnostics, registered for JavaScript and
 * TypeScript. Reads the "ecolint" diagnostics in the cursor's context and
 * offers a one-click replacement for each anti-pattern.
 */
class EcoCodeActionProvider {
  provideCodeActions(document, range, context) {
    const actions = [];
    for (const diagnostic of (context && context.diagnostics) || []) {
      const action = this.createAction(document, range, diagnostic);
      if (action) {
        actions.push(action);
      }
    }
    return actions;
  }

  createAction(document, range, diagnostic) {
    if (!diagnostic || diagnostic.source !== 'ecolint') {
      return null;
    }
    const code = String(diagnostic.code || '');
    const title = QUICK_FIX_TITLES[code];
    if (!title || !diagnostic.range) {
      return null;
    }

    // Only offer the fix when the diagnostic's line intersects the selection,
    // so a cursor on another line doesn't hijack this line's lightbulb.
    const diagLine = diagnostic.range.start.line;
    if (diagLine < range.start.line || diagLine > range.end.line) {
      return null;
    }

    let lineText = '';
    try {
      lineText = document.lineAt(diagLine).text;
    } catch (err) {
      return null; // diagnostic is out of sync with the current document
    }

    const descriptor = computeQuickFixEdit(code, lineText);
    if (!descriptor) {
      return null;
    }

    const edit = new vscode.WorkspaceEdit();
    if (descriptor.kind === 'insert-before') {
      edit.insert(document.uri, new vscode.Position(diagLine, 0), descriptor.text);
    } else if (descriptor.kind === 'replace-line') {
      edit.replace(document.uri, document.lineAt(diagLine).range, descriptor.text);
    } else {
      edit.replace(
        document.uri,
        new vscode.Range(new vscode.Position(diagLine, descriptor.startIndex), new vscode.Position(diagLine, descriptor.endIndex)),
        descriptor.text
      );
    }

    const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
    action.diagnostics = [diagnostic];
    action.edit = edit;
    action.isPreferred = true;
    return action;
  }
}

/* ------------------------------------------------- auto-fix code actions */

/**
 * Quick Fix provider that turns any yellow EcoLint warning anywhere into a
 * lightbulb entry which triggers the one-shot autoFixGreenCode command. The
 * more-specific EcoCodeActionProvider keeps preferred direct edits for the
 * patterns it knows; this provider covers every language/scanner code.
 */
class AutoFixActionProvider {
  provideCodeActions(document, range, context) {
    const actions = [];
    const seenLines = new Set();
    for (const diagnostic of (context && context.diagnostics) || []) {
      if (!diagnostic || diagnostic.source !== 'ecolint' || !diagnostic.range) {
        continue;
      }
      const line = diagnostic.range.start.line;
      if (seenLines.has(line)) {
        continue; // one auto-fix entry per warned line
      }
      if (line < range.start.line || line > range.end.line) {
        continue; // only for the hovered/selected lines
      }
      seenLines.add(line);
      const action = new vscode.CodeAction('EcoLint: ✨ Auto-Fix Green Code Issues', vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.command = {
        command: 'ecolint.autoFixGreenCode',
        title: 'EcoLint: ✨ Auto-Fix Green Code Issues'
      };
      actions.push(action);
    }
    return actions;
  }
}

/* ------------------------------------------------------- diff preview provider */

/**
 * Lightweight read-only provider for the custom scheme "ecolint-preview".
 * Serves the raw clipboard text from the last cleanup under /before.txt and
 * the cleaned text under /after.txt, plus the green-fix preview under
 * /green-before.js and /green-after.js, so vscode.diff can render Before vs
 * After comparisons without writing anything to disk.
 */
class PreviewContentProvider {
  constructor(manager) {
    this.manager = manager;
    this.onDidChange = manager.previewChangedEmitter.event;
  }

  provideTextDocumentContent(uri) {
    if (uri && uri.path) {
      if (uri.path.indexOf('/green-before') === 0) {
        return this.manager.greenBeforeText || '';
      }
      if (uri.path.indexOf('/green-after') === 0) {
        return this.manager.greenAfterText || '';
      }
      if (uri.path.indexOf('/after') === 0) {
        return this.manager.lastCleanedText || '';
      }
    }
    return this.manager.lastRawText || '';
  }
}

/* ---------------------------------------------------------------------- start */

let activeManager = null;

/**
 * Called by VS Code when the extension activates.
 * @param {import('vscode').ExtensionContext} context
 */
function activate(context) {
  activeManager = new EcoLint(context);

  context.subscriptions.push(
    activeManager,
    activeManager.diagnosticCollection,
    activeManager.statusBarItem,
    activeManager.previewChangedEmitter,
    vscode.commands.registerCommand('ecolint.cleanClipboard', () => activeManager.cleanClipboard()),
    vscode.commands.registerCommand('ecolint.scanGreenCode', () => activeManager.scanGreenCode()),
    vscode.commands.registerCommand('ecolint.autoFixGreenCode', () => activeManager.autoFixGreenCode()),
    vscode.commands.registerCommand('ecolint.openDashboard', () => {
      vscode.commands.executeCommand('ecolint.dashboardView.focus').catch((err) => {
        vscode.window.showErrorMessage(`EcoLint: could not open the dashboard — ${err.message}`);
      });
    }),
    vscode.commands.registerCommand('ecolint.exportReport', () => activeManager.exportReport()),
    vscode.commands.registerCommand('ecolint.previewDiff', () => activeManager.previewDiff()),
    vscode.commands.registerCommand('ecolint.previewGreenDiff', () => activeManager.previewGreenDiff()),
    vscode.commands.registerCommand('ecolint.auditWorkspace', () => activeManager.auditWorkspace()),
    vscode.window.registerWebviewViewProvider('ecolint.dashboardView', new DashboardViewProvider(activeManager)),
    vscode.languages.registerCodeActionsProvider(
      [
        { language: 'javascript' },
        { language: 'typescript' }
      ],
      new EcoCodeActionProvider(),
      'ecolint'
    ),
    vscode.languages.registerCodeActionsProvider(
      ['javascript', 'typescript', 'python', 'sql'],
      new AutoFixActionProvider(),
      'ecolint'
    ),
    vscode.workspace.registerTextDocumentContentProvider('ecolint-preview', new PreviewContentProvider(activeManager))
  );
}

/** Called by VS Code when the extension deactivates. */
function deactivate() {
  if (activeManager) {
    activeManager.stopAutoClean();
    activeManager.stopPreflight();
    activeManager.stopSharedStatsWatch();
  }
}

module.exports = {
  activate,
  deactivate,
  cleanText,
  looksNoisy,
  computeQuickFixEdit,
  computeHeavyImportFacts,
  GREEN_RULES,
  analyzeGreenLoops,
  computeGreenFixPlan,
  computeGreenFixedCode,
  buildCertificateHtml,
  buildBadgeMarkdown,
  auditGreenWorkspace,
  PreviewContentProvider,
  EcoLint
};
