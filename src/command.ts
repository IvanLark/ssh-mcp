import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { MAX_COMMAND_LENGTH } from './config.js';

export function sanitizeCommand(command: string): string {
  if (typeof command !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'Command must be a string');
  }

  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    throw new McpError(ErrorCode.InvalidParams, 'Command cannot be empty');
  }

  if (trimmedCommand.length > MAX_COMMAND_LENGTH) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Command is too long (max ${MAX_COMMAND_LENGTH} characters)`,
    );
  }

  return trimmedCommand;
}

/** 供 shell 单引号上下文使用 */
export function escapeCommandForShell(command: string): string {
  return command.replace(/'/g, "'\"'\"'");
}

/** 安全包成 shell 单引号字符串 */
export function shellSingleQuote(value: string): string {
  return `'${escapeCommandForShell(value)}'`;
}

/**
 * 识别常见「会挂住等人输入」的交互式命令。
 * 返回拒绝原因；通过则返回 null。
 *
 * 设计参考 Claude Code / OpenCode：
 * - 它们主要靠 stdin:ignore + prompt「禁止 interactive -i」
 * - 我们额外做静态拦截，因为 SSH 持久 PTY 比本地一次性 bash 更容易卡死
 */
export function detectInteractiveCommand(command: string): string | null {
  const c = command.trim();
  if (!c) return null;

  // 去掉前导 env 赋值：FOO=1 BAR=2 vim x
  const stripped = c.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');

  // 管道/重定向整体很难静态判断，只检查「看起来像主命令」的片段
  const head = stripped.split(/[|;&]/)[0]?.trim() ?? stripped;

  const blocked: Array<{ re: RegExp; hint: string }> = [
    {
      re: /^(?:sudo\s+)?(?:vim|vi|nvim|nano|emacs|ed|pico|micro)\b/i,
      hint: 'text editor (vim/nano/…) — use read-file / edit-file / write-file instead',
    },
    {
      re: /^(?:sudo\s+)?(?:less|more|most|view)\b/i,
      hint: 'pager (less/more) — use read-file or head/sed/rg',
    },
    {
      re: /^(?:sudo\s+)?(?:top|htop|btop|atop|iotop)\b/i,
      hint: 'interactive monitor — use one-shot commands (ps, free, df) instead',
    },
    {
      re: /^(?:sudo\s+)?(?:watch)\b/i,
      hint: 'watch loops forever — run the inner command once instead',
    },
    {
      re: /^(?:sudo\s+)?(?:passwd|smbpasswd|chpasswd)\b/i,
      hint: 'password prompt — not supported over non-interactive MCP exec',
    },
    {
      re: /^(?:sudo\s+)?(?:ftp|sftp|telnet|mysql|psql|sqlite3|mongo|redis-cli)\b/i,
      hint: 'interactive REPL/client — use non-interactive flags or batch mode',
    },
    {
      re: /^(?:sudo\s+)?(?:python|python3|node|irb|lua|php|perl|ruby)\s*$/i,
      hint: 'bare REPL — pass a script file or -c/-e one-liner',
    },
    {
      re: /^(?:sudo\s+)?ssh\b/i,
      hint: 'nested interactive ssh — open a separate host/session in ssh-mcp instead',
    },
    // Claude Code 明确禁止：git * -i（interactive input not supported）
    {
      re: /^(?:sudo\s+)?git\s+(?:.*\s)?(?:-i|--interactive)\b/i,
      hint: 'git interactive mode (-i) — not supported; e.g. use non-interactive rebase/add without -i',
    },
    {
      re: /^(?:sudo\s+)?git\s+rebase\s+(?:.*\s)?-i\b/i,
      hint: 'git rebase -i — interactive rebase not supported over MCP exec',
    },
    {
      re: /^(?:sudo\s+)?git\s+add\s+(?:.*\s)?-i\b/i,
      hint: 'git add -i — use git add <paths> non-interactively',
    },
    {
      re: /^(?:sudo\s+)?git\s+clean\s+(?:.*\s)?-i\b/i,
      hint: 'git clean -i — use git clean -fd with explicit paths after review',
    },
  ];

  for (const b of blocked) {
    if (b.re.test(head)) {
      return b.hint;
    }
  }

  // 裸 shell / REPL 的 -i / --interactive（对齐 Claude/OpenCode 软约束，这里做硬拦）
  if (
    /(?:^|\s)(?:--interactive|-i)\b/.test(head) &&
    /(?:^|\s)(?:sudo\s+)?(?:bash|sh|zsh|fish|python|python3|node|irb)\b/i.test(head)
  ) {
    return 'interactive shell/REPL flag — remove -i/--interactive for non-interactive use';
  }

  return null;
}

/**
 * 把业务命令、退出码捕获和完成标记包进同一个 shell 复合语句。
 *
 * 关键点：交互式 shell（zsh ZLE / bash readline）逐条读取顶层命令，
 * 如果把 marker 作为下一行提前写进 PTY，命令运行期间它会留在终端输入队列里；
 * 一旦命令读取 stdin 或 tcflush（sudo/apt/dpkg 等），后续脚本行和 marker 会被吞掉，
 * 导致 shell 回到提示符但 MCP 一直等到超时。
 * 放进同一个 { ... } 后，shell 会在执行前把整段输入解析完，队列里不再有残留。
 *
 * rcVar 必须是唯一的合法 shell 变量名，避免覆盖用户变量。
 */
export function buildTrackedCommand(
  command: string,
  marker: string,
  rcVar: string,
): string {
  const body = command.endsWith('\n') ? command.slice(0, -1) : command;
  return `{ ${body}\n}; ${rcVar}=$?; printf '${marker}%d\\n' "$${rcVar}"\n`;
}

/**
 * 远端 shell 初始化：降低交互编辑器/分页器干扰（对齐 Claude 的 GIT_EDITOR=true 思路）。
 * 在 ready marker 之前写入，不依赖业务命令。
 */
export function buildShellNonInteractiveInit(): string {
  return [
    'export PS1="" PS2="" PROMPT_COMMAND=""',
    // 避免 git commit / 脚本调用 $EDITOR 时弹 vim
    'export GIT_EDITOR=true EDITOR=true VISUAL=true',
    'export PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=cat',
    // apt/dpkg 等尽量非交互
    'export DEBIAN_FRONTEND=noninteractive',
    'export APT_LISTCHANGES_FRONTEND=none',
    // 分页器更少清屏等待
    'export LESS=FRX MORE=s',
    'stty -echo 2>/dev/null',
    // 关闭 bracketed paste（否则输出里会夹杂 \\e[?2004l/h）
    "printf '\\e[?2004l' 2>/dev/null",
  ].join('\n') + '\n';
}

/**
 * 扫描命令输出是否出现常见交互提示（密码、确认、分页）。
 * 命中则应尽快中止，避免干等到整段 timeout。
 */
export function detectInteractivePrompt(output: string): string | null {
  if (!output) return null;
  // 只看最后一个非空行（去掉尾部空白），避免正常日志正文里的 yes/no 字样误触发 Ctrl-C
  const tail = output.slice(-500).replace(/\r/g, '').replace(/\s+$/, '');
  if (!tail) return null;
  const lastLine = tail.slice(tail.lastIndexOf('\n') + 1);
  if (!lastLine.trim()) return null;
  const patterns: Array<{ re: RegExp; label: string }> = [
    { re: /\bpassword\s*[:=?]\s*$/i, label: 'password prompt' },
    { re: /\benter\s+(?:current\s+|old\s+|new\s+|login\s+)?password\s*[:=?]?\s*$/i, label: 'password prompt' },
    { re: /\(yes\/no\/\[fingerprint\]\)\s*\??$/i, label: 'SSH host confirmation' },
    { re: /\byes\/no\b.*\?$/i, label: 'yes/no confirmation' },
    { re: /\[Y\/n\]\s*$/i, label: 'Y/n confirmation' },
    { re: /\[y\/N\]\s*$/i, label: 'y/N confirmation' },
    { re: /--More--$/i, label: 'pager (more)' },
    { re: /\bpress\s+(?:any\s+)?key\b/i, label: 'press-any-key prompt' },
    { re: /\bDo you want to continue\b.*\?$/i, label: 'continue confirmation' },
  ];
  for (const p of patterns) {
    if (p.re.test(lastLine)) return p.label;
  }
  return null;
}

export function basenameGlobPattern(pattern: string): string {
  const normalized = pattern.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : '*';
}

/**
 * 构造远端 glob 命令：优先 rg --files，否则 find -name。
 */
export function buildRemoteGlobCommand(root: string, pattern: string, limit: number): string {
  const qRoot = shellSingleQuote(root);
  const qPat = shellSingleQuote(pattern);
  const namePat = shellSingleQuote(basenameGlobPattern(pattern));
  const n = Math.max(1, Math.min(limit, 5000));
  return (
    `if command -v rg >/dev/null 2>&1; then ` +
    `rg --files --hidden --glob '!.git/**' --glob '!node_modules/**' -g ${qPat} ${qRoot} 2>/dev/null | head -n ${n}; ` +
    `else ` +
    `find ${qRoot} ` +
    `\\( -path '*/.git/*' -o -path '*/.git' -o -path '*/node_modules/*' -o -path '*/node_modules' \\) -prune -o ` +
    `-type f -name ${namePat} -print 2>/dev/null | head -n ${n}; ` +
    `fi`
  );
}

export function buildRemoteGrepCommand(options: {
  pattern: string;
  root: string;
  include?: string;
  caseInsensitive?: boolean;
  headLimit: number;
}): string {
  const qPat = shellSingleQuote(options.pattern);
  const qRoot = shellSingleQuote(options.root);
  const n = Math.max(1, Math.min(options.headLimit, 5000));
  const ciRg = options.caseInsensitive ? ' -i' : '';
  const ciGrep = options.caseInsensitive ? ' -i' : '';
  const includeRg = options.include ? ` -g ${shellSingleQuote(options.include)}` : '';
  const includeGrep = options.include
    ? ` --include=${shellSingleQuote(options.include)}`
    : '';
  return (
    `if command -v rg >/dev/null 2>&1; then ` +
    `rg -n${ciRg} --hidden --glob '!.git/**' --glob '!node_modules/**'${includeRg} -e ${qPat} ${qRoot} 2>/dev/null | head -n ${n}; ` +
    `else ` +
    `grep -RIn${ciGrep}${includeGrep} --exclude-dir=.git --exclude-dir=node_modules -e ${qPat} ${qRoot} 2>/dev/null | head -n ${n}; ` +
    `fi`
  );
}

export function formatGlobResult(paths: string[], limit: number): string {
  if (paths.length === 0) return 'No files found';
  const truncated = paths.length >= limit;
  const lines = [...paths];
  if (truncated) {
    lines.push('');
    lines.push(
      `(Results truncated: showing first ${limit} results. Use a more specific pattern or path.)`,
    );
  }
  return lines.join('\n');
}

export function formatGrepResult(matches: string[], pattern: string, limit: number): string {
  if (matches.length === 0) return 'No matches found';
  const truncated = matches.length >= limit;
  const header = `Found ${matches.length} matches${truncated ? ' (truncated)' : ''} for ${JSON.stringify(pattern)}`;
  const body = matches.join('\n');
  const footer = truncated
    ? `\n\n(Results truncated at ${limit}. Narrow path/include or raise head_limit.)`
    : '';
  return `${header}\n${body}${footer}`;
}
