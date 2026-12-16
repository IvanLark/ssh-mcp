import { mkdir, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join } from 'path';
import {
  DEFAULT_MAX_INLINE_OUTPUT_BYTES,
  DEFAULT_MAX_INLINE_OUTPUT_LINES,
  OUTPUTS_DIR,
} from './config.js';
import { formatBytes, formatCommandResult } from './util.js';

/** 确保本地输出目录存在（权限 700），返回目录路径 */
export async function ensureOutputsDir(): Promise<string> {
  await mkdir(OUTPUTS_DIR, { recursive: true, mode: 0o700 });
  return OUTPUTS_DIR;
}

/** 生成本地日志文件名并写入完整原始输出（权限 600） */
export async function writeOutputLog(
  content: string,
  prefix = 'exec',
): Promise<string> {
  const dir = await ensureOutputsDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(
    dir,
    `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.log`,
  );
  await writeFile(file, content, { encoding: 'utf8', mode: 0o600 });
  return file;
}

const PREVIEW_HEAD_LINES = 40;
const PREVIEW_TAIL_LINES = 120;
const PREVIEW_HEAD_MAX_BYTES = 6000;
const PREVIEW_TAIL_MAX_BYTES = 10000;
const PREVIEW_LINE_MAX_CHARS = 2000;

function clipPreviewLine(line: string): string {
  if (line.length <= PREVIEW_LINE_MAX_CHARS) return line;
  return `${line.slice(0, PREVIEW_LINE_MAX_CHARS)}...(line truncated)`;
}

function takePreviewLines(
  lines: string[],
  maxLines: number,
  maxBytes: number,
  fromEnd: boolean,
): string[] {
  const picked: string[] = [];
  let used = 0;
  const iter = fromEnd
    ? lines.slice(-maxLines).reverse()
    : lines.slice(0, maxLines);
  for (const line of iter) {
    const clipped = clipPreviewLine(line);
    const bytes = Buffer.byteLength(clipped, 'utf8') + 1;
    if (picked.length > 0 && used + bytes > maxBytes) break;
    picked.push(clipped);
    used += bytes;
  }
  return fromEnd ? picked.reverse() : picked;
}

function pickPreview(output: string): {
  head: string;
  tail: string;
  omittedLines: number;
  totalLines: number;
} {
  const lines = output.split('\n');
  const totalLines = lines.length;
  if (totalLines <= PREVIEW_HEAD_LINES + PREVIEW_TAIL_LINES) {
    const all = lines.map(clipPreviewLine);
    return {
      head: all.join('\n'),
      tail: '',
      omittedLines: 0,
      totalLines,
    };
  }
  const headLines = takePreviewLines(lines, PREVIEW_HEAD_LINES, PREVIEW_HEAD_MAX_BYTES, false);
  const tailLines = takePreviewLines(lines, PREVIEW_TAIL_LINES, PREVIEW_TAIL_MAX_BYTES, true);
  return {
    head: headLines.join('\n'),
    tail: tailLines.join('\n'),
    omittedLines: totalLines - headLines.length - tailLines.length,
    totalLines,
  };
}

/**
 * 将命令结果整理为给模型的文本：
 * - 小输出直接原样返回（带非 0 退出码头）
 * - 大输出（按字节或行数）完整内容写本地 .log，只在结果里给摘要、首尾片段和路径
 */
export async function formatExecOutputForModel(input: {
  output: string;
  exitCode: number;
  /** session 执行期间已落盘的完整输出文件；存在则直接复用 */
  outputFile?: string;
  label?: string;
}): Promise<string> {
  const { output, exitCode, label = 'exec' } = input;
  const bytes = Buffer.byteLength(output, 'utf8');
  const lineCount = output.length === 0 ? 0 : output.split('\n').length;
  const tooLarge =
    bytes > DEFAULT_MAX_INLINE_OUTPUT_BYTES ||
    lineCount > DEFAULT_MAX_INLINE_OUTPUT_LINES;

  if (!tooLarge && !input.outputFile) {
    return formatCommandResult(output, exitCode);
  }

  const logPath = input.outputFile ?? (await writeOutputLog(output, label));
  const preview = pickPreview(output);
  const sections: string[] = [];
  sections.push(
    `[output too large: ${formatBytes(bytes)}, ${preview.totalLines} lines. ` +
      `Full log: ${logPath}. Showing head/tail preview (bounded).]`,
  );
  if (exitCode !== 0) {
    sections.push(`[exit_code=${exitCode}]`);
  }
  if (preview.head) sections.push(preview.head);
  if (preview.omittedLines > 0) {
    sections.push(`... (${preview.omittedLines} lines omitted) ...`);
    sections.push(preview.tail);
  }
  return sections.join('\n');
}
