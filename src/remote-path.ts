/** 规范化远端 POSIX 路径（折叠 . / ..，保留绝对路径形态） */
export function normalizeRemotePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '/';
  const absolute = trimmed.startsWith('/');
  const parts = trimmed.split('/').filter((p) => p.length > 0 && p !== '.');
  const stack: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  const joined = stack.join('/');
  if (absolute) return '/' + joined;
  return joined || '.';
}

/** 将相对路径拼到 base（base 应为绝对路径） */
export function joinRemotePath(base: string, rel: string): string {
  const r = rel.trim();
  if (!r) return normalizeRemotePath(base);
  if (r.startsWith('/')) return normalizeRemotePath(r);
  const b = base.endsWith('/') ? base.slice(0, -1) : base;
  return normalizeRemotePath(`${b}/${r}`);
}
