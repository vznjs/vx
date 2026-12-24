/*
 * vx-observe: report the file calls of a command and everything it starts.
 *
 *   vx-observe <fd> <reads: 0|1>[s] <program> [args...]
 *
 * With `s`, in a sandbox: its process ids start at a random one, and root
 * is refused the machine's settings in /proc.
 *
 * The command runs under a seccomp filter that hands each file call to
 * this process (SECCOMP_RET_USER_NOTIF). Every call is let through
 * unchanged (SECCOMP_USER_NOTIF_FLAG_CONTINUE): this reports, the mount
 * table enforces. One line per reported call goes to <fd>:
 *
 *   a read call that will fail, as strace writes one (violations.ts reads
 *   both), the path as the caller spelled it and a relative one's
 *   directory as `strace -y` names it, or by a `chdir` line before a call
 *   that takes no directory:
 *     <pid> openat(AT_FDCWD</its/cwd>, "<path>", O_RDONLY) = -1 ENOENT (x)
 *     <pid> chdir("/its/cwd") = 0
 *     <pid> access("<path>", F_OK) = -1 ENOENT (x)
 *   with <reads> 1, an open or readlink that will succeed, the path whole; a
 *   program that will start is one too (the kernel reads it, with no open):
 *     <pid> openat(AT_FDCWD, "</abs/path>", O_RDONLY) = 3
 *   a call that writes, creates, removes, renames or changes a path, whole:
 *     W <call> "</abs/path>"
 *   after a write's line, when the folder it names is missing, whole:
 *     N "</abs/path>"
 *   after an open's write line, when it truncates (O_TRUNC), whole:
 *     T "</abs/path>"
 *   a folder opened to list (O_DIRECTORY) that will open, whole:
 *     L "</abs/path>"
 *   after a write's or a refused read's line, where the path leads when a
 *   link on the way takes it elsewhere, both whole:
 *     R "</abs/path>" "</real/path>"
 *
 * A call that says what an earlier one said is not written again: a tool
 * asks for the same few missing files by the ten thousand.
 *
 * A relative path's directory is the caller's cwd or directory
 * descriptor, read from /proc; every path is escaped as a C string. A
 * path is read from the caller's memory, which the caller can change
 * under us: a line is a report, never a decision.
 *
 * Why not strace: ptrace stops a tracee twice per traced call, and strace
 * stops a new child at EVERY call until its first traced one, 4 ms per
 * spawn from Bun, Node or Python (2026-11-17). A notification is one
 * round trip, and a new process costs nothing.
 *
 * No libc: one file builds for x86_64 and aarch64 with any clang, and the
 * binary is a few kilobytes vx embeds (scripts/build-observe.ts).
 *
 * The write calls and their arguments follow apply-seccomp.c's observer in
 * @anthropic-ai/sandbox-runtime (Apache-2.0), which this replaces where it
 * runs: the kernel allows one listener per task.
 */

typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned short u16;
typedef unsigned char u8;
typedef long i64;

#if defined(__x86_64__)
#define ARCH 0xC000003Eu
enum {
  NR_read = 0, NR_write = 1, NR_close = 3, NR_ioctl = 16, NR_pipe2 = 293, NR_clone = 56,
  NR_execve = 59, NR_ptrace = 101, NR_exit = 60, NR_geteuid = 107, NR_getrandom = 318, NR_tkill = 200, NR_rt_sigaction = 13, NR_chdir = 80, NR_statx = 332, NR_newfstatat = 262, NR_stat = 4, NR_lstat = 6, NR_statfs = 137, NR_exit_group = 231, NR_wait4 = 61, NR_kill = 62, NR_tgkill = 234, NR_getpid = 39, NR_setpgid = 109, NR_getrusage = 98,
  NR_prctl = 157, NR_seccomp = 317, NR_process_vm_readv = 310, NR_readlinkat = 267,
  NR_faccessat = 269, NR_faccessat2 = 439, NR_ppoll = 271, NR_rt_sigprocmask = 14, NR_rt_sigpending = 127,
  NR_signalfd4 = 289, NR_fcntl = 72, NR_openat = 257, NR_openat2 = 437,
  NR_unlinkat = 263, NR_mkdirat = 258, NR_mknodat = 259, NR_symlinkat = 266, NR_linkat = 265,
  NR_renameat = 264, NR_renameat2 = 316, NR_fchmodat = 268, NR_fchmodat2 = 452,
  NR_fchownat = 260, NR_utimensat = 280,
  NR_open = 2, NR_creat = 85, NR_access = 21, NR_readlink = 89, NR_unlink = 87, NR_rmdir = 84,
  NR_rename = 82, NR_link = 86, NR_symlink = 88, NR_mkdir = 83, NR_mknod = 133,
  NR_truncate = 76, NR_chmod = 90, NR_chown = 92, NR_lchown = 94, NR_utime = 132, NR_utimes = 235,
};
#define O_NOFOLLOW 0400000
#define O_DIRECTORY 0200000
#define LSTAT(nr) ((nr) == NR_lstat ? AT_SYMLINK_NOFOLLOW : 0)
#elif defined(__aarch64__)
#define ARCH 0xC00000B7u
enum {
  NR_read = 63, NR_write = 64, NR_close = 57, NR_ioctl = 29, NR_pipe2 = 59, NR_clone = 220,
  NR_execve = 221, NR_ptrace = 117, NR_exit = 93, NR_geteuid = 175, NR_getrandom = 278, NR_tkill = 130, NR_rt_sigaction = 134, NR_chdir = 49, NR_statx = 291, NR_newfstatat = 79, NR_statfs = 43, NR_exit_group = 94, NR_wait4 = 260, NR_kill = 129, NR_tgkill = 131, NR_getpid = 172, NR_setpgid = 154, NR_getrusage = 165,
  NR_prctl = 167, NR_seccomp = 277, NR_process_vm_readv = 270, NR_readlinkat = 78,
  NR_faccessat = 48, NR_faccessat2 = 439, NR_ppoll = 73, NR_rt_sigprocmask = 135, NR_rt_sigpending = 136,
  NR_signalfd4 = 74, NR_fcntl = 25, NR_openat = 56, NR_openat2 = 437,
  NR_unlinkat = 35, NR_mkdirat = 34, NR_mknodat = 33, NR_symlinkat = 36, NR_linkat = 37,
  NR_renameat = 38, NR_renameat2 = 276, NR_fchmodat = 53, NR_fchmodat2 = 452,
  NR_fchownat = 54, NR_utimensat = 88, NR_truncate = 45,
};
#define O_NOFOLLOW 0100000
#define O_DIRECTORY 040000
#define LSTAT(nr) 0
#else
#error "vx-observe builds for x86_64 and aarch64"
#endif

enum {
  O_WRONLY = 1, O_RDWR = 2, O_CREAT = 0100, O_TRUNC = 01000, O_APPEND = 02000,
  O_CLOEXEC = 02000000, O_PATH = 010000000,
  AT_FDCWD = -100, AT_SYMLINK_NOFOLLOW = 0x100, AT_EACCESS = 0x200, AT_EMPTY_PATH = 0x1000,
  R_OK = 4, X_OK = 1, F_OK = 0,
  ENOENT = 2, EPERM = 1, EINTR = 4, EIO = 5, ENOSPC = 28, EACCES = 13, EFAULT = 14, EINVAL = 22, EROFS = 30, ENOSYS = 38,
  SIGCHLD = 17, SIGCONT = 18, SIGTTOU = 22, SA_RESTART = 0x10000000,
  ERESTARTSYS = 512, ERESTARTNOINTR = 513, ESRCH = 3,
  PTRACE_TRACEME = 0, PTRACE_ATTACH = 16, PTRACE_INTERRUPT = 0x4207,
  PTRACE_CONT = 7, PTRACE_DETACH = 17, PTRACE_GETSIGINFO = 0x4202, PTRACE_SETSIGINFO = 0x4203,
  PTRACE_GETREGSET = 0x4204, PTRACE_SEIZE = 0x4206, PTRACE_LISTEN = 0x4208,
  PTRACE_O_FORKS = 2 | 4 | 8, PTRACE_O_EXEC = 16, PTRACE_EVENT_EXEC = 4, PTRACE_EVENT_STOP = 128,
  WNOHANG = 1, WALL = 0x40000000,
  CLONE_VM = 0x100, CLONE_FS = 0x200, CLONE_FILES = 0x400, CLONE_SIGHAND = 0x800,
  CLONE_THREAD = 0x10000,
  PR_SET_CHILD_SUBREAPER = 36, PR_SET_NO_NEW_PRIVS = 38,
  SECCOMP_SET_MODE_FILTER = 1,
  FLAG_NEW_LISTENER = 1 << 3, FLAG_TSYNC_ESRCH = 1 << 4, FLAG_WAIT_KILLABLE_RECV = 1 << 5,
  POLLIN = 1, POLLERR = 8, POLLHUP = 16,
  PATH_CAP = 4096,
  NR_pidfd_open = 434, PIDFD_THREAD = 0200,
};
#define WRITE_MASK (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)
#define RET_ALLOW 0x7fff0000u
#define RET_USER_NOTIF 0x7fc00000u
#define NOTIF_RECV 0xC0502100u
#define NOTIF_SEND 0xC0182101u
#define NOTIF_ID_VALID 0x40082102u
#define NOTIF_SET_FLAGS 0x40082104u

