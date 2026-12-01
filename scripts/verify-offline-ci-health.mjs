#!/usr/bin/env node
// Offline CI hygiene checker. It reads files only: no network and no packages.
//
// Workflow files:
//   unpinned-uses — a `uses:` ref must be a 40-hex commit SHA, or a local path
//     that starts with `./`. Tags, branches, and short SHAs are unpinned.
//   missing-job-timeout — every job needs its own `timeout-minutes`. A timeout
//     on a step does not cover the job. Reusable-workflow callers are jobs too.
//   npm-without-ignore-scripts — `npm ci` and `npm publish` must pass
//     `--ignore-scripts` (and not turn it back off). `npm install` is not checked.
// Test files named `*.test.*` or `*.spec.*`:
//   focused-test — `.only(`, `.only.each(`, `fit(`, and `fdescribe(` in code.
//     The same text inside a comment, string, template, or regex is not a marker.
//
// Usage:
//   node scripts/verify-offline-ci-health.mjs [--json] [--workflows <path>] [--tests <path>]
// Exit 0 when there is nothing to report, 1 when there is, and 2 when the
// arguments or a path cannot be read. With no path flags, `.github/workflows`
// and `test` are read from the working directory. Passing only one flag does
// not scan the other tree.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const RULE_UNPINNED_USES = "unpinned-uses";
export const RULE_MISSING_JOB_TIMEOUT = "missing-job-timeout";
export const RULE_NPM_WITHOUT_IGNORE_SCRIPTS = "npm-without-ignore-scripts";
export const RULE_FOCUSED_TEST = "focused-test";

const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", "coverage"]);
const NPM_OPTIONS_WITH_VALUE = new Set([
  "--prefix", "-C", "--workspace", "-w", "--registry", "--cache", "--userconfig",
  "--globalconfig", "--omit", "--include", "--script-shell", "--scope", "--otp",
  "--tag", "--depth", "--loglevel", "--logs-max", "--fetch-retries", "--fetch-retry-factor",
  "--fetch-retry-mintimeout", "--fetch-retry-maxtimeout", "--fetch-timeout", "--before",
  "--umask", "--tmp", "--init-module",
]);
const REGEX_PREFIX = new Set(["(", "[", "{", ":", ",", ";", "=", "!", "?", "&", "|", "~", "^", "<", ">", "+", "*", "%", "-"]);
const REGEX_KEYWORDS = new Set(["return", "throw", "case", "typeof", "void", "delete", "in", "of", "do", "else", "yield", "await"]);
const HELP = `usage: verify-offline-ci-health.mjs [--json] [--workflows <file-or-dir>] [--tests <file-or-dir>]

Checks GitHub Actions workflows for unpinned uses refs, jobs without
timeout-minutes, and npm ci / npm publish without --ignore-scripts.
Checks *.test.* and *.spec.* files for focused markers (.only(, .only.each(, fit(, fdescribe().

Exit 0 when nothing is found, 1 when something is, 2 on a usage or read error.
With no path flags, scans .github/workflows and test from the working directory.
`;

class CliError extends Error {}

function finding(rule, filePath, line, column, message) {
  return { rule, path: filePath, line, column, message };
}

function compareFindings(left, right) {
  return left.path.localeCompare(right.path)
    || left.line - right.line
    || left.column - right.column
    || left.rule.localeCompare(right.rule)
    || left.message.localeCompare(right.message);
}

function normalize(source) {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function unquoteYaml(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    let out = "";
    const body = value.slice(1, -1);
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] === "\\" && index + 1 < body.length) {
        const next = body[index + 1];
        out += next === "n" ? "\n" : next === "t" ? "\t" : next;
        index += 1;
        continue;
      }
      out += body[index];
    }
    return out;
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function isQuoted(value) {
  return value.length >= 2 && ((value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'")));
}

// A `#` starts a YAML comment only outside quotes and after whitespace.
function stripYamlComment(line) {
  let single = false;
  let double = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "'" && !double) single = !single;
    else if (char === '"' && !single) double = !double;
    else if (char === "#" && !single && !double && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index).trimEnd();
    }
  }
  return line.trimEnd();
}

function valueAfterColon(body, name, colonIndex) {
  let cursor = colonIndex + 1;
  while (body[cursor] === " " || body[cursor] === "\t") cursor += 1;
  return { name, value: body.slice(cursor), valueOffset: cursor };
}

