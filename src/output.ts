import { mkdir, open, readdir, rm, stat, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { StringDecoder } from 'string_decoder';
import {
  DEFAULT_MAX_INLINE_OUTPUT_BYTES,
  DEFAULT_MAX_INLINE_OUTPUT_LINES,
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_MAX_FILES,
  DEFAULT_OUTPUT_RETENTION_DAYS,
  OUTPUTS_DIR,
} from './config.js';
import { formatBytes, formatCommandResult } from './util.js';

/** 确保本地输出目录存在（权限 700），返回目录路径 */
export async function ensureOutputsDir(): Promise<string> {
  await mkdir(OUTPUTS_DIR, { recursive: true, mode: 0o700 });
  return OUTPUTS_DIR;
}

/** 按保留策略清理旧的本地 .log 输出文件；失败不影响主流程 */
export async function pruneOutputLogs(): Promise<void> {
  try {
    const dir = await ensureOutputsDir();
    const entries = await readdir(dir, { withFileTypes: true });
    const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.log')) continue;
      const p = join(dir, e.name);
      try {
        const st = await stat(p);
        files.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // ignore
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cutoff = Date.now() - DEFAULT_OUTPUT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let keptBytes = 0;
    let keptCount = 0;
    for (const f of files) {
      const tooOld = f.mtimeMs < cutoff;
      const tooMany = keptCount >= DEFAULT_OUTPUT_MAX_FILES;
      const tooBig = keptCount > 0 && keptBytes + f.size > DEFAULT_OUTPUT_MAX_BYTES;
      if (tooOld || tooMany || tooBig) {
        await rm(f.path, { force: true }).catch(() => undefined);
        continue;
      }
      keptCount += 1;
      keptBytes += f.size;
    }
  } catch {
    // ignore cleanup errors
  }
}

/** 生成本地日志文件名并写入完整原始输出（权限 600） */
export async function writeOutputLog(
  content: string,
  prefix = 'exec',
): Promise<string> {
  await ensureOutputsDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(
    OUTPUTS_DIR,
    `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.log`,
  );
  await writeFile(file, content, { encoding: 'utf8', mode: 0o600 });
  // 新文件写入后再清理旧文件，避免删掉刚写入的
  void pruneOutputLogs();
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

function pickPreviewFromLines(
  lines: string[],
  totalLines: number,
): { head: string; tail: string; omittedLines: number; totalLines: number } {
  if (totalLines <= PREVIEW_HEAD_LINES + PREVIEW_TAIL_LINES) {
    return {
      head: lines.map(clipPreviewLine).join('\n'),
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

/** 只读取文件头尾有限字节，生成大日志预览（不把整文件读入内存） */
async function readSpilledPreview(filePath: string, knownTotalLines?: number): Promise<{
  head: string;
  tail: string;
  omittedLines: number;
  totalLines: number;
}> {
  const st = await stat(filePath);
  const size = st.size;
  const EDGE_BYTES = 256 * 1024;
  let headText = '';
  let tailText = '';
  const fh = await open(filePath, 'r');
  try {
    if (size <= EDGE_BYTES * 2) {
      const buf = Buffer.alloc(size);
      await fh.read(buf, 0, size, 0);
      const text = buf.toString('utf8').replace(/\r/g, '');
      const lines = text.split('\n');
      const totalLines = lines.length;
      return pickPreviewFromLines(lines, totalLines);
    }
    const headBuf = Buffer.alloc(EDGE_BYTES);
    await fh.read(headBuf, 0, EDGE_BYTES, 0);
    const headDecoder = new StringDecoder('utf8');
    headText = headDecoder.write(headBuf);

    const tailBuf = Buffer.alloc(EDGE_BYTES);
    await fh.read(tailBuf, 0, EDGE_BYTES, size - EDGE_BYTES);
    const tailDecoder = new StringDecoder('utf8');
    tailText = tailDecoder.write(tailBuf);
  } finally {
    await fh.close();
  }
  const headRawLines = headText.replace(/\r/g, '').split('\n');
  // 去掉末尾可能被截断的半行
  headRawLines.pop();
  const tailRawLines = tailText.replace(/\r/g, '').split('\n');
  // 去掉开头可能被截断的半行
  tailRawLines.shift();

  const totalLines = knownTotalLines ?? (await countLines(filePath));
  const previewLines = [...headRawLines, ...tailRawLines];
  return pickPreviewFromLines(previewLines, totalLines);
}

/** 流式统计文本行数（不加载整文件） */
async function countLines(filePath: string): Promise<number> {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    const buf = Buffer.alloc(64 * 1024);
    let position = 0;
    let newlines = 0;
    let lastByte: number | null = null;
    while (position < st.size) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, position);
      if (bytesRead <= 0) break;
      for (let i = 0; i < bytesRead; i += 1) {
        if (buf[i] === 10) newlines += 1;
      }
      lastByte = buf[bytesRead - 1]!;
      position += bytesRead;
    }
    if (st.size === 0) return 0;
    return lastByte === 10 ? newlines : newlines + 1;
  } finally {
    await fh.close();
  }
}

/** 从本地日志流式读取最后 N 行（用于 job wait 等小预览） */
export async function readTextTail(filePath: string, maxLines = 40): Promise<string> {
  const st = await stat(filePath);
  if (st.size === 0) return '';
  const readBytes = Math.min(st.size, 64 * 1024);
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(readBytes);
    await fh.read(buf, 0, readBytes, st.size - readBytes);
    const decoder = new StringDecoder('utf8');
    const text = decoder.write(buf).replace(/\r/g, '');
    const lines = text.split('\n');
    if (readBytes < st.size) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-maxLines).join('\n');
  } finally {
    await fh.close();
  }
}

/** 从文件流式预览大输出（供 session 落盘后使用） */
export async function formatSpilledFileForModel(input: {
  filePath: string;
  exitCode: number;
  bytes?: number;
  lines?: number;
}): Promise<string> {
  const st = await stat(input.filePath);
  const bytes = input.bytes ?? st.size;
  const preview = await readSpilledPreview(input.filePath, input.lines);
  const totalLines = input.lines ?? preview.totalLines;
  const sections: string[] = [];
  sections.push(
    `[output too large: ${formatBytes(bytes)}, ${totalLines} lines. ` +
      `Full log: ${input.filePath}. Showing head/tail preview (bounded).]`,
  );
  if (input.exitCode !== 0) {
    sections.push(`[exit_code=${input.exitCode}]`);
  }
  if (preview.head) sections.push(preview.head);
  if (preview.omittedLines > 0) {
    sections.push(`... (${preview.omittedLines} lines omitted) ...`);
    sections.push(preview.tail);
  } else if (preview.tail && !preview.head.includes(preview.tail)) {
    sections.push(preview.tail);
  }
  return sections.join('\n');
}

/**
 * 将命令结果整理为给模型的文本：
 * - 小输出直接原样返回（带非 0 退出码头）
 * - 大输出（按字节或行数）完整内容写本地 .log，只在结果里给摘要、首尾片段和路径
 * - 已落盘且 output 为空时，只读文件头尾生成预览
 */
export async function formatExecOutputForModel(input: {
  output: string;
  exitCode: number;
  /** session 执行期间已落盘的完整输出文件；存在则直接复用 */
  outputFile?: string;
  outputBytes?: number;
  outputLines?: number;
  label?: string;
}): Promise<string> {
  const { output, exitCode, label = 'exec' } = input;
  if (input.outputFile && !output) {
    return await formatSpilledFileForModel({
      filePath: input.outputFile,
      exitCode,
      bytes: input.outputBytes,
      lines: input.outputLines,
    });
  }
  const bytes = Buffer.byteLength(output, 'utf8');
  const lineCount = output.length === 0 ? 0 : output.split('\n').length;
  const tooLarge =
    bytes > DEFAULT_MAX_INLINE_OUTPUT_BYTES ||
    lineCount > DEFAULT_MAX_INLINE_OUTPUT_LINES;

  if (!tooLarge && !input.outputFile) {
    return formatCommandResult(output, exitCode);
  }

  const logPath = input.outputFile ?? (await writeOutputLog(output, label));
  const lines = output.split('\n');
  const preview = pickPreviewFromLines(lines, lines.length);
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