static long sys(long nr, long a, long b, long c, long d, long e, long f) {
#if defined(__x86_64__)
  register long r10 __asm__("r10") = d;
  register long r8 __asm__("r8") = e;
  register long r9 __asm__("r9") = f;
  long ret;
  __asm__ volatile("syscall"
                   : "=a"(ret)
                   : "a"(nr), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9)
                   : "rcx", "r11", "memory");
  return ret;
#else
  register long x8 __asm__("x8") = nr;
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d;
  register long x4 __asm__("x4") = e;
  register long x5 __asm__("x5") = f;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
#endif
}
#define S0(n) sys(n, 0, 0, 0, 0, 0, 0)
#define S1(n, a) sys(n, (long)(a), 0, 0, 0, 0, 0)
#define S2(n, a, b) sys(n, (long)(a), (long)(b), 0, 0, 0, 0)
#define S3(n, a, b, c) sys(n, (long)(a), (long)(b), (long)(c), 0, 0, 0)
#define S4(n, a, b, c, d) sys(n, (long)(a), (long)(b), (long)(c), (long)(d), 0, 0)
#define S5(n, a, b, c, d, e) sys(n, (long)(a), (long)(b), (long)(c), (long)(d), (long)(e), 0)
#define S6(n, a, b, c, d, e, f) sys(n, (long)(a), (long)(b), (long)(c), (long)(d), (long)(e), (long)(f))

/* The compiler may call these for a struct copy or a cleared buffer. */
void *memcpy(void *d, const void *s, u64 n) {
  u8 *a = d;
  const u8 *b = s;
  while (n--) *a++ = *b++;
  return d;
}
void *memset(void *d, int c, u64 n) {
  u8 *a = d;
  while (n--) *a++ = (u8)c;
  return d;
}

static u64 len(const char *s) {
  u64 n = 0;
  while (s[n]) n++;
  return n;
}

static void fail(const char *why) {
  static const char name[] = "vx-observe: ";
  S3(NR_write, 2, name, sizeof name - 1);
  S3(NR_write, 2, why, len(why));
  S3(NR_write, 2, "\n", 1);
  S1(NR_exit_group, 125);
}

static long number(const char *s) {
  long n = 0;
  int neg = *s == '-';
  if (neg) s++;
  if (!*s) return -1;
  for (; *s; s++) {
    if (*s < '0' || *s > '9') return -1;
    n = n * 10 + (*s - '0');
  }
  return neg ? -n : n;
}

/* ---- What is observed ------------------------------------------------- */

enum kind { OPEN, OPEN2, EXEC, CHDIR, ACCESS, STAT, READLINK, WRITE };

struct call {
  int nr;
  const char *name;
  u8 kind;
  signed char path, path2, flags, dirfd, dirfd2;
};

/* One table for the filter and the supervisor, so they cannot drift.
 * `flags` is the argument holding an open's flags, an access's mode or a
 * stat's AT_* flags. */
static const struct call CALLS[] = {
  {NR_openat, "openat", OPEN, 1, -1, 2, 0, -1},
  {NR_openat2, "openat2", OPEN2, 1, -1, -1, 0, -1},
  {NR_execve, "execve", EXEC, 0, -1, -1, -1, -1},
  /* A refused `cd` is a refused read of the directory. */
  {NR_chdir, "chdir", CHDIR, 0, -1, -1, -1, -1},
  {NR_faccessat, "faccessat", ACCESS, 1, -1, 2, 0, -1},
  {NR_faccessat2, "faccessat2", ACCESS, 1, -1, 2, 0, -1},
  /* A stat that finds nothing is a refused read: uutils cat (Ubuntu 26)
   * statx-es a file before it opens it, and on ENOENT never opens. An
   * lstat too: vite's tsconfig lookup lstats `../../tsconfig.build.json`,
   * meets ENOENT and never opens it, and the task failed named nowhere.
   * Its round trip costs tsc -b ~5%, a walk (git status, find) far more:
   * see docs/modules/sandbox.md (M, 2026-12-10). */
  {NR_statx, "statx", STAT, 1, -1, 2, 0, -1},
  {NR_newfstatat, "newfstatat", STAT, 1, -1, 3, 0, -1},
  {NR_readlinkat, "readlinkat", READLINK, 1, -1, -1, 0, -1},
  {NR_unlinkat, "unlinkat", WRITE, 1, -1, -1, 0, -1},
  {NR_mkdirat, "mkdirat", WRITE, 1, -1, -1, 0, -1},
  {NR_mknodat, "mknodat", WRITE, 1, -1, -1, 0, -1},
  {NR_symlinkat, "symlinkat", WRITE, 2, -1, -1, 1, -1},
  {NR_linkat, "linkat", WRITE, 1, 3, -1, 0, 2},
  {NR_renameat, "renameat", WRITE, 1, 3, -1, 0, 2},
  {NR_renameat2, "renameat2", WRITE, 1, 3, -1, 0, 2},
  {NR_fchmodat, "fchmodat", WRITE, 1, -1, -1, 0, -1},
  {NR_fchmodat2, "fchmodat2", WRITE, 1, -1, -1, 0, -1},
  {NR_fchownat, "fchownat", WRITE, 1, -1, -1, 0, -1},
  {NR_utimensat, "utimensat", WRITE, 1, -1, -1, 0, -1},
  {NR_truncate, "truncate", WRITE, 0, -1, -1, -1, -1},
#if defined(__x86_64__)
  /* The calls before the *at forms: glibc and coreutils still make them
   * on x86_64. aarch64 never had them. */
  {NR_open, "open", OPEN, 0, -1, 1, -1, -1},
  {NR_access, "access", ACCESS, 0, -1, 1, -1, -1},
  {NR_stat, "stat", STAT, 0, -1, -1, -1, -1},
  {NR_lstat, "lstat", STAT, 0, -1, -1, -1, -1},
  {NR_readlink, "readlink", READLINK, 0, -1, -1, -1, -1},
  {NR_creat, "creat", WRITE, 0, -1, -1, -1, -1},
  {NR_unlink, "unlink", WRITE, 0, -1, -1, -1, -1},
  {NR_rmdir, "rmdir", WRITE, 0, -1, -1, -1, -1},
  {NR_rename, "rename", WRITE, 0, 1, -1, -1, -1},
  {NR_link, "link", WRITE, 0, 1, -1, -1, -1},
  {NR_symlink, "symlink", WRITE, 1, -1, -1, -1, -1},
  {NR_mkdir, "mkdir", WRITE, 0, -1, -1, -1, -1},
  {NR_mknod, "mknod", WRITE, 0, -1, -1, -1, -1},
  {NR_chmod, "chmod", WRITE, 0, -1, -1, -1, -1},
  {NR_chown, "chown", WRITE, 0, -1, -1, -1, -1},
  {NR_lchown, "lchown", WRITE, 0, -1, -1, -1, -1},
  {NR_utime, "utime", WRITE, 0, -1, -1, -1, -1},
  {NR_utimes, "utimes", WRITE, 0, -1, -1, -1, -1},
#endif
};
#define NCALLS ((int)(sizeof CALLS / sizeof CALLS[0]))

static const struct call *find(int nr) {
  for (int i = 0; i < NCALLS; i++)
    if (CALLS[i].nr == nr) return &CALLS[i];
  return 0;
}

struct insn {
  u16 code;
  u8 jt, jf;
  u32 k;
};
struct prog {
  u16 n;
  struct insn *f;
};