function parseKey(body) {
  if (body.startsWith('"') || body.startsWith("'")) {
    const quote = body[0];
    let index = 1;
    while (index < body.length) {
      if (body[index] === "\\" && quote === '"') {
        index += 2;
        continue;
      }
      if (body[index] === quote) break;
      index += 1;
    }
    if (body[index] !== quote) return null;
    let cursor = index + 1;
    while (body[cursor] === " " || body[cursor] === "\t") cursor += 1;
    if (body[cursor] !== ":") return null;
    const name = unquoteYaml(body.slice(0, index + 1));
    if (name === "") return null;
    return valueAfterColon(body, name, cursor);
  }
  const matched = /^([A-Za-z0-9_][A-Za-z0-9_-]*)[ \t]*:/.exec(body);
  if (!matched?.[1]) return null;
  return valueAfterColon(body, matched[1], body.indexOf(":"));
}

function parseContent(line) {
  const indent = line.search(/\S/);
  if (indent < 0) return null;
  let body = line.slice(indent);
  let keyIndent = indent;
  if (body === "-" || body === "---" || body === "...") return null;
  if (body.startsWith("- ") || body.startsWith("-\t")) {
    body = body.slice(2);
    let extra = 0;
    while (body[extra] === " " || body[extra] === "\t") extra += 1;
    body = body.slice(extra);
    keyIndent = indent + 2 + extra;
  }
  const key = parseKey(body);
  if (!key) return null;
  return { indent: keyIndent, name: key.name, value: key.value, valueOffset: key.valueOffset };
}

function blockStyle(value) {
  return /^[|>]([+-][0-9]*|[0-9]*[+-]?)$/.test(value) ? value[0] : null;
}

function braceDepth(text) {
  let depth = 0;
  let single = false;
  let double = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'" && !double) single = !single;
    else if (char === '"' && !single) double = !double;
    else if (!single && !double) {
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") depth -= 1;
    }
  }
  return depth;
}

// Literal and folded scalars are shell (or a uses ref), not more workflow keys.
// Blank lines stay inside the block; a less-indented line ends it.
function consumeBlock(block, raw, lineNumber) {
  if (raw.trim() === "") {
    if (block.record) block.record.blockLines.push({ text: "", line: lineNumber, column: 1 });
    return false;
  }
  const indent = raw.search(/\S/);
  if (indent <= block.keyIndent) return true;
  if (block.contentIndent === null) block.contentIndent = indent;
  if (indent < block.contentIndent) return true;
  if (block.record) {
    block.record.blockLines.push({
      text: raw.slice(block.contentIndent),
      line: lineNumber,
      column: block.contentIndent + 1,
    });
  }
  return false;
}

function inspectWorkflow(source) {
  const lines = normalize(source).split("\n");
  const stack = [{ key: "", indent: -1, isJob: false, isJobs: false, job: null }];
  const jobs = [];
  const records = [];
  let block = null;
  let flow = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    if (block) {
      if (consumeBlock(block, raw, index + 1)) {
        block = null;
        index -= 1;
      }
      continue;
    }
    const stripped = stripYamlComment(raw);
    if (flow > 0) {
      flow += braceDepth(stripped);
      if (flow < 0) flow = 0;
      continue;
    }
    if (stripped.trim() === "") continue;
    const parsed = parseContent(stripped);
    if (!parsed) continue;
    while (stack.length > 1 && stack[stack.length - 1].indent >= parsed.indent) stack.pop();
    const parent = stack[stack.length - 1];
    const isJobs = parsed.name === "jobs" && parent.indent < 0;
    const isJob = parent.isJobs === true;
    let job = null;
    if (isJob) {
      job = { name: parsed.name, line: index + 1, column: parsed.indent + 1, hasTimeout: false };
      jobs.push(job);
    }
    if (parsed.name === "timeout-minutes" && parent.isJob && parent.job) parent.job.hasTimeout = true;
    stack.push({ key: parsed.name, indent: parsed.indent, isJob, isJobs, job });
    const style = blockStyle(parsed.value);
    let record = null;
    if (parsed.name === "uses" || parsed.name === "run") {
      record = {
        key: parsed.name,
        line: index + 1,
        column: parsed.indent + 1,
        value: parsed.value,
        valueColumn: parsed.indent + parsed.valueOffset + 1,
        blockStyle: style,
        blockLines: style ? [] : null,
      };
      records.push(record);
    }
    if (style) block = { keyIndent: parsed.indent, contentIndent: null, record };
    else if (braceDepth(stripped) > 0) flow = braceDepth(stripped);
  }
  return { jobs, records };
}

