import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, openSync, readSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { Clock, IdSource } from '../contracts/commands.ts'

export interface ProcessRef {
  hostInstance: string
  pid: number
  startMarker: string
  nonce: string
  ownedJob: string
}
export interface ProcessResult { exitCode: number; output: string; terminationConfirmed: boolean }
export class ProcessStartError extends Error {
  readonly terminationConfirmed: boolean
  constructor(message: string, terminationConfirmed: boolean) { super(message); this.terminationConfirmed = terminationConfirmed }
}
export interface ProcessObservation { state: 'running' | 'exited' | 'unknown'; exitCode: number | null }
export interface StopOutcome { stopped: boolean; state: ProcessObservation['state'] }
export interface ProcessDeps { root: string; clock: Clock; ids: IdSource }
export interface ProcessOptions { timeoutMs?: number | null; signal?: AbortSignal }
export interface OwnedProcess { ref: ProcessRef; result: Promise<ProcessResult> }
interface Registration {
  ref: ProcessRef; child: ChildProcess; directory: string; control: string
  result: Promise<ProcessResult>; outcome?: ProcessResult
}
const owners = new Map<string, ProcessManager>()
const pause = () => new Promise<void>(done => setTimeout(done, 10))
export function checkTimeout(value?: number | null): number { return Number.isFinite(value) && value! > 0 ? Math.min(Math.max(Math.floor(value!), 1), 600000) : 120000 }
/**
 * Windows uses explicit paths as given and resolves bare commands from the checkout, then PATH.
 * PATHEXT supplies native executable suffixes. Batch files require an explicitly configured
 * interpreter. The job directory never participates in this search.
 */
export async function resolveExecutable(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const isFile = async (path: string): Promise<boolean> => { try { return (await lstat(path)).isFile() } catch { return false } }
  const missing = (detail: string): never => { throw new ProcessStartError('process_start_failed: executable not found: ' + detail, true) }
  const isBatch = (value: string): boolean => /\.(?:bat|cmd)$/i.test(value)
  if (isBatch(command)) throw new ProcessStartError('process_start_failed: batch files require an explicit interpreter', true)
  if (isAbsolute(command)) return await isFile(command) ? command : missing(command)
  if (/[\\/]/.test(command)) {
    const candidate = resolve(cwd, command)
    return await isFile(candidate) ? candidate : missing(candidate)
  }
  const names = [command]
  const windowsEnv = (name: string): string | undefined => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
  const extensions = (windowsEnv('PATHEXT') ?? '.EXE;.COM').split(';').map(value => value.trim()).filter(value => /^\.[a-z0-9]+$/i.test(value) && !isBatch(value))
  if (!extname(command)) names.push(...extensions.map(extension => command + extension))
  const directories = (windowsEnv('PATH') ?? '').split(';').map(value => value.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  for (const directory of [cwd, ...directories]) {
    for (const name of names) {
      const candidate = resolve(cwd, directory, name)
      if (await isFile(candidate)) return candidate
    }
  }
  return missing(command)
}
function equal(a: ProcessRef, b: ProcessRef): boolean { return ['hostInstance', 'pid', 'startMarker', 'nonce', 'ownedJob'].every(key => a[key as keyof ProcessRef] === b[key as keyof ProcessRef]) }
function boundedOutput(path: string): string {
  const fd = openSync(path, 'r')
  try { const buffer = Buffer.alloc(256000); return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8').slice(0, 64000) }
  finally { closeSync(fd) }
}
async function json(path: string): Promise<any> { try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) } catch { return undefined } }

/** Each manager owns live supervisor handles, not a catalogue of killable PIDs. Local files alone
 * never prove ownership after a restart. Supervisors retain a Job handle / process-group leader
 * until termination, so a reused PID can never become a termination target. */