/* SIGCHLD, SIGUSR1, SIGUSR2, SIGALRM, SIGVTALRM, SIGPROF. Not the stop signals. */
static const u8 CAUGHT[] = {17, 10, 12, 14, 26, 27};
#define NCAUGHT ((int)sizeof CAUGHT)
static int caught(int sig) {
  for (int i = 0; i < NCAUGHT; i++)
    if (CAUGHT[i] == sig) return 1;
  return 0;
}

/* load arch; other arch: allow. load nr; x32: allow. a stat of a
 * descriptor (AT_EMPTY_PATH): allow. each call: notify. allow. */
static int filter(struct insn *f) {
  int n = 0;
  f[n++] = (struct insn){0x20, 0, 0, 4};
  f[n++] = (struct insn){0x15, 1, 0, ARCH};
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
  f[n++] = (struct insn){0x20, 0, 0, 0};
#if defined(__x86_64__)
  f[n++] = (struct insn){0x35, 0, 1, 0x40000000u};
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
#endif
  /* fstat is a statx or newfstatat of "" with AT_EMPTY_PATH, made by
   * nearly every program: it names no path, so it skips the supervisor's
   * round trip. The kernel ignores AT_EMPTY_PATH
   * beside a path that is not empty, so a caller passing both is not
   * observed: the filter cannot read the path, and the round trip on
   * every fstat is the cost the flag saves. The flags are an int: the
   * argument's low word. */
  int at[NCALLS], m = 0;
  for (int i = 0; i < NCALLS; i++) {
    if (CALLS[i].kind != STAT || CALLS[i].flags < 0) continue;
    f[n++] = (struct insn){0x15, 0, 2, (u32)CALLS[i].nr};
    f[n++] = (struct insn){0x20, 0, 0, (u32)(16 + 8 * CALLS[i].flags)};
    at[m++] = n;
    f[n++] = (struct insn){0x45, 0, 0, AT_EMPTY_PATH};
  }
  /* A handler being set (`handler`) for a signal that comes while a program works; no question. */
  f[n++] = (struct insn){0x15, 0, (u8)(NCAUGHT + 6), NR_rt_sigaction};
  f[n++] = (struct insn){0x20, 0, 0, 16};
  for (int i = 0; i < NCAUGHT; i++) f[n++] = (struct insn){0x15, (u8)(NCAUGHT - i), 0, (u32)CAUGHT[i]};
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
  f[n++] = (struct insn){0x20, 0, 0, 24};
  f[n++] = (struct insn){0x15, 1, 0, 0};
  f[n++] = (struct insn){0x06, 0, 0, RET_USER_NOTIF};
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
  /* A tracer the task brings (`tracer`): traceme, attach, seize. */
  f[n++] = (struct insn){0x15, 0, 6, NR_ptrace};
  f[n++] = (struct insn){0x20, 0, 0, 16};
  f[n++] = (struct insn){0x15, 3, 0, PTRACE_TRACEME};
  f[n++] = (struct insn){0x15, 2, 0, PTRACE_ATTACH};
  f[n++] = (struct insn){0x15, 1, 0, PTRACE_SEIZE};
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
  f[n++] = (struct insn){0x06, 0, 0, RET_USER_NOTIF};
  for (int i = 0; i < NCALLS; i++)
    f[n++] = (struct insn){0x15, (u8)(NCALLS - i), 0, (u32)CALLS[i].nr};
  for (int j = 0; j < m; j++) {
    f[at[j]].jt = (u8)(n - at[j] - 1);
    f[at[j]].jf = (u8)(n - at[j]);
  }
  f[n++] = (struct insn){0x06, 0, 0, RET_ALLOW};
  f[n++] = (struct insn){0x06, 0, 0, RET_USER_NOTIF};
  return n;
}

/* ---- The command's side ----------------------------------------------- */

/*
 * The child shares this process's descriptor table (CLONE_FILES), so the
 * listener it makes is ours too, and its number comes back on a pipe. Its
 * exec gives it a table of its own, where the listener, the pipe and the
 * report's descriptor (all close-on-exec) are closed. No socket: a
 * sandboxed command may be refused one.
 */