function isPinnedActionRef(ref) {
  if (ref.startsWith("./") && !/\s/.test(ref)) return true;
  const at = ref.indexOf("@");
  if (at < 1 || at !== ref.lastIndexOf("@")) return false;
  return /^[0-9a-fA-F]{40}$/.test(ref.slice(at + 1));
}

function usesReference(record) {
  if (record.blockStyle) {
    const parts = (record.blockLines ?? []).map((line) => line.text.trim()).filter(Boolean);
    const ref = unquoteYaml(record.blockStyle === ">" ? parts.join(" ") : parts.join("")).trim();
    const host = (record.blockLines ?? []).find((line) => line.text.trim() !== "");
    const trimmed = host ? host.text.trim() : "";
    const lead = host ? Math.max(0, host.text.indexOf(trimmed)) : 0;
    return {
      ref,
      line: host ? host.line : record.line,
      column: host ? host.column + lead : record.column,
    };
  }
  const quoted = isQuoted(record.value);
  return {
    ref: unquoteYaml(record.value).trim(),
    line: record.line,
    column: quoted ? record.valueColumn + 1 : record.valueColumn,
  };
}

export function checkUnpinnedUses(source, filePath = "<memory>") {
  const findings = [];
  for (const record of inspectWorkflow(source).records) {
    if (record.key !== "uses") continue;
    const used = usesReference(record);
    if (isPinnedActionRef(used.ref)) continue;
    findings.push(finding(
      RULE_UNPINNED_USES,
      filePath,
      used.line,
      used.column,
      `action ref "${used.ref}" is not pinned to a 40-hex commit SHA or a local ./ path`,
    ));
  }
  return findings.sort(compareFindings);
}

export function checkJobTimeouts(source, filePath = "<memory>") {
  return inspectWorkflow(source).jobs
    .filter((job) => !job.hasTimeout)
    .map((job) => finding(
      RULE_MISSING_JOB_TIMEOUT,
      filePath,
      job.line,
      job.column,
      `job "${job.name}" has no timeout-minutes`,
    ))
    .sort(compareFindings);
}

function stripShellComment(line) {
  let single = false;
  let double = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && !single) {
      index += 1;
      continue;
    }
    if (char === "'" && !double) single = !single;
    else if (char === '"' && !single) double = !double;
    else if (char === "#" && !single && !double && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index).trimEnd();
    }
  }
  return line.trimEnd();
}

function oddTrailingBackslash(text) {
  let count = 0;
  for (let index = text.length - 1; index >= 0 && text[index] === "\\"; index -= 1) count += 1;
  return count % 2 === 1;
}

function joinContinued(parts) {
  const logical = [];
  let buffer = null;
  for (const part of parts) {
    if (buffer?.open) {
      buffer.pieces.push({ line: part.line, column: part.column, offset: buffer.text.length });
      buffer.text += part.text;
    } else {
      if (buffer) logical.push(buffer);
      buffer = {
        text: part.text,
        open: false,
        pieces: [{ line: part.line, column: part.column, offset: 0 }],
      };
    }
    if (oddTrailingBackslash(buffer.text)) {
      buffer.text = buffer.text.slice(0, -1);
      buffer.open = true;
    } else buffer.open = false;
  }
  if (buffer) logical.push(buffer);
  return logical;
}

function foldPieces(parts) {
  let text = "";
  const pieces = [];
  for (const part of parts) {
    const stripped = stripShellComment(part.text);
    const trimmed = stripped.trim();
    if (trimmed === "") continue;
    const lead = stripped.indexOf(trimmed);
    if (text.length > 0) text += " ";
    pieces.push({ line: part.line, column: part.column + Math.max(0, lead), offset: text.length });
    text += trimmed;
  }
  return [{ text, pieces }];
}

function scriptLines(record) {
  if (!record.blockStyle) {
    const quoted = isQuoted(record.value);
    const text = stripShellComment(quoted ? unquoteYaml(record.value) : record.value);
    return joinContinued([{ text, line: record.line, column: quoted ? record.valueColumn + 1 : record.valueColumn }]);
  }
  const parts = record.blockLines ?? [];
  if (record.blockStyle === ">") return foldPieces(parts);
  return joinContinued(parts.map((part) => ({ ...part, text: stripShellComment(part.text) })));
}

