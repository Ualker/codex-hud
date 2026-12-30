import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { resolveHudStateFile } from '../utils/state-dir.js';

const execFileAsync = promisify(execFile);

export interface ConsoleSize {
  width: number;
  height?: number;
}

// Codex CLI spawns stdio MCP children on Windows with an isolated console
// (CREATE_NO_WINDOW), so opening \\.\CONOUT$ directly reports a fixed 120x30
// hidden buffer instead of the user's terminal. This small Win32 helper
// attaches read-only to the parent Codex process's console and replies with
// its live srWindow dimensions on demand over piped stdio.
const WIN_CONSOLE_PROBE_CS = `using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

internal static class WinConsoleSizeProbe {
  private const uint GENERIC_READ = 0x80000000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint OPEN_EXISTING = 3u;
  private const uint TH32CS_SNAPPROCESS = 0x00000002u;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  private struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  private struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  private struct CONSOLE_SCREEN_BUFFER_INFO {
    public COORD dwSize;
    public COORD dwCursorPosition;
    public ushort wAttributes;
    public SMALL_RECT srWindow;
    public COORD dwMaximumWindowSize;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct PROCESSENTRY32W {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool FreeConsole();

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AttachConsole(uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetConsoleCtrlHandler(IntPtr handlerRoutine, bool add);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetConsoleScreenBufferInfo(IntPtr hConsoleOutput, out CONSOLE_SCREEN_BUFFER_INFO info);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  private static bool AttachAncestor(uint startPid) {
    if (startPid != 0 && AttachConsole(startPid)) return true;
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return false;
    var parents = new Dictionary<uint, uint>();
    try {
      var entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32FirstW(snap, ref entry)) {
        do {
          parents[entry.th32ProcessID] = entry.th32ParentProcessID;
        } while (Process32NextW(snap, ref entry));
      }
    } finally {
      CloseHandle(snap);
    }
    uint current = startPid;
    for (int hop = 0; hop < 4; hop++) {
      uint next;
      if (!parents.TryGetValue(current, out next) || next == 0 || next == current) break;
      if (AttachConsole(next)) return true;
      current = next;
    }
    return false;
  }

  private static string ReadSize() {
    IntPtr handle = CreateFileW("\\\\\\\\.\\\\CONOUT$", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0u, IntPtr.Zero);
    if (handle == INVALID_HANDLE_VALUE || handle == IntPtr.Zero) return "0 0";
    try {
      CONSOLE_SCREEN_BUFFER_INFO info;
      if (!GetConsoleScreenBufferInfo(handle, out info)) return "0 0";
      int cols = info.srWindow.Right - info.srWindow.Left + 1;
      int rows = info.srWindow.Bottom - info.srWindow.Top + 1;
      if (cols <= 0 || rows <= 0) return "0 0";
      return cols.ToString() + " " + rows.ToString();
    } finally {
      CloseHandle(handle);
    }
  }

  public static int Main(string[] args) {
    uint targetPid;
    if (args.Length < 1 || !uint.TryParse(args[0], out targetPid)) return 2;
    SetConsoleCtrlHandler(IntPtr.Zero, true);
    FreeConsole();
    if (!AttachAncestor(targetPid)) return 2;
    try {
      Console.Out.WriteLine(ReadSize());
      Console.Out.Flush();
      while (Console.In.ReadLine() != null) {
        Console.Out.WriteLine(ReadSize());
        Console.Out.Flush();
      }
      return 0;
    } catch {
      return 0;
    } finally {
      FreeConsole();
    }
  }
}
`;

export const probeHash = createHash('sha256').update(WIN_CONSOLE_PROBE_CS).digest('hex').slice(0, 12);
const probePrefix = 'win-console-size-';
const probeFileName = `${probePrefix}${probeHash}.exe`;

export function probeExecutablePath(stateDir?: string): string | null {
  return stateDir ? join(stateDir, probeFileName) : resolveHudStateFile(probeFileName);
}

export function findCscExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  for (const arch of ['Framework64', 'Framework']) {
    const candidate = join(root, 'Microsoft.NET', arch, 'v4.0.30319', 'csc.exe');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function parseConsoleSizeLine(line: string): ConsoleSize | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || width <= 0 || width > 512) return undefined;
  if (!Number.isInteger(height) || height <= 0 || height > 512) return { width };
  return { width, height };
}

export function cleanupWinConsoleProbes(stateDir: string, keep?: string): void {
  try {
    for (const name of readdirSync(stateDir)) {
      if (!name.startsWith(probePrefix) || !name.endsWith('.exe')) continue;
      const full = join(stateDir, name);
      if (keep && full === keep) continue;
      rmSync(full, { force: true });
    }
  } catch { /* Best-effort cleanup of stale helper binaries. */ }
}

