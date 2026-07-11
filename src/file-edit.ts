import { DEFAULT_MAX_LINE_LENGTH, DEFAULT_READ_LINE_LIMIT } from './config.js';

/** 检测文件换行符 */
export function detectLineEnding(text: string): '\n' | '\r\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** 将文本换行统一为目标风格 */
export function convertLineEndings(text: string, ending: '\n' | '\r\n'): string {
  const normalized = text.replace(/\r\n/g, '\n');
  return ending === '\n' ? normalized : normalized.replace(/\n/g, '\r\n');
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/**
 * 精确字符串替换（对齐 Claude Edit / OpenCode edit 的核心语义）。
 * - old===new → 失败
 * - 0 次匹配 → 失败
 * - 多次且非 replaceAll → 失败
 */
export function applyExactEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): { content: string; replacements: number } {
  if (oldString === newString) {
    throw new Error('No changes to apply: old_string and new_string are identical.');
  }

  const ending = detectLineEnding(content);
  const oldMatched = convertLineEndings(oldString, ending);
  const newMatched = convertLineEndings(newString, ending);

  const occurrences = countOccurrences(content, oldMatched);
  if (occurrences === 0) {
    throw new Error(
      'old_string not found in content. Re-read the file and ensure exact match (including indentation).',
    );
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(
      `Found ${occurrences} matches for old_string. Provide more surrounding context to make it unique, or set replace_all=true.`,
    );
  }

  if (replaceAll) {
    return {
      content: content.split(oldMatched).join(newMatched),
      replacements: occurrences,
    };
  }

  const idx = content.indexOf(oldMatched);
  return {
    content: content.slice(0, idx) + newMatched + content.slice(idx + oldMatched.length),
    replacements: 1,
  };
}

/**
 * 将文件内容格式化为带行号的 read 输出（对齐 OpenCode / Claude）。
 * offset 为 1-based 起始行；limit 为最多返回行数。
 */
export function formatReadOutput(
  content: string,
  offset = 1,
  limit = DEFAULT_READ_LINE_LIMIT,
  maxLineLength = DEFAULT_MAX_LINE_LENGTH,
): { text: string; totalLines: number; startLine: number; endLine: number; truncated: boolean } {
  const lines = content.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, offset);
  const startIdx = start - 1;
  if (startIdx >= totalLines) {
    return {
      text: `File has only ${totalLines} line(s); nothing to read from offset=${start}.`,
      totalLines,
      startLine: start,
      endLine: start - 1,
      truncated: false,
    };
  }

  const slice = lines.slice(startIdx, startIdx + limit);
  const body = slice
    .map((line, i) => {
      const n = startIdx + i + 1;
      const display =
        line.length > maxLineLength
          ? `${line.slice(0, maxLineLength)}... (line truncated to ${maxLineLength} chars)`
          : line;
      return `${n}: ${display}`;
    })
    .join('\n');

  const endLine = startIdx + slice.length;
  const truncated = endLine < totalLines;
  const footer = truncated
    ? `\n\n(File truncated: showing lines ${start}-${endLine} of ${totalLines}. Use offset/limit to continue.)`
    : '';

  return {
    text: body + footer,
    totalLines,
    startLine: start,
    endLine,
    truncated,
  };
}