function splitSegments(line) {
  const parts = [];
  let start = 0;
  let single = false;
  let double = false;
  const push = (end) => { parts.push({ text: line.slice(start, end), start }); };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && !single) {
      index += 1;
      continue;
    }
    if (char === "'" && !double) single = !single;
    else if (char === '"' && !single) double = !double;
    else if (!single && !double) {
      const two = line.slice(index, index + 2);
      if (two === "&&" || two === "||") {
        push(index);
        start = index + 2;
        index += 1;
      } else if (char === ";" || char === "|" || char === "&") {
        push(index);
        start = index + 1;
      }
    }
  }
  push(line.length);
  return parts;
}

function shellTokens(segment, base) {
  const tokens = [];
  let index = 0;
  while (index < segment.length) {
    while (index < segment.length && /\s/.test(segment[index] ?? "")) index += 1;
    if (index >= segment.length) break;
    const tokenStart = index;
    let text = "";
    while (index < segment.length && !/\s/.test(segment[index] ?? "")) {
      const char = segment[index];
      if (char === "'") {
        index += 1;
        while (index < segment.length && segment[index] !== "'") {
          text += segment[index];
          index += 1;
        }
        if (segment[index] === "'") index += 1;
        continue;
      }
      if (char === '"') {
        index += 1;
        while (index < segment.length && segment[index] !== '"') {
          if (segment[index] === "\\" && index + 1 < segment.length) {
            text += segment[index + 1];
            index += 2;
            continue;
          }
          text += segment[index];
          index += 1;
        }
        if (segment[index] === '"') index += 1;
        continue;
      }
      if (char === "\\") {
        if (index + 1 < segment.length) text += segment[index + 1];
        index += 2;
        continue;
      }
      text += char;
      index += 1;
    }
    tokens.push({ text, index: base + tokenStart });
  }
  return tokens;
}

function isRedirect(token) {
  return token === ">" || token === ">>" || token === "<" || token === "<<" || token === "&>"
    || /^[0-9]*>{1,2}$/.test(token) || /^[0-9]*<&$/.test(token);
}

function isFalseFlag(value) {
  return /^(?:false|0|no|off)$/i.test(value);
}

function isNpmBinary(text) {
  return text === "npm" || text.endsWith("/npm");
}

// npm's global options may precede `ci` / `publish`. Boolean flags do not
// consume the next token; the options in NPM_OPTIONS_WITH_VALUE do.
function inspectNpmTokens(tokens) {
  const start = tokens.findIndex((token) => isNpmBinary(token.text));
  if (start < 0) return null;
  const npm = tokens[start];
  if (!npm) return null;
  let command = null;
  let ignoreScripts = false;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (isRedirect(token.text)) {
      index += 1;
      continue;
    }
    if (token.text === "--") break;
    if (token.text.startsWith("-")) {
      const eq = token.text.indexOf("=");
      const name = eq === -1 ? token.text : token.text.slice(0, eq);
      const inline = eq === -1 ? null : token.text.slice(eq + 1);
      if (name === "--ignore-scripts") ignoreScripts = inline === null || !isFalseFlag(inline);
      if (inline === null && NPM_OPTIONS_WITH_VALUE.has(name)) index += 1;
      continue;
    }
    if (command === null) command = token.text;
  }
  if (command !== "ci" && command !== "publish") return null;
  return { command, ignoreScripts, index: npm.index };
}

function positionAt(pieces, index) {
  let chosen = pieces[0];
  for (const piece of pieces) {
    if (piece.offset <= index) chosen = piece;
  }
  if (!chosen) return { line: 1, column: 1 };
  return { line: chosen.line, column: chosen.column + (index - chosen.offset) };
}

function npmFindings(record, filePath) {
  const findings = [];
  for (const logical of scriptLines(record)) {
    if (logical.text.trim() === "") continue;
    for (const segment of splitSegments(logical.text)) {
      const call = inspectNpmTokens(shellTokens(segment.text, segment.start));
      if (!call || call.ignoreScripts) continue;
      const at = positionAt(logical.pieces, call.index);
      findings.push(finding(
        RULE_NPM_WITHOUT_IGNORE_SCRIPTS,
        filePath,
        at.line,
        at.column,
        `npm ${call.command} runs without --ignore-scripts`,
      ));
    }
  }
  return findings;
}

export function checkNpmIgnoreScripts(source, filePath = "<memory>") {
  const findings = [];
  for (const record of inspectWorkflow(source).records) {
    if (record.key !== "run") continue;
    findings.push(...npmFindings(record, filePath));
  }
  return findings.sort(compareFindings);
}