export class ProcessManager {
  private readonly deps: ProcessDeps
  readonly hostInstance: string
  private readonly jobs = new Map<string, Registration>()
  constructor(deps: ProcessDeps) { this.deps = deps; this.hostInstance = deps.ids.next('host-instance'); owners.set(this.hostInstance, this) }
  refs(): ProcessRef[] { return [...this.jobs.values()].filter(job => !job.outcome).map(job => ({ ...job.ref })) }
  private owned(ref: ProcessRef): Registration | undefined {
    const job = ref && this.jobs.get(ref.ownedJob)
    return job && ref.hostInstance === this.hostInstance && equal(job.ref, ref) ? job : undefined
  }
  async inspectProcess(ref: ProcessRef): Promise<ProcessObservation> {
    const job = this.owned(ref)
    if (!job) return { state: 'unknown', exitCode: null }
    if (job.outcome) return job.outcome.terminationConfirmed ? { state: 'exited', exitCode: job.outcome.exitCode } : { state: 'unknown', exitCode: null }
    return job.child.exitCode === null && job.child.signalCode === null ? { state: 'running', exitCode: null } : { state: 'unknown', exitCode: null }
  }
  async stopOwnedProcessTree(ref: ProcessRef): Promise<StopOutcome> {
    const job = this.owned(ref)
    if (!job) return { stopped: false, state: 'unknown' }
    if (!job.outcome && job.child.exitCode === null && job.child.signalCode === null) await writeFile(job.control, ref.nonce + ':130', { mode: 0o600 })
    const result = await job.result
    return { stopped: result.terminationConfirmed, state: result.terminationConfirmed ? 'exited' : 'unknown' }
  }
  async start(input: readonly string[], cwd: string, options: ProcessOptions = {}): Promise<OwnedProcess> {
    const argv = Object.freeze([...input])
    if (!argv.length || argv.some(value => typeof value !== 'string' || value.includes('\0')) || !argv[0]) throw new Error('invalid_check_argv')
    const windows = process.platform === 'win32'
    const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DSH_|TASKFLOW_|OV_TASKFLOW_)/i.test(key)))
    // Bind the real executable before any process file exists; a missing program is a definite 127,
    // never an unproven effect. A same-named file elsewhere (job area, decoy PATH entry) cannot win.
    const executable = windows ? await resolveExecutable(argv[0], cwd, childEnv) : undefined
    const requestedRoot = resolve(this.deps.root)
    await mkdir(requestedRoot, { recursive: true, mode: 0o700 })
    // System temporary-directory parents can be aliases (macOS /var -> /private/var).
    // Resolve the parent while still rejecting a redirected process directory itself.
    const root = join(await realpath(dirname(requestedRoot)), basename(requestedRoot))
    if ((await lstat(root)).isSymbolicLink() || resolve(await realpath(root)) !== root) throw new Error('process_area_redirected')
    const directory = await mkdtemp(join(root, 'job-'))
    const nonce = this.deps.ids.next('process-nonce'), ownedJob = this.deps.ids.next('owned-job')
    const control = join(directory, 'stop'), ready = join(directory, 'ready.json'), receipt = join(directory, 'result.json'), output = join(directory, 'output')
    const config = { argv, cwd, ...(executable === undefined ? {} : { executable }), nonce, hostInstance: this.hostInstance, ownedJob, timeoutMs: checkTimeout(options.timeoutMs), control, ready, receipt, output, startedAt: this.deps.clock.now() }
    await writeFile(join(directory, 'config.json'), JSON.stringify(config), { mode: 0o600 })
    const script = join(directory, windows ? 'supervisor.ps1' : 'supervisor.cjs')
    await writeFile(script, windows ? windowsSupervisor : posixSupervisor, { mode: 0o600 })
    const fd = openSync(output, 'wx', 0o600)
    let child: ChildProcess
    try {
      // No pipes, shell expansion, caller-selected process group, or PID-only termination.
      // The supervisor must not pin the checkout as its own cwd: an external cleanup/replacement
      // of a finished worktree would then be impossible (Windows EBUSY even after the check exits).
      child = spawn(windows ? 'powershell.exe' : process.execPath, windows ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, join(directory, 'config.json')] : [script, join(directory, 'config.json')], { cwd: directory, shell: false, detached: !windows, windowsHide: true, stdio: ['ignore', fd, fd], env: childEnv })
    } finally { closeSync(fd) }
    let closed = false, spawnError: Error | undefined
    const closing = new Promise<void>(done => { child.once('error', error => { spawnError = error }); child.once('close', () => { closed = true; done() }) })
    const abort = () => { void writeFile(control, nonce + ':130', { mode: 0o600 }).catch(() => {}) }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    let registration: Registration | undefined
    const result = closing.then(async (): Promise<ProcessResult> => {
      options.signal?.removeEventListener('abort', abort)
      const value = await json(receipt)
      const terminationConfirmed = value?.nonce === nonce && value?.terminationConfirmed === true && (windows ? child.exitCode === 0 : child.signalCode === 'SIGKILL' || child.exitCode === 0)
      const outcome = { exitCode: terminationConfirmed && Number.isInteger(value.exitCode) ? value.exitCode as number : 127, output: boundedOutput(output), terminationConfirmed }
      if (registration) registration.outcome = outcome
      // Keep uncertain job files for explicit recovery; never clean a possibly live tree.
      if (spawnError) await rm(directory, { recursive: true, force: true })
      return outcome
    })
    let started
    while (!(started = await json(ready)) && !closed) await pause()
    if (!started || started.nonce !== nonce || !Number.isInteger(started.pid) || started.pid < 1 || typeof started.startMarker !== 'string') {
      const outcome = await result
      if (outcome.terminationConfirmed || spawnError) await rm(directory, { recursive: true, force: true })
      throw new ProcessStartError(spawnError ? 'process_start_failed: ' + spawnError.message : 'process_start_failed: ' + outcome.output.slice(0, 1000), outcome.terminationConfirmed || !!spawnError)
    }
    const ref = Object.freeze({ hostInstance: this.hostInstance, pid: started.pid as number, startMarker: started.startMarker as string, nonce, ownedJob })
    registration = { ref, child, directory, control, result }
    this.jobs.set(ownedJob, registration)
    // A short command can have exited while start read its handshake.
    if (closed) registration.outcome = await result
    return { ref: { ...ref }, result }
  }
  async dispose(): Promise<void> {
    for (const job of this.jobs.values()) { const stopped = await this.stopOwnedProcessTree(job.ref); if (stopped.stopped) await rm(job.directory, { recursive: true, force: true }) }
    if (owners.get(this.hostInstance) === this) owners.delete(this.hostInstance)
  }
}
export async function inspectProcess(ref: ProcessRef): Promise<ProcessObservation> { return (ref && owners.get(ref.hostInstance)?.inspectProcess(ref)) ?? { state: 'unknown', exitCode: null } }
export async function stopOwnedProcessTree(ref: ProcessRef): Promise<StopOutcome> { return (ref && owners.get(ref.hostInstance)?.stopOwnedProcessTree(ref)) ?? { stopped: false, state: 'unknown' } }