export async function ensureWinConsoleProbe(options: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  csc?: string;
} = {}): Promise<string | undefined> {
  const target = probeExecutablePath(options.stateDir);
  if (!target) return undefined;
  const stateDir = dirname(target);
  if (existsSync(target)) return target;
  const csc = options.csc ?? findCscExecutable(options.env);
  if (!csc) return undefined;
  mkdirSync(stateDir, { recursive: true });
  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const srcFile = join(stateDir, `${probePrefix}${nonce}.cs`);
  const tmpExe = join(stateDir, `${probePrefix}${nonce}.exe`);
  try {
    writeFileSync(srcFile, WIN_CONSOLE_PROBE_CS, { encoding: 'utf8', flag: 'wx' });
    await execFileAsync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${tmpExe}`, srcFile], {
      timeout: 15_000,
      windowsHide: true,
    });
    try {
      renameSync(tmpExe, target);
    } catch {
      if (!existsSync(target)) return undefined;
    }
    cleanupWinConsoleProbes(stateDir, target);
    return existsSync(target) ? target : undefined;
  } catch {
    return existsSync(target) ? target : undefined;
  } finally {
    rmSync(srcFile, { force: true });
    rmSync(tmpExe, { force: true });
  }
}

export interface WinConsoleMonitorOptions {
  parentPid?: number;
  minIntervalMs?: number;
  retryAfterMs?: number;
  prepare?: () => Promise<string | undefined>;
  spawnProbe?: (exe: string, parentPid: number) => ChildProcess;
}

export class WinConsoleSizeMonitor {
  private readonly parentPid: number;
  private readonly minIntervalMs: number;
  private readonly retryAfterMs: number;
  private readonly prepare: () => Promise<string | undefined>;
  private readonly spawnProbe: (exe: string, parentPid: number) => ChildProcess;
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private latest?: ConsoleSize;
  private lastSampleAt = 0;
  private nextRetryAt = 0;
  private pending?: { promise: Promise<void>; resolve: () => void };
  private closed = false;
  private unavailable = false;

  constructor(options: WinConsoleMonitorOptions = {}) {
    this.parentPid = options.parentPid ?? process.ppid;
    this.minIntervalMs = options.minIntervalMs ?? 150;
    this.retryAfterMs = options.retryAfterMs ?? 5000;
    this.prepare = options.prepare ?? (() => ensureWinConsoleProbe());
    this.spawnProbe = options.spawnProbe ?? ((exe, pid) => spawn(exe, [String(pid)], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    }));
    if (this.parentPid > 0) void this.start();
  }

  private settlePending() {
    const current = this.pending;
    if (!current) return;
    this.pending = undefined;
    current.resolve();
  }

  private start(): Promise<void> {
    if (this.closed || this.unavailable || this.child || this.starting) {
      return this.starting ?? Promise.resolve();
    }
    if (Date.now() < this.nextRetryAt) return Promise.resolve();
    this.starting = (async () => {
      try {
        const exe = await this.prepare();
        if (this.closed) return;
        if (!exe) {
          this.unavailable = true;
          return;
        }
        const child = this.spawnProbe(exe, this.parentPid);
        this.child = child;
        child.unref?.();
        (child.stdin as NodeJS.WritableStream & { unref?: () => void } | null)?.unref?.();
        (child.stdout as NodeJS.ReadableStream & { unref?: () => void } | null)?.unref?.();
        let resolveInitial!: () => void;
        this.pending = { promise: new Promise<void>(r => { resolveInitial = r; }), resolve: resolveInitial };
        child.stdin?.on('error', () => { /* Child exited between writes. */ });
        if (child.stdout) {
          const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
          lines.on('line', line => {
            const parsed = parseConsoleSizeLine(line);
            if (parsed) {
              this.latest = parsed;
              this.lastSampleAt = Date.now();
            }
            this.settlePending();
          });
        }
        const onStop = (code?: number | null) => {
          if (this.child === child) this.child = undefined;
          // Exit code 2 means no parent console exists (e.g. headless test); do not respawn.
          if (code === 2) this.unavailable = true;
          else if (!this.closed) this.nextRetryAt = Date.now() + this.retryAfterMs;
          this.settlePending();
        };
        child.once('error', () => onStop(null));
        child.once('exit', code => onStop(code));
      } finally {
        this.starting = undefined;
      }
    })();
    return this.starting;
  }

  async read(graceMs?: number): Promise<ConsoleSize | undefined> {
    if (this.closed) return this.latest;
    if (!this.child && !this.unavailable) void this.start();
    const limit = graceMs ?? (this.latest ? 15 : 40);
    const startedAt = Date.now();
    const wait = async () => {
      if (this.starting) {
        await this.starting;
        if (this.closed || (this.latest && this.lastSampleAt >= startedAt)) return;
      }
      if (this.closed) return;
      if (this.pending) {
        await this.pending.promise;
        return;
      }
      const now = Date.now();
      if (this.child?.stdin?.writable && now - this.lastSampleAt >= this.minIntervalMs) {
        let resolve!: () => void;
        const promise = new Promise<void>(r => { resolve = r; });
        this.pending = { promise, resolve };
        try {
          this.child.stdin.write('\n');
        } catch {
          this.settlePending();
          return;
        }
        await promise;
      }
    };
    if (limit > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          wait(),
          new Promise<void>(resolve => { timer = setTimeout(resolve, limit).unref(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      void wait();
    }
    return this.latest;
  }

  close(): void {
    this.closed = true;
    this.settlePending();
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
}