export function checkWorkflow(source, filePath = "<memory>") {
  return [
    ...checkUnpinnedUses(source, filePath),
    ...checkJobTimeouts(source, filePath),
    ...checkNpmIgnoreScripts(source, filePath),
  ].sort(compareFindings);
}

function regexLikely(text, index) {
  let cursor = index - 1;
  while (cursor >= 0 && (text[cursor] === " " || text[cursor] === "\t")) cursor -= 1;
  if (cursor < 0 || text[cursor] === "\n") return true;
  const previous = text[cursor];
  if (previous && REGEX_PREFIX.has(previous)) return true;
  let wordStart = cursor;
  while (wordStart >= 0 && /[A-Za-z]/.test(text[wordStart] ?? "")) wordStart -= 1;
  return REGEX_KEYWORDS.has(text.slice(wordStart + 1, cursor + 1));
}

function skipRegex(text, start) {
  let index = start + 1;
  let inClass = false;
  while (index < text.length) {
    const char = text[index];
    if (char === "\n") return null;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "[" && !inClass) inClass = true;
    else if (char === "]" && inClass) inClass = false;
    else if (char === "/" && !inClass) {
      index += 1;
      while (index < text.length && /[A-Za-z]/.test(text[index] ?? "")) index += 1;
      return index;
    }
    index += 1;
  }
  return null;
}

function markerAt(text, index) {
  if (text[index] === ".") {
    const match = /^\.only[ \t]*(?:\(|\.each[ \t]*\()/.exec(text.slice(index));
    if (match?.[0]) {
      return { length: match[0].length, label: match[0].includes(".each") ? '".only.each("' : '".only("' };
    }
    return null;
  }
  const previous = index === 0 ? "" : text[index - 1] ?? "";
  if (previous !== "" && /[A-Za-z0-9_$.]/.test(previous)) return null;
  const match = /^(?:fdescribe|fit)[ \t]*\(/.exec(text.slice(index));
  if (!match?.[0]) return null;
  return { length: match[0].length, label: match[0].startsWith("fdescribe") ? '"fdescribe("' : '"fit("' };
}

export function checkFocusedTests(source, filePath = "<memory>") {
  const text = normalize(source);
  const findings = [];
  const frames = [];
  let state = "code";
  let line = 1;
  let column = 1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "\n") {
      line += 1;
      column = 1;
      if (state === "line") state = "code";
      continue;
    }
    if (state === "line") {
      column += 1;
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        state = "code";
        index += 1;
        column += 2;
        continue;
      }
      column += 1;
      continue;
    }
    if (state === "sq" || state === "dq") {
      if (char === "\\") {
        index += 1;
        column += 2;
        continue;
      }
      if ((state === "sq" && char === "'") || (state === "dq" && char === '"')) state = "code";
      column += 1;
      continue;
    }
    if (state === "tmpl") {
      if (char === "\\") {
        index += 1;
        column += 2;
        continue;
      }
      if (char === "`") state = "code";
      else if (char === "$" && next === "{") {
        frames.push({ depth: 0 });
        state = "code";
        index += 1;
        column += 2;
        continue;
      }
      column += 1;
      continue;
    }
    const frame = frames[frames.length - 1];
    if (frame) {
      if (char === "{") frame.depth += 1;
      else if (char === "}") {
        if (frame.depth === 0) {
          frames.pop();
          state = "tmpl";
          column += 1;
          continue;
        }
        frame.depth -= 1;
      }
    }
    if (char === "/" && next === "/") {
      state = "line";
      index += 1;
      column += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      state = "block";
      index += 1;
      column += 2;
      continue;
    }
    if (char === "'") {
      state = "sq";
      column += 1;
      continue;
    }
    if (char === '"') {
      state = "dq";
      column += 1;
      continue;
    }
    if (char === "`") {
      state = "tmpl";
      column += 1;
      continue;
    }
    if (char === "/" && regexLikely(text, index)) {
      const end = skipRegex(text, index);
      if (end !== null && end > index) {
        column += end - index;
        index = end - 1;
        continue;
      }
    }
    const marked = markerAt(text, index);
    if (marked) {
      findings.push(finding(RULE_FOCUSED_TEST, filePath, line, column, `focused test marker ${marked.label}`));
      index += marked.length - 1;
      column += marked.length;
      continue;
    }
    column += 1;
  }
  return findings.sort(compareFindings);
}