// The detached supervisor remains the registered process-group leader until the group is killed.
// Thus kill(-pgid) never races a reused leader PID, including after the command exits first.
const posixSupervisor = String.raw`const fs = require('node:fs')
const { spawn } = require('node:child_process')
const c = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
let settled = false, timer, monitor
function finish(exitCode) {
  if (settled) return
  settled = true; clearTimeout(timer); clearInterval(monitor)
  fs.writeFileSync(c.receipt, JSON.stringify({ nonce: c.nonce, exitCode, terminationConfirmed: true }))
  // This live process owns this process group; it cannot have been reused.
  process.kill(-process.pid, 'SIGKILL')
}
const child = spawn(c.argv[0], c.argv.slice(1), { cwd: c.cwd, shell: false, stdio: 'inherit' })
child.once('error', () => finish(127))
child.once('spawn', () => {
  fs.writeFileSync(c.ready, JSON.stringify({ nonce: c.nonce, pid: child.pid, startMarker: c.nonce + ':' + process.hrtime.bigint() }))
  timer = setTimeout(() => finish(124), c.timeoutMs)
  monitor = setInterval(() => {
    try { if (fs.readFileSync(c.control, 'utf8') === c.nonce + ':130') return finish(130) } catch {}
    if (fs.statSync(c.output).size > 4 * 1024 * 1024) finish(1)
  }, 10)
})
child.once('exit', code => finish(code === null ? 1 : code))
`