static void command(int tell, char **argv, char **envp, u64 *mask) {
  struct insn f[39 + 4 * NCALLS];
  struct prog p = {(u16)filter(f), f};
  /* A kernel before 5.5 refuses CONTINUE without ending the notification,
   * and the call would wait for good. No probe for a reply's flag: a
   * filter flag of the same release, with no program, answers EFAULT. */
  if (S3(NR_seccomp, SECCOMP_SET_MODE_FILTER, FLAG_TSYNC_ESRCH, 0) != -EFAULT)
    fail("this kernel cannot let an observed call through (Linux 5.5)");
  if (S5(NR_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) fail("PR_SET_NO_NEW_PRIVS refused");
  /* WAIT_KILLABLE_RECV (5.19): a signal does not restart a call already
   * handed over, which a runtime that signals its own threads (Go) can
   * otherwise repeat without end. */
  long fd = S3(NR_seccomp, SECCOMP_SET_MODE_FILTER, FLAG_NEW_LISTENER | FLAG_WAIT_KILLABLE_RECV, &p);
  int n[2] = {0, 1};
  if (fd == -EINVAL) {
    n[1] = 0;
    fd = S3(NR_seccomp, SECCOMP_SET_MODE_FILTER, FLAG_NEW_LISTENER, &p);
  }
  if (fd < 0) fail("the seccomp listener was refused (another one is installed, or seccomp is off)");
  n[0] = (int)fd;
  if (S3(NR_write, tell, n, sizeof n) != sizeof n) S1(NR_exit_group, 125);
  S4(NR_rt_sigprocmask, 2, mask, 0, 8);
  S3(NR_execve, argv[0], argv, envp);
  static const char why[] = "vx-observe: cannot exec the command\n";
  S3(NR_write, 2, why, sizeof why - 1);
  S1(NR_exit_group, 127);
}

/* ---- The supervisor's side -------------------------------------------- */

struct notif {
  u64 id;
  u32 pid, flags;
  int nr;
  u32 arch;
  u64 ip, args[6];
};
struct reply {
  u64 id;
  i64 val;
  int error;
  u32 flags;
};
struct iovec {
  void *base;
  u64 len;
};
struct pollfd {
  int fd;
  short events, revents;
};

/* One call's lines at most: a `chdir` line and its call, each path 8 KB,
 * every byte of it an escape of four. */
#define CALL_CAP (1 << 18)
static char out[CALL_CAP + (1 << 16)];
static u64 used;
static int report;
/* The errno of a write the report refused (a full disk): its lines are
 * gone, so the reads it held are unknown and the run may not pass. */
static int lost;

static void flush(void) {
  u64 at = 0;
  while (report >= 0 && at < used) {
    long w = S3(NR_write, report, out + at, used - at);
    if (w == -EINTR) continue;
    if (w <= 0) {
      if (!lost) lost = w < 0 ? (int)-w : EIO;
      break;
    }
    at += (u64)w;
  }
  used = 0;
}

static void put(const char *s, u64 n) {
  if (used + n > sizeof out) flush();
  if (n > sizeof out) return;
  memcpy(out + used, s, n);
  used += n;
}
static void puts_(const char *s) { put(s, len(s)); }

static void putn(long v) {
  char b[24];
  int i = sizeof b;
  int neg = v < 0;
  u64 u = neg ? (u64)-v : (u64)v;
  do b[--i] = (char)('0' + u % 10);
  while (u /= 10);
  if (neg) b[--i] = '-';
  put(b + i, sizeof b - (u64)i);
}

/* A C string as strace writes one: octal for what is not printable ASCII.
 * `quoted`, between quotes; else as `-y` names a descriptor's path, where
 * a quote stands as it is and the `>` that would end the name does not. */
static void putc_(const char *s, u64 n, int quoted) {
  if (quoted) put("\"", 1);
  for (u64 i = 0; i < n; i++) {
    u8 c = (u8)s[i];
    if (quoted ? c == '"' || c == '\\' : c == '\\') {
      char e[2] = {'\\', (char)c};
      put(e, 2);
    } else if (c < 0x20 || c >= 0x7f || (!quoted && c == '>')) {
      char e[4] = {'\\', (char)('0' + (c >> 6)), (char)('0' + ((c >> 3) & 7)), (char)('0' + (c & 7))};
      put(e, 4);
    } else {
      put((const char *)&c, 1);
    }
  }
  if (quoted) put("\"", 1);
}
static void putq(const char *s, u64 n) { putc_(s, n, 1); }

/* The NUL-ended string at `addr` in `pid`, a page at a time: a read that
 * runs into an unmapped page fails whole. Its length, or -1. */
static long remote(int pid, u64 addr, char *dst) {
  u64 got = 0;
  if (addr == 0) return -1;
  while (got < PATH_CAP - 1) {
    u64 page = 4096 - ((addr + got) & 4095);
    if (page > PATH_CAP - 1 - got) page = PATH_CAP - 1 - got;
    struct iovec l = {dst + got, page}, r = {(void *)(addr + got), page};
    long n = S6(NR_process_vm_readv, pid, &l, 1, &r, 1, 0);
    if (n <= 0) return -1;
    for (long i = 0; i < n; i++)
      if (dst[got + (u64)i] == 0) return (long)got + i;
    got += (u64)n;
  }
  return -1;
}

/* /proc is an outer pid namespace's (the sandbox could not mount its own:
 * an unprivileged container): the kernel's pids for us are not its names. */
static int foreign;

static u64 digits(char *dst, u32 u) {
  char b[12];
  int i = sizeof b;
  do b[--i] = (char)('0' + u % 10);
  while (u /= 10);
  memcpy(dst, b + i, sizeof b - (u64)i);
  return sizeof b - (u64)i;
}

/* A descriptor of thread `pid`, or before Linux 6.9, which opens one of a
 * process only, of its process: the two share a cwd and descriptors unless
 * they asked not to. tgkill with no signal says whether a thread is in a
 * process; a thread's number is mostly just above its process's. */
static long threadfd(int pid) {
  static int old;
  if (!old) {
    long fd = S2(NR_pidfd_open, pid, PIDFD_THREAD);
    if (fd != -EINVAL) return fd;
    old = 1;
  }
  for (int t = pid; t > 0; t--) {
    if (S3(NR_tgkill, t, pid, 0) == 0) return S2(NR_pidfd_open, t, 0);
  }
  return -1;
}

/* `pid` as /proc names it, or -1. Where /proc is foreign, a descriptor of
 * the thread says so: its fdinfo holds the pid in /proc's own namespace. */
static long inproc(int pid) {
  if (!foreign) return pid;
  long fd = threadfd(pid);
  if (fd < 0) return -1;
  char name[40] = "/proc/self/fdinfo/";
  name[18 + digits(name + 18, (u32)fd)] = 0;
  long f = S4(NR_openat, AT_FDCWD, name, O_CLOEXEC, 0);
  char buf[256];
  /* Read while the descriptor is open: its fdinfo goes with it. */
  long n = f < 0 ? -1 : S3(NR_read, f, buf, sizeof buf - 1);
  S1(NR_close, fd);
  if (f >= 0) S1(NR_close, f);
  if (n <= 0) return -1;
  buf[n] = 0;
  for (long i = 0; i + 5 < n; i++) {
    if (buf[i] != '\n' || buf[i + 1] != 'P' || buf[i + 2] != 'i' || buf[i + 3] != 'd' || buf[i + 4] != ':') continue;
    long v = 0, k = i + 5;
    while (buf[k] == '\t' || buf[k] == ' ') k++;
    if (buf[k] < '0' || buf[k] > '9') return -1;
    for (; buf[k] >= '0' && buf[k] <= '9'; k++) v = v * 10 + (buf[k] - '0');
    return v > 0 ? v : -1;
  }
  return -1;
}

/* `rel` under the caller's cwd or directory descriptor, as /proc names
 * it. The caller is held in its call, so both are still. 0 when it cannot
 * be placed (the process is gone, the descriptor is a pipe). */
static u64 place(int pid, int dirfd, const char *rel, u64 rellen, char *dst) {
  char link[48];
  long named = inproc(pid);
  if (named < 0) return 0;
  memcpy(link, "/proc/", 6);
  u64 o = 6 + digits(link + 6, (u32)named);
  if (dirfd == AT_FDCWD) {
    memcpy(link + o, "/cwd", 5);
  } else {
    if (dirfd < 0) return 0;
    memcpy(link + o, "/fd/", 4);
    o += 4;
    o += digits(link + o, (u32)dirfd);
    link[o] = 0;
  }
  long n = S4(NR_readlinkat, AT_FDCWD, link, dst, PATH_CAP);
  if (n <= 0 || dst[0] != '/') return 0;
  if ((u64)n + 1 + rellen + 1 > 2 * PATH_CAP) return 0;
  o = (u64)n;
  if (o > 1) dst[o++] = '/';
  memcpy(dst + o, rel, rellen);
  o += rellen;
  dst[o] = 0;
  return o;
}

static int starts(const char *s, const char *with) {
  while (*with)
    if (*s++ != *with++) return 0;
  return 1;
}

/* `path` as this process must spell it to reach what `pid` means: the
 * caller's `/proc/self` is its own, and here it would be this one's. */
static const char *theirs(int pid, const char *path, u64 n) {
  static char own[2 * PATH_CAP + 32];
  u64 skip = starts(path, "/proc/self/") ? 10 : starts(path, "/proc/thread-self/") ? 17 : 0;
  if (skip == 0) return path;
  long named = inproc(pid);
  if (named < 0) return path;
  memcpy(own, "/proc/", 6);
  u64 o = 6 + digits(own + 6, (u32)named);
  memcpy(own + o, path + skip, n - skip + 1);
  return own;
}

static long probe(int pid, const char *path, u64 n, int mode, int flags) {
  path = theirs(pid, path, n);
  long r = S4(NR_faccessat2, AT_FDCWD, path, mode, flags);
  if (r != -ENOSYS) return r;
  /* Before 5.8 no faccessat2, and faccessat takes no flags: it would
   * follow the link an lstat asked about. A stat on the path says the
   * same for F_OK, the mode a stat's probe asks; an O_NOFOLLOW open asks
   * R_OK, which a stat cannot answer. */
  if (mode == F_OK && (flags & AT_SYMLINK_NOFOLLOW)) {
    u64 st[32];
    return S4(NR_newfstatat, AT_FDCWD, path, (long)st, AT_SYMLINK_NOFOLLOW);
  }
  return S3(NR_faccessat, AT_FDCWD, path, mode);
}

/* Whether an open of `path`, which access() allows, is refused all the
 * same: a device node on a mount that allows none. That is how the
 * sandbox hides a file, /dev/null bound over it (bwrap's binds are
 * nodev), and its open answers EACCES. */
static u32 opened_type;
static int masked(int pid, const char *path, u64 n, int nofollow) {
  static u8 st[256];
  u64 fs[16];
  path = theirs(pid, path, n);
  if (S5(NR_statx, AT_FDCWD, path, nofollow ? AT_SYMLINK_NOFOLLOW : 0, 1 /* STATX_TYPE */, st) != 0) return 0;
  u32 type = (u32)(st[28] | st[29] << 8) & 0170000;
  /* What the open will reach: a folder opened with no O_DIRECTORY (Go's
   * os.Open, so esbuild) is listed all the same. */
  opened_type = type;
  if (type != 0020000 && type != 0060000) return 0;
  return S2(NR_statfs, path, fs) == 0 && (fs[10] & 4 /* ST_NODEV */);
}

static const char *refusal(long r) {
  return r == -ENOENT ? "ENOENT" : r == -EACCES ? "EACCES" : r == -EPERM ? "EPERM" : 0;
}

/* `<pid> name(AT_FDCWD, "path"` or `<pid> name("path"`, the path as the
 * caller spelled it: the report shows that. A relative one's directory
 * (the first `dir` bytes of `abs`) is named as `strace -y` names it,
 * `name(7</its/dir>, "path"`, and for a call with no descriptor argument
 * by a `chdir` line of this pid before it, which the parser follows. */
static void head(const struct notif *q, const struct call *c, const char *abs, u64 n, u64 dir) {
  int pid = (int)q->pid;
  if (dir && c->dirfd < 0) {
    putn(pid);
    puts_(" chdir(");
    putq(abs, dir);
    puts_(") = 0\n");
  }
  putn(pid);
  puts_(" ");
  puts_(c->name);
  puts_("(");
  if (c->dirfd >= 0) {
    int fd = (int)(u32)q->args[c->dirfd];
    if (dir == 0 || fd == AT_FDCWD) puts_("AT_FDCWD");
    else putn(fd);
    if (dir) {
      puts_("<");
      putc_(abs, dir, 0);
      puts_(">");
    }
    puts_(", ");
  }
  u64 from = dir == 0 ? 0 : dir == 1 ? 1 : dir + 1;
  putq(abs + from, n - from);
}

static void failed(const char *errno_name) {
  puts_(" = -1 ");
  puts_(errno_name);
  puts_(" (x)\n");
}

static char raw[PATH_CAP], abs1[2 * PATH_CAP], abs2[2 * PATH_CAP];

/* The absolute path of argument `arg`, in `dst`; its length, 0 if unknown.
 * `dir`: how much of it is the directory a relative path was joined to. */
static u64 path_of(const struct notif *q, int arg, int dirarg, char *dst, u64 *dir) {
  *dir = 0;
  if (arg < 0) return 0;
  long n = remote((int)q->pid, q->args[arg], raw);
  if (n <= 0) return 0;
  if (raw[0] == '/') {
    memcpy(dst, raw, (u64)n + 1);
    return (u64)n;
  }
  /* A descriptor argument is an int in a 64-bit register. */
  int dirfd = dirarg >= 0 ? (int)(u32)q->args[dirarg] : AT_FDCWD;
  u64 all = place((int)q->pid, dirfd, raw, (u64)n, dst);
  if (all) *dir = all - (u64)n - (all - (u64)n > 1);
  return all;
}

/* The lines already written, by hash: a slot taken by another line forgets
 * the first, which is then written twice. */
static u64 lines[1 << 16];
/* The names removed or moved so far. A write after one is another file's. */
static u64 gone;

/* Drops the lines since `from` when an earlier call said the same. The pid
 * each starts with is not compared: every line stands alone (`head`). */
static void once(u64 from, int write) {
  u64 h = write ? gone * 0x9e3779b97f4a7c15ul + 1 : 0;
  int start = 1;
  for (u64 i = from; i < used; i++) {
    u8 c = (u8)out[i];
    if (start && c >= '0' && c <= '9') continue;
    start = c == '\n';
    h = (h ^ c) * 0x100000001b3ul;
    h ^= h >> 29;
  }
  if (used == from) return;
  h ^= h >> 32;
  if (h == 0) h = 1;
  u64 *slot = &lines[h & (sizeof lines / sizeof *lines - 1)];
  if (*slot == h) used = from;
  *slot = h;
}

/* `path` without its `.`, `..` and doubled slashes, read as text. */
static u64 plain(const char *path, u64 n, char *dst) {
  u64 o = 0;
  for (u64 i = 0; i < n;) {
    while (i < n && path[i] == '/') i++;
    u64 from = i;
    while (i < n && path[i] != '/') i++;
    u64 k = i - from;
    if (k == 0 || (k == 1 && path[from] == '.')) continue;
    if (k == 2 && path[from] == '.' && path[from + 1] == '.') {
      while (o > 0 && dst[--o] != '/') {}
      continue;
    }
    dst[o++] = '/';
    memcpy(dst + o, path + from, k);
    o += k;
  }
  if (o == 0) dst[o++] = '/';
  return o;
}

/* Where `path` leads, said when a link takes it elsewhere: a link the task
 * made in its temp folder is gone by the time vx looks. What is missing of
 * the path is named under the folder that is there. `follow`: 1 the call
 * follows a last link, 0 it met none it could, -1 it acts on the link itself. */
static void leads(int pid, const char *path, u64 n, int follow) {
  static char at[2 * PATH_CAP + 32], real[PATH_CAP], as[2 * PATH_CAP + 32];
  if (theirs(pid, path, n) != path) return;
  memcpy(at, path, n + 1);
  u64 d = n;
  long fd = -1;
  if (follow > 0) fd = S4(NR_openat, AT_FDCWD, at, O_PATH | O_CLOEXEC, 0);
  for (int up = 0; fd < 0 && up < 64; up++) {
    while (d > 0 && at[d - 1] != '/') d--;
    while (d > 1 && at[d - 1] == '/') d--;
    if (d <= 1) return;
    at[d] = 0;
    fd = S4(NR_openat, AT_FDCWD, at, O_PATH | O_CLOEXEC, 0);
  }
  if (fd < 0) return;
  char name[40] = "/proc/self/fd/";
  name[14 + digits(name + 14, (u32)fd)] = 0;
  long m = S4(NR_readlinkat, AT_FDCWD, name, real, sizeof real);
  S1(NR_close, fd);
  if (m <= 0 || (u64)m >= sizeof real || real[0] != '/') return;
  u64 o = (u64)m, a = plain(at, d, as);
  int same = o == a;
  for (u64 i = 0; same && i < a; i++) same = real[i] == as[i];
  /* What is missing first may be a link to what the sandbox hides. */
  u64 e = d;
  while (e < n && path[e] == '/') e++;
  while (e < n && path[e] != '/') e++;
  if (e > d && (follow >= 0 || e < n)) {
    memcpy(at, path, e);
    at[e] = 0;
    long t = S4(NR_readlinkat, AT_FDCWD, at, as, sizeof as);
    if (t > 0 && (u64)t < sizeof as) {
      if (as[0] == '/') o = 0;
      else if (o < sizeof real) real[o++] = '/';
      if (o + (u64)t >= sizeof real) return;
      memcpy(real + o, as, (u64)t);
      o += (u64)t;
      d = e;
      same = 0;
    }
  }
  if (same || o + n - d >= sizeof real) return;
  memcpy(real + o, path + d, n - d);
  puts_("R ");
  putq(path, n);
  puts_(" ");
  putq(real, o + n - d);
  puts_("\n");
}

/* ---- Signals ----------------------------------------------------------- */

/*
 * A call waiting for us ends with EINTR when a signal lands before we pick
 * it up and its handler was set without SA_RESTART. No call that names a
 * file on a local disk does that by itself: dash, whose SIGCHLD handler is
 * one, was told `[ -f x ]` is false for a file that is there whenever a
 * background job ended, and the green task's output was saved.
 *
 * The kernel has no flag for that wait, and the handler's own flag may not
 * be changed: Python counts on EINTR to run its handlers. So a process that
 * sets such a handler is seized, and with it what it forks, until it execs.
 * A signal that broke off a call of ours is held back, the kernel then
 * makes the call again by itself, and the signal is sent once we have the
 * call. A signal that broke off anything else goes through untouched, one
 * that lands on the call itself (an open of a FIFO that waits) included.
 */
static struct held {
  int pid, sig, sent;
  u8 info[128];
} helds[64];
#define NHELD ((int)(sizeof helds / sizeof helds[0]))

static struct held *held(int pid, int sig) {
  for (int i = 0; i < NHELD; i++)
    if (helds[i].pid == pid && (sig == 0 || helds[i].sig == sig)) return &helds[i];
  return 0;
}

static void forget(int pid) {
  for (struct held *h; (h = held(pid, 0)) != 0;) h->pid = 0;
}

/* Sends what was held of `pid`, whose call we now have. */
static void send(int pid) {
  for (int i = 0; i < NHELD; i++)
    if (helds[i].pid == pid && !helds[i].sent) {
      helds[i].sent = 1;
      S2(NR_tkill, pid, helds[i].sig);
    }
}

/* The processes a tracer of the task's own asked for last: none we seize, between the answer and its call. */
static int theirs_now[64];
#define NTHEIRS ((int)(sizeof theirs_now / sizeof theirs_now[0]))

static void handler(const struct notif *q) {
  for (int i = 0; i < NTHEIRS; i++)
    if (theirs_now[i] == (int)q->pid) return;
  u64 act[2];
  struct iovec l = {act, sizeof act}, r = {(void *)q->args[1], sizeof act};
  if (S6(NR_process_vm_readv, (int)q->pid, &l, 1, &r, 1, 0) != (long)sizeof act) return;
  if (act[0] <= 1 /* SIG_DFL, SIG_IGN */ || (act[1] & SA_RESTART)) return;
  /* Refused (a debugger has it, or this kernel allows none): as before. */
  S4(NR_ptrace, PTRACE_SEIZE, q->pid, 0, PTRACE_O_FORKS | PTRACE_O_EXEC);
}

/* Whether stopped `pid` was in a call of ours no one had picked up. */
static int broken_off(int pid) {
  u64 regs[34];
  struct iovec v = {regs, sizeof regs};
  if (S4(NR_ptrace, PTRACE_GETREGSET, pid, 1 /* NT_PRSTATUS */, &v) != 0) return 0;
#if defined(__x86_64__)
  if (v.len != 27 * 8 || regs[10] != (u64)-ERESTARTSYS) return 0;
  int nr = (int)regs[15];
  u64 args[4] = {regs[14], regs[13], regs[12], regs[7]};
#else
  /* The kernel has already put the call back: the thread stands at its
   * `svc`. One that had not yet made it stands there too, and holding the
   * signal until it has is no harm. */
  u32 op = 0;
  struct iovec l = {&op, sizeof op}, r = {(void *)regs[32], sizeof op};
  if (v.len != 34 * 8 || S6(NR_process_vm_readv, pid, &l, 1, &r, 1, 0) != (long)sizeof op) return 0;
  if (op != 0xd4000001u) return 0;
  int nr = (int)regs[8];
  u64 args[4] = {regs[0], regs[1], regs[2], regs[3]};
#endif
  /* Only a call that comes to us again may keep the signal. */
  if (nr == NR_rt_sigaction) return caught((int)args[0]) && (u32)args[1] != 0;
  const struct call *c = find(nr);
  if (c == 0) return 0;
  return !(c->kind == STAT && c->flags >= 0 && (args[c->flags] & AT_EMPTY_PATH));
}

/*
 * A process has one tracer. A debugger, or the leak checker of a C test
 * (`-fsanitize=address`), was refused one we had seized for its handler, so
 * whoever asks for a process of ours gets it: it is stopped and let go, and
 * the call goes on then. A process that offers itself is told to make its
 * call again, which it does once it has stopped for us.
 */
static struct {
  int pid;
  u64 id;
} asked[16];
#define NASKED ((int)(sizeof asked / sizeof asked[0]))

static int listener = -1;

static void answer(u64 id, int error) {
  static u8 rbuf[64];
  struct reply *r = (struct reply *)rbuf;
  memset(rbuf, 0, sizeof rbuf);
  r->id = id;
  if (error) r->error = -error;
  else r->flags = 1;
  S3(NR_ioctl, listener, NOTIF_SEND, r);
}

/* Lets `pid` go to who asked for it, with the signal it stopped for, or (gone) tells them to go on. */
static int release(int pid, int gone, int sig) {
  int was = 0;
  for (int i = 0; i < NASKED; i++)
    if (asked[i].pid == pid) {
      if (!was && !gone) {
        S4(NR_ptrace, PTRACE_DETACH, pid, 0, sig);
        for (int k = 0; k < NHELD; k++)
          if (helds[k].pid == pid && !helds[k].sent) S2(NR_tkill, pid, helds[k].sig);
        forget(pid);
      }
      was = 1;
      asked[i].pid = 0;
      if (asked[i].id) answer(asked[i].id, 0);
    }
  return was;
}

static int wanted(int pid) {
  for (int i = 0; i < NASKED; i++)
    if (asked[i].pid == pid) return 1;
  return 0;
}

/* Whether the ptrace call `q` is answered later or already. */
static int tracer(const struct notif *q) {
  int me = q->args[0] == PTRACE_TRACEME, pid = me ? (int)q->pid : (int)q->args[1];
  static u32 last;
  theirs_now[last++ % NTHEIRS] = pid;
  int i = 0;
  while (i < NASKED && asked[i].pid != 0) i++;
  if (i == NASKED || S4(NR_ptrace, PTRACE_INTERRUPT, pid, 0, 0) != 0) return 0;
  asked[i].pid = pid;
  asked[i].id = me ? 0 : q->id;
  if (me) answer(q->id, ERESTARTNOINTR);
  return 1;
}

static void stopped(int pid, int status) {
  int sig = (status >> 8) & 0xff, event = status >> 16;
  /* An exec sets every handler back. */
  if (event == PTRACE_EVENT_EXEC) forget(pid);
  /* At any stop: another one takes the place of the stop we asked for. */
  if (event != 0 && release(pid, 0, 0)) return;
  if (event == PTRACE_EVENT_EXEC) {
    S4(NR_ptrace, PTRACE_DETACH, pid, 0, 0);
    return;
  }
  if (event == PTRACE_EVENT_STOP && sig > SIGCONT && sig <= SIGTTOU) {
    S4(NR_ptrace, PTRACE_LISTEN, pid, 0, 0);
    return;
  }
  if (event != 0) {
    S4(NR_ptrace, PTRACE_CONT, pid, 0, 0);
    return;
  }
  struct held *h = held(pid, sig);
  if (wanted(pid)) {
    if (h != 0 && h->sent) S4(NR_ptrace, PTRACE_SETSIGINFO, pid, 0, h->info);
    if (h != 0) h->pid = 0;
    release(pid, 0, sig);
    return;
  }
  if (h != 0 && h->sent) {
    S4(NR_ptrace, PTRACE_SETSIGINFO, pid, 0, h->info);
    h->pid = 0;
  } else if (h != 0) {
    /* Pending twice is pending once, for all but real-time signals. */
    sig = 0;
  } else if (sig < 32 && !(sig > SIGCONT && sig <= SIGTTOU) && broken_off(pid) && (h = held(0, 0)) != 0 &&
             S4(NR_ptrace, PTRACE_GETSIGINFO, pid, 0, h->info) == 0) {
    h->pid = pid;
    h->sig = sig;
    h->sent = 0;
    sig = 0;
  }
  S4(NR_ptrace, PTRACE_CONT, pid, 0, sig);
}

/*
 * The machine's own settings: the kernel guards them by the file's owner,
 * and the sandbox's root is the machine's, so `echo x
 * >/proc/sys/kernel/hostname` renamed it. The one call this refuses: the
 * runtime mounts the /proc the command sees after every mount of ours.
 */
static int boxed;
static int machines(int pid, const char *path, u64 n) {
  static char as[2 * PATH_CAP + 32];
  /* By where it leads, a link the task made included; as text where it leads nowhere. */
  long m = 0, fd = S4(NR_openat, AT_FDCWD, theirs(pid, path, n), O_PATH | O_CLOEXEC, 0);
  if (fd >= 0) {
    char name[40] = "/proc/self/fd/";
    name[14 + digits(name + 14, (u32)fd)] = 0;
    m = S4(NR_readlinkat, AT_FDCWD, name, as, sizeof as - 1);
    S1(NR_close, fd);
  }
  as[m > 0 ? (u64)m : plain(path, n, as)] = 0;
  return starts(as, "/proc/sys/") || starts(as, "/proc/sysrq-trigger") || starts(as, "/proc/irq/") ||
         starts(as, "/proc/bus/");
}

/* The errno `q` is answered with, 0 to let it through. */
static int observe(int listener_, const struct notif *q, int reads) {
  if (q->nr == NR_rt_sigaction) {
    if (S3(NR_ioctl, listener_, NOTIF_ID_VALID, &q->id) == 0) handler(q);
    return 0;
  }
  const struct call *c = find(q->nr);
  if (c == 0) return 0;
  u64 dir1, dir2;
  u64 n1 = path_of(q, c->path, c->dirfd, abs1, &dir1);
  u64 n2 = path_of(q, c->path2, c->dirfd2, abs2, &dir2);
  int flags = c->flags >= 0 ? (int)(u32)q->args[c->flags] : 0;
  /* A truncating open is a write a touch never makes (`T`): tsc 7 opens
   * an out-of-date dependency's buildinfo O_TRUNC, is refused, and sets
   * its time, which alone reads as a touch. */
  int trunc = c->kind == OPEN && (flags & O_TRUNC);
  /* An openat2's flags lie in its struct open_how, first, where the
   * filter cannot look and we can. With them read it is an openat (same
   * arguments): a read is judged a read, a write a write. Unreadable, it
   * stays an openat2, which may be either. */
  if (c->kind == OPEN2 && q->args[2] != 0) {
    u64 how = 0;
    struct iovec l = {&how, sizeof how}, r = {(void *)q->args[2], sizeof how};
    if (S6(NR_process_vm_readv, (int)q->pid, &l, 1, &r, 1, 0) == (long)sizeof how) {
      trunc = (how & O_TRUNC) != 0;
      c = find(NR_openat);
      flags = (int)how;
    }
  }
  /* The caller may be gone and its pid another's: what was read is its only if it still waits. */
  if (S3(NR_ioctl, listener, NOTIF_ID_VALID, &q->id) != 0) return 0;
  if (c->kind == WRITE || c->kind == OPEN2 || (c->kind == OPEN && (flags & WRITE_MASK))) {
    for (int k = 0; k < 2; k++) {
      u64 n = k == 0 ? n1 : n2;
      if (n == 0) continue;
      char *a = k == 0 ? abs1 : abs2;
      puts_("W ");
      puts_(c->name);
      puts_(" ");
      putq(a, n);
      puts_("\n");
      if (trunc) {
        puts_("T ");
        putq(a, n);
        puts_("\n");
      }
      /* Its folder missing where the task looks: the call meets ENOENT,
       * as it would with no sandbox if the folder is missing there too
       * (zap's test opens `./non-existent-dir/file` to see it fail). The
       * runtime asks the host at the end; asked then alone, a folder
       * removed meanwhile would pass for one never there. */
      u64 d = n;
      while (d > 0 && a[d - 1] != '/') d--;
      if (d > 1) {
        a[d - 1] = 0;
        long r = probe((int)q->pid, a, d - 1, F_OK, 0);
        a[d - 1] = '/';
        if (r == -ENOENT) {
          puts_("N ");
          putq(a, n);
          puts_("\n");
        }
      }
      leads((int)q->pid, a, n, c->kind != WRITE && !(flags & O_NOFOLLOW) ? 1 : -1);
    }
    if (boxed && c->kind == OPEN && n1 && S0(NR_geteuid) == 0 && machines((int)q->pid, abs1, n1)) return EROFS;
    if (starts(c->name, "unlink") || starts(c->name, "rename") || starts(c->name, "rmdir")) gone++;
    return 0;
  }
  if (n1 == 0) return 0;
  if (c->kind == READLINK) {
    char one;
    long r = S4(NR_readlinkat, AT_FDCWD, theirs((int)q->pid, abs1, n1), &one, 1);
    const char *e = refusal(r);
    if (e == 0 && !(reads && r >= 0)) return 0;
    head(q, c, abs1, n1, dir1);
    puts_(", \"\", 0)");
    if (e != 0) {
      failed(e);
      leads((int)q->pid, abs1, n1, 0);
    } else {
      puts_(" = 1\n");
    }
    return 0;
  }
  long r;
  int pid = (int)q->pid;
  /* AT_EACCESS: an open is judged by the effective ids and capabilities,
   * where access() asks for the real ones. uid 0 in a user namespace
   * holds a permitted CAP_DAC_OVERRIDE it has not raised, so a masked
   * credential store read as readable and its EACCES went unreported. */
  opened_type = 0;
  if (c->kind == OPEN) {
    r = probe(pid, abs1, n1, flags & O_PATH ? F_OK : R_OK,
              AT_EACCESS | (flags & O_NOFOLLOW ? AT_SYMLINK_NOFOLLOW : 0));
    if (r == 0 && !(flags & O_PATH) && masked(pid, abs1, n1, flags & O_NOFOLLOW)) r = -EACCES;
  }
  else if (c->kind == EXEC || c->kind == CHDIR) r = probe(pid, abs1, n1, X_OK, AT_EACCESS);
  /* An lstat asks for the link, not what it points at. */
  else if (c->kind == STAT)
    r = probe(pid, abs1, n1, F_OK, c->flags >= 0 ? flags & AT_SYMLINK_NOFOLLOW : LSTAT(c->nr));
  else
    r = probe(pid, abs1, n1, flags & 7,
              c->nr == NR_faccessat2 ? (int)(u32)q->args[3] & (AT_EACCESS | AT_SYMLINK_NOFOLLOW) : 0);
  const char *e = refusal(r);
  /* A folder opened to list it (not O_PATH, which reads no entry), named
   * whole: the mounts show only what is granted there, and a tool that
   * finds nothing says so in its own words (go's `replace ../`). The
   * runtime compares it on a failure. Go asks no O_DIRECTORY: esbuild's
   * resolver listed `fonts`, saw only the granted `k.js` beside a hidden
   * `k.ts`, and bundled the wrong one with no line from vx. */
  if (r == 0 && c->kind == OPEN && !(flags & O_PATH) &&
      ((flags & O_DIRECTORY) || opened_type == 0040000)) {
    puts_("L ");
    putq(abs1, n1);
    puts_("\n");
  }
  /* A compiled program the task ran was read unseen: rebuilt, the next run
   * replayed the old one's output. A folder passes X_OK and runs nothing. */
  if (reads && r == 0 && c->kind == EXEC) {
    masked(pid, abs1, n1, 0);
    if (opened_type != 0040000) c = find(NR_openat);
  }
  if (e == 0 && !(reads && c->kind == OPEN && r == 0)) return 0;
  /* A read that worked is named whole: there is no spelling to show. */
  head(q, c, abs1, n1, e != 0 ? dir1 : 0);
  puts_(c->kind == OPEN ? ", O_RDONLY)" : c->kind == EXEC ? ", [], 0)" : c->kind == CHDIR ? ")" : ", F_OK)");
  if (e != 0) {
    failed(e);
    leads(pid, abs1, n1, 0);
  } else {
    puts_(" = 3\n");
  }
  return 0;
}

/* A thread that ends at once. It has no stack of its own and touches none. */
static void skip_pid(void) {
  long flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD;
#if defined(__x86_64__)
  register long r10 __asm__("r10") = 0;
  register long r8 __asm__("r8") = 0;
  long ret = NR_clone;
  __asm__ volatile("syscall\n  test %%eax, %%eax\n  jnz 1f\n  mov %[exit], %%eax\n  xor %%edi, %%edi\n  syscall\n1:"
                   : "+a"(ret)
                   : "D"(flags), "S"(0L), "d"(0L), "r"(r10), "r"(r8), [exit] "i"(NR_exit)
                   : "rcx", "r11", "memory", "cc");
#else
  register long x8 __asm__("x8") = NR_clone;
  register long x0 __asm__("x0") = flags;
  register long x1 __asm__("x1") = 0;
  register long x2 __asm__("x2") = 0;
  register long x3 __asm__("x3") = 0;
  register long x4 __asm__("x4") = 0;
  __asm__ volatile("svc 0\n  cbnz x0, 1f\n  mov x8, %[exit]\n  svc 0\n1:"
                   : "+r"(x0), "+r"(x8)
                   : "r"(x1), "r"(x2), "r"(x3), "r"(x4), [exit] "i"(NR_exit)
                   : "memory", "cc");
#endif
}

/*
 * The sandbox counts its processes from 1, so each task's tool had the same
 * id: `write-file-atomic` names its temporary file by it, and two tasks
 * sharing a cache folder broke each other's files; a lock left by a killed
 * task read as the next one's own. Root sets where the count goes on; an
 * ordinary user's sandbox has no right to, so there a few ids are used up,
 * some 40 us each.
 */
static void shift_pids(void) {
  u32 n = 0;
  if (S3(NR_getrandom, &n, sizeof n, 1 /* GRND_NONBLOCK */) != sizeof n) return;
  long fd = S4(NR_openat, AT_FDCWD, "/proc/sys/kernel/ns_last_pid", O_WRONLY | O_CLOEXEC, 0);
  char at[12];
  u64 k = digits(at, 300 + n % 30000);
  long set = fd < 0 ? -1 : S3(NR_write, fd, at, k);
  if (fd >= 0) S1(NR_close, fd);
  if (set == (long)k) return;
  for (n %= 64; n > 0; n--) skip_pid();
}

/* The CPU of the command and all it waited for: no wait outside the
 * sandbox's pid namespace has it, and a look at the tree misses its end. */
static void used_cpu(void) {
  long u[18] = {0}; /* struct rusage: user and system time, seconds and microseconds */
  if (S2(NR_getrusage, -1 /* RUSAGE_CHILDREN */, u) < 0) return;
  puts_("cpu used ");
  putn((u[0] + u[2]) * 1000 + (u[1] + u[3]) / 1000);
  puts_("\n");
}

/* Exit as the command did: of its signal, so the shell reads the same status. */
static void leave(int status) {
  if ((status & 0x7f) != 0) {
    /* That one alone: another pending here would end us in its place. */
    u64 others = ~(1ul << ((status & 0x7f) - 1));
    S4(NR_rt_sigprocmask, 2, &others, 0, 8);
    S2(NR_kill, S0(NR_getpid), status & 0x7f);
    S1(NR_exit_group, 128 + (status & 0x7f));
  }
  S1(NR_exit_group, (status >> 8) & 0xff);
}

/*
 * Three processes. This one keeps the pid the shell waits on and ends
 * with the command's status. The supervisor, its child, answers the
 * listener for as long as any process under the filter lives: a `server &`
 * the command leaves behind still opens files after the command is gone,
 * and with no one answering each such call fails ENOSYS. The command is
 * the supervisor's child, since a process may read another's memory only
 * as its ancestor (Yama).
 *
 * Every signal is blocked in the first two: vx signals the command's
 * process group, which holds all three, and the status reported must be
 * the command's own. The command gets its mask back before its exec.
 * One that lands before the command is forked is pending here alone, and
 * was lost: this process sends it on before the command's exec is let
 * through.
 */
static void main_(int argc, char **argv, char **envp) {
  if (argc < 4) fail("usage: vx-observe <fd> <reads: 0|1> <program> [args...]");
  report = (int)number(argv[1]);
  int reads = argv[2][0] == '1';
  /* /proc must name this process tree by the pids the kernel reports. */
  char self[24];
  long sn = S4(NR_readlinkat, AT_FDCWD, "/proc/self", self, sizeof self - 1);
  if (sn <= 0) fail("/proc is not readable");
  self[sn] = 0;
  if (number(self) != S0(NR_getpid)) {
    foreign = 1;
    if (inproc((int)S0(NR_getpid)) != number(self))
      fail("/proc is another pid namespace's, and this kernel cannot name a thread there");
  }

  u64 all = ~0ul, old = 0;
  S4(NR_rt_sigprocmask, 2, &all, &old, 8);
  /* Blocked first: one of its threads that has yet to end would take the
   * command's `kill 0`, and end us with it. */
  if (argv[2][0] && argv[2][1] == 's') {
    boxed = 1;
    shift_pids();
  }
  int up[2], go[2];
  if (S2(NR_pipe2, up, O_CLOEXEC) < 0 || S2(NR_pipe2, go, O_CLOEXEC) < 0) fail("cannot make a pipe");
  long supervisor = S5(NR_clone, SIGCHLD, 0, 0, 0, 0);
  if (supervisor < 0) fail("cannot fork");
  if (supervisor != 0) {
    int said[2] = {0, 0}, command = 0;
    S1(NR_close, up[1]);
    if (S3(NR_read, up[0], &command, sizeof command) == (long)sizeof command) {
      u64 early = 0;
      S2(NR_rt_sigpending, &early, 8);
      for (int sig = 1; sig < 32; sig++)
        if (early & (1ul << (sig - 1))) S2(NR_kill, command, sig);
      S3(NR_write, go[1], &command, 1);
    }
    /* No status: the supervisor died, and the command went unobserved. */
    if (S3(NR_read, up[0], said, sizeof said) < (long)sizeof said[0]) fail("the supervisor ended before the command");
    if (said[1] == ENOSPC) fail("the report could not be written: no space left on device");
    if (said[1] != 0) fail("the report could not be written");
    leave(said[0]);
  }
  S1(NR_close, up[0]);
  S1(NR_close, go[1]);

  /* Orphans come to the supervisor, not to the namespace's init, so it stays their ancestor. */
  S5(NR_prctl, PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
  u64 chld = 1ul << (SIGCHLD - 1);
  int signals = (int)S4(NR_signalfd4, -1, &chld, 8, O_CLOEXEC);
  int tell[2];
  if (signals < 0 || S2(NR_pipe2, tell, O_CLOEXEC) < 0) fail("cannot make a descriptor");
  if (report >= 0) S3(NR_fcntl, report, 2, 1);

  long child = S5(NR_clone, CLONE_FILES | SIGCHLD, 0, 0, 0, 0);
  if (child < 0) fail("cannot fork");
  if (child == 0) command(tell[1], argv + 3, envp, &old);
  int forked = (int)child;
  S3(NR_write, up[1], &forked, sizeof forked);
  /* The write end is the child's too until its exec: both ends close after the answer. */
  int sent[2] = {-1, 0};
  struct pollfd first[2] = {{tell[0], POLLIN, 0}, {signals, POLLIN, 0}};
  int status = 0;
  for (;;) {
    if (S5(NR_ppoll, first, 2, 0, 0, 8) < 0) continue;
    if (first[0].revents & POLLIN) {
      if (S3(NR_read, tell[0], sent, sizeof sent) == sizeof sent) listener = sent[0];
      break;
    }
    /* The child ended before it had a listener: its own message said why. */
    if (first[1].revents & POLLIN) {
      S4(NR_wait4, child, &status, 0, 0);
      S3(NR_write, up[1], &status, sizeof status);
      S1(NR_exit_group, 0);
    }
  }
  if (listener < 0) fail("the command sent no listener");
  S3(NR_read, go[0], &forked, 1);
  S1(NR_close, go[0]);
  S1(NR_close, tell[0]);
  S1(NR_close, tell[1]);
  /* Hand over on the caller's CPU (6.6): a call costs a fifth of a wake-up
   * elsewhere. The flags are the argument itself, not a pointer to them. */
  S3(NR_ioctl, listener, NOTIF_SET_FLAGS, 1 /* SYNC_WAKE_UP */);

  static u8 qbuf[256], rbuf[64];
  struct notif *q = (struct notif *)qbuf;
  struct reply *r = (struct reply *)rbuf;
  struct pollfd fds[2] = {{listener, POLLIN, 0}, {signals, POLLIN, 0}};
  static const struct {
    long s, ns;
  } now = {0, 0};
  int told = 0;
  for (;;) {
    long pr = S5(NR_ppoll, fds, 2, used ? &now : 0, 0, 8);
    if (pr == 0) {
      flush();
      continue;
    }
    if (pr < 0) continue;
    if (fds[0].revents & POLLIN) {
      memset(qbuf, 0, sizeof qbuf);
      if (S3(NR_ioctl, listener, NOTIF_RECV, q) == 0) {
        if (q->nr == NR_ptrace) {
          if (!tracer(q)) answer(q->id, 0);
          continue;
        }
        if (sizeof out - used < CALL_CAP) flush();
        u64 from = used;
        int refused = observe(listener, q, reads);
        once(from, used > from && out[from] == 'W');
        /* Pending before the reply, a held signal finds the call made
         * whole; where the wait can still be broken off, after it. */
        if (sent[1]) send((int)q->pid);
        memset(rbuf, 0, sizeof rbuf);
        r->id = q->id;
        if (refused) r->error = -refused;
        else r->flags = 1;
        S3(NR_ioctl, listener, NOTIF_SEND, r);
        if (!sent[1]) send((int)q->pid);
      }
    } else if (fds[0].revents & (POLLHUP | POLLERR)) {
      /* Every process under the filter is gone. */
      if (told) break;
      fds[0].fd = -1;
    }
    if (fds[1].revents & POLLIN) {
      u32 info[32];
      if (S3(NR_read, signals, info, sizeof info) != sizeof info) continue;
      for (;;) {
        int st = 0;
        long pid = S4(NR_wait4, -1, &st, WNOHANG | WALL, 0);
        if (pid <= 0) break;
        if ((st & 0xff) == 0x7f) {
          stopped((int)pid, st);
          continue;
        }
        forget((int)pid);
        release((int)pid, 1, 0);
        if (pid != child || told) continue;
        /* The command's lines are whole before its status is: vx reads
         * the report once the shell has the status. What it left running
         * keeps no terminal or pipe of the task's open through us. */
        used_cpu();
        flush();
        told = 1;
        /* Out of the command's group: the shell asks it for what the command left. */
        S2(NR_setpgid, 0, 0);
        int said[2] = {st, lost};
        S3(NR_write, up[1], said, sizeof said);
        S1(NR_close, up[1]);
        for (int fd = 0; fd < 3; fd++) S1(NR_close, fd);
        if (fds[0].fd < 0) S1(NR_exit_group, 0);
      }
    }
  }
  flush();
  S1(NR_exit_group, 0);
}

void start_c(long *sp) {
  int argc = (int)sp[0];
  char **argv = (char **)(sp + 1);
  main_(argc, argv, argv + argc + 1);
  S1(NR_exit_group, 0);
}

#if defined(__x86_64__)
__asm__(".globl _start\n_start:\n  xor %rbp, %rbp\n  mov %rsp, %rdi\n  and $-16, %rsp\n  call start_c\n");
#else
__asm__(".globl _start\n_start:\n  mov x29, #0\n  mov x0, sp\n  bl start_c\n");
#endif
