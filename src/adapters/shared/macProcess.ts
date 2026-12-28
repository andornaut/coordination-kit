// The process table of macOS, which has no `/proc`. ps gives a process and lsof its working
// directory; both come with the system.
import { spawnSync } from "node:child_process";

export interface MacProcess {
  readonly pid: number;
  readonly parent: number;
  /** The seconds since 1970 at which it started. */
  readonly startTime: string;
  readonly exited: boolean;
  /** The name of the executable file, at most 16 characters. */
  readonly executable: string;
  /** The command line split at spaces, because ps does not mark where an argument ends. */
  readonly argv: string[];
}

const ROW = /^ *(\d+) +(\d+) +(\S+) +\w{3} (\w{3}) +(\d+) (\d\d:\d\d:\d\d) (\d{4}) +(\S+) *(.*)$/u;

/** The processes in TEXT, which ps printed for COLUMNS. */
export function parsePs(text: string): MacProcess[] {
  return text.split("\n").flatMap((line) => {
    const [, pid, parent, state, month, day, time, year, executable, args] = ROW.exec(line) ?? [];
    const started = Date.parse(`${day} ${month} ${year} ${time} UTC`);
    return pid === undefined || Number.isNaN(started)
      ? []
      : [
          {
            argv: args!.split(/\s+/u).filter(Boolean),
            executable: executable!,
            exited: state!.startsWith("Z"),
            parent: Number(parent),
            pid: Number(pid),
            startTime: String(started / 1000),
          },
        ];
  });
}

/** The working directory of each process in TEXT, which `lsof -Fn` printed. */
export function parseLsof(text: string): Map<number, string> {
  const found = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n/")) {
      found.set(pid, line.slice(1));
    }
  }
  return found;
}

/** What FILE prints. Both tools exit 1 when a process has ended, so only a failed run throws. */
function output(file: string, args: string[], env: NodeJS.ProcessEnv): string {
  const { error, stdout } = spawnSync(file, args, {
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (error) {
    throw error;
  }
  return stdout;
}

const COLUMNS = "pid=,ppid=,stat=,lstart=,ucomm=,args=";

/** Every process, or the one with the ID `pid`. */
export const macProcesses = (pid?: number): MacProcess[] =>
  parsePs(
    output("/bin/ps", [...(pid === undefined ? ["-ax"] : ["-p", `${pid}`]), "-ww", "-o", COLUMNS], {
      LC_ALL: "C",
      TZ: "UTC",
    }),
  );

/** The working directories of the processes `pids`, without those that cannot be read. */
export const macDirectories = (pids: number[]): Map<number, string> =>
  pids.length === 0
    ? new Map()
    : parseLsof(
        // In the C locale lsof escapes every character outside ASCII.
        output("/usr/sbin/lsof", ["-a", "-w", "-d", "cwd", "-p", pids.join(","), "-Fn"], {
          LC_ALL: "en_US.UTF-8",
        }),
      );