// Windows has no safe negative-PID group API. The supervisor creates the command suspended,
// assigns it to a kernel Job with KILL_ON_JOB_CLOSE, then resumes it. Every descendant inherits
// membership. Cancellation addresses that held Job handle, never a PID or a command-line match.
const windowsSupervisor = String.raw`param([string]$configPath)
$ErrorActionPreference = 'Stop'
$c = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
public sealed class OwnedCheckJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFO { public uint cb; public IntPtr reserved, desktop, title; public uint x,y,xSize,ySize,xCount,yCount,fill,flags; public ushort show,cbReserved; public IntPtr reserved2,stdin,stdout,stderr; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process,thread; public uint pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long user,kernel; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong r,w,o,rb,wb,ob; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long user,kernel,periodUser,periodKernel; public uint faults,total,active,terminated; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int type,IntPtr data,uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int type,out ACCOUNTING info,uint length,IntPtr ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string exe,StringBuilder args,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFO si,out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h,out long create,out long exit,out long kernel,out long user);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  IntPtr job,process;
  public uint Pid; public string StartMarker;
  static string Quote(string s) {
    var b=new StringBuilder("\""); int n=0;
    foreach(char x in s) { if(x=='\\') { n++; continue; } if(x=='"') { b.Append('\\',n*2+1); b.Append(x); } else { b.Append('\\',n); b.Append(x); } n=0; }
    b.Append('\\',n*2); b.Append('"'); return b.ToString();
  }
  public OwnedCheckJob(string[] argv,string executable,string cwd) {
    if(string.IsNullOrEmpty(executable)) throw new Win32Exception(87);
    job=CreateJobObject(IntPtr.Zero,null); if(job==IntPtr.Zero) throw new Win32Exception();
    var limits=new EXTENDED_LIMIT(); limits.basic.flags=0x2000;
    int size=Marshal.SizeOf(limits); IntPtr data=Marshal.AllocHGlobal(size);
    try { Marshal.StructureToPtr(limits,data,false); if(!SetInformationJobObject(job,9,data,(uint)size)) throw new Win32Exception(); }
    finally { Marshal.FreeHGlobal(data); }
    var args=new StringBuilder(); foreach(string s in argv) { if(args.Length>0) args.Append(' '); args.Append(Quote(s)); }
    var si=new STARTUPINFO(); si.cb=(uint)Marshal.SizeOf(si); si.flags=0x100; si.stdin=GetStdHandle(-10); si.stdout=GetStdHandle(-11); si.stderr=GetStdHandle(-12);
    PROCESS_INFORMATION pi;
    if(!CreateProcess(executable,args,IntPtr.Zero,IntPtr.Zero,true,0x08000004,IntPtr.Zero,cwd,ref si,out pi)) { Dispose(); throw new Win32Exception(); }
    process=pi.process;
    try {
      if(!AssignProcessToJobObject(job,process)) { TerminateProcess(process,127); throw new Win32Exception(); }
      long create,exit,kernel,user; if(!GetProcessTimes(process,out create,out exit,out kernel,out user)) throw new Win32Exception();
      Pid=pi.pid; StartMarker=create.ToString();
      if(ResumeThread(pi.thread)==0xffffffff) throw new Win32Exception();
    } catch { TerminateProcess(process,127); Dispose(); throw; } finally { CloseHandle(pi.thread); }
  }
  public bool Exited() { return WaitForSingleObject(process,0)==0; }
  public int ExitCode() { uint code; if(!GetExitCodeProcess(process,out code)) return 1; return unchecked((int)code); }
  public bool Stop(int code) {
    if(!TerminateJobObject(job,unchecked((uint)code))) return false;
    for(int n=0;n<500;n++) { ACCOUNTING a; if(!QueryInformationJobObject(job,1,out a,(uint)Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero)) return false; if(a.active==0) return true; System.Threading.Thread.Sleep(10); }
    return false;
  }
  public void Dispose() { if(job!=IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; } if(process!=IntPtr.Zero) { CloseHandle(process); process=IntPtr.Zero; } }
}
'@
$job = $null
try {
  $job = [OwnedCheckJob]::new([string[]]$c.argv, [string]$c.executable, [string]$c.cwd)
  @{nonce=$c.nonce;pid=$job.Pid;startMarker=$job.StartMarker} | ConvertTo-Json -Compress | Set-Content -LiteralPath $c.ready -Encoding UTF8
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $exitCode = 1
  while ($true) {
    if ((Test-Path -LiteralPath $c.control) -and ((Get-Content -LiteralPath $c.control -Raw) -eq ($c.nonce + ':130'))) { $exitCode=130; break }
    if ($job.Exited()) { $exitCode=$job.ExitCode(); break }
    if ($watch.ElapsedMilliseconds -ge $c.timeoutMs) { $exitCode=124; break }
    if ((Get-Item -LiteralPath $c.output).Length -gt 4194304) { $exitCode=1; break }
    Start-Sleep -Milliseconds 10
  }
  $confirmed = $job.Stop($exitCode)
  @{nonce=$c.nonce;exitCode=$exitCode;terminationConfirmed=$confirmed} | ConvertTo-Json -Compress | Set-Content -LiteralPath $c.receipt -Encoding UTF8
} catch {
  @{nonce=$c.nonce;exitCode=127;terminationConfirmed=($null -eq $job)} | ConvertTo-Json -Compress | Set-Content -LiteralPath $c.receipt -Encoding UTF8
  [Console]::Error.WriteLine($_.Exception.Message)
} finally { if ($null -ne $job) { $job.Dispose() } }
`