export function formatReport(findings, mode = "text") {
  const sorted = [...findings].sort(compareFindings);
  if (mode === "json") return `${JSON.stringify({ ok: sorted.length === 0, findings: sorted }, null, 2)}\n`;
  if (sorted.length === 0) return "offline-ci-health: no findings\n";
  const noun = sorted.length === 1 ? "finding" : "findings";
  const lines = [`offline-ci-health: ${sorted.length} ${noun}`];
  for (const item of sorted) lines.push(`${item.path}:${item.line}:${item.column} [${item.rule}] ${item.message}`);
  return `${lines.join("\n")}\n`;
}

function isWorkflowFile(name) {
  return name.endsWith(".yml") || name.endsWith(".yaml");
}

function isTestFile(name) {
  return /\.(?:test|spec)\.(?:[cm])?[jt]sx?$/.test(name);
}

function fsDetail(error) {
  if (error instanceof Error) {
    const code = "code" in error && typeof error.code === "string" ? `${error.code}: ` : "";
    return `${code}${error.message}`;
  }
  return String(error);
}

function readSource(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw new CliError(`cannot read ${file}: ${fsDetail(error)}`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliError(`cannot read ${file}: not valid UTF-8`);
  }
}

// Directory links are not followed: a link back to a parent would loop.
function walkFiles(directory, accept, found) {
  const entries = readdirSync(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (SKIP_DIRECTORIES.has(entry.name)) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, accept, found);
      continue;
    }
    if (entry.isSymbolicLink()) {
      let info;
      try {
        info = statSync(full);
      } catch (error) {
        throw new CliError(`cannot read ${full}: ${fsDetail(error)}`);
      }
      if (!info.isFile()) continue;
    } else if (!entry.isFile()) continue;
    if (accept(entry.name)) found.push(full);
  }
  return found;
}

function collectFiles(root, cwd, accept) {
  const absolute = resolve(cwd, root);
  let info;
  try {
    info = statSync(absolute);
  } catch (error) {
    throw new CliError(`cannot read ${root}: ${fsDetail(error)}`);
  }
  if (info.isFile()) return [absolute];
  if (!info.isDirectory()) throw new CliError(`cannot read ${root}: not a file or directory`);
  return walkFiles(absolute, accept, []);
}

function reportPath(file, cwd) {
  const rel = relative(cwd, file);
  const shown = rel === "" || rel.startsWith("..") ? file : rel;
  return shown.split(sep).join("/");
}

function parseArgs(argv) {
  const options = { json: false, help: false, workflows: undefined, tests: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--workflows" || arg === "--tests") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new CliError(`missing value for ${arg}`);
      index += 1;
      if (arg === "--workflows") options.workflows = value;
      else options.tests = value;
    } else throw new CliError(`unknown argument: ${arg}`);
  }
  return options;
}

function auditFiles(files, cwd, check) {
  const findings = [];
  for (const file of files) findings.push(...check(readSource(file), reportPath(file, cwd)));
  return findings;
}

// CLI entrypoint. Returns the process result instead of exiting, so a caller
// can report it. The direct-run guard below is what a shell invocation hits.
export function execute(argv, cwd = process.cwd()) {
  try {
    const options = parseArgs(argv);
    if (options.help) return { exitCode: 0, stdout: HELP, stderr: "" };
    const workflows = options.workflows ?? (options.tests === undefined ? ".github/workflows" : undefined);
    const tests = options.tests ?? (options.workflows === undefined ? "test" : undefined);
    const findings = [];
    if (workflows !== undefined) {
      findings.push(...auditFiles(collectFiles(workflows, cwd, isWorkflowFile), cwd, checkWorkflow));
    }
    if (tests !== undefined) {
      findings.push(...auditFiles(collectFiles(tests, cwd, isTestFile), cwd, checkFocusedTests));
    }
    const sorted = findings.sort(compareFindings);
    return { exitCode: sorted.length === 0 ? 0 : 1, stdout: formatReport(sorted, options.json ? "json" : "text"), stderr: "" };
  } catch (error) {
    if (error instanceof CliError) return { exitCode: 2, stdout: "", stderr: `verify-offline-ci-health: ${error.message}\n` };
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    return { exitCode: 2, stdout: "", stderr: `verify-offline-ci-health: ${message}\n` };
  }
}

// Node runs a module by its real path, so a symlinked invocation still has to
// enter the CLI. An import (the test suite) must not exit.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  const result = execute(process.argv.slice(2));
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
