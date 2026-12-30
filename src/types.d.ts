/** Shared static contracts for the ESM implementation. These declarations have no runtime output. */

export type Permission = string;
export type PhaseKind = 'agent' | 'gate' | 'evidence' | 'publish';
export type PhaseRole = 'verdict' | 'repair' | 'evidence';

export interface RetryPolicy {
  maxAttempts: number;
  maxRounds?: number;
}

/**
 * `argv` runs directly with no shell (portable by construction). A
 * per-platform object picks the variant matching the host at config-load
 * time; a bare string is the legacy shell-string form.
 */
export type CommandEntry =
  string | { argv: string[] } | { posix?: string; windows?: string; pwsh?: string; cmd?: string };

export interface NormalizedCommand {
  kind: 'shell' | 'argv';
  argv?: string[];
  shellString?: string;
  display: string;
  shellHint?: 'pwsh' | 'cmd';
}

export interface HermeticConfig {
  runtime?: string;
  image?: string | null;
  network?: string[];
  env?: string[];
  secrets?: string[];
}

export interface PhaseBase {
  name: string;
  kind: PhaseKind;
  inputs: string[];
  outputs: string[];
  postconditions: string[];
  permissions: Permission[];
  optional: boolean;
  requiresCleanTree?: boolean;
  retry: RetryPolicy;
  maxRounds?: number;
  repair?: PhaseDescriptor[];
  recheck?: boolean;
  verdict?: boolean;
  reviewers?: AgentPhase[];
  riskReviewer?: boolean;
  reviewGroup?: string;
  role?: PhaseRole;
  hermetic?: HermeticConfig | null;
}

export interface AgentPhase extends PhaseBase {
  kind: 'agent';
  prompt: string;
}

export interface GatePhase extends PhaseBase {
  kind: 'gate';
  commands?: CommandEntry[];
}

export interface PublishPhase extends PhaseBase {
  kind: 'publish';
}

export interface EvidencePhase extends PhaseBase {
  kind: 'evidence';
  prompt: string;
}

export type PhaseDescriptor = AgentPhase | GatePhase | EvidencePhase | PublishPhase;

export interface Agent {
  /** Named persona; distinct from the adapter option named agent (the whole descriptor). */
  agent?: string;
  name: string;
  model?: string;
  effort?: string;
}

export interface AdapterCommandOptions {
  prompt: string;
  cwd: string;
  addDirs: string[];
  permissions?: Permission[];
  timeoutMs?: number;
  artifactOnly?: boolean;
  agent?: Partial<Agent>;
}

export interface AdapterCommand {
  command: string;
  args: string[];
  /**
   * Optional stdin for the command. Built-in adapters use it to carry prompts
   * off the argument vector, avoiding Windows command-shim parsing.
   */
  input?: string;
  [key: string]: unknown;
}

export interface Adapter {
  agentSupport?: 'native' | 'delegate' | 'inline';
  delegatePrompt?: (prompt: string, agent: string) => string;
  name?: string;
  efforts?: string[];
  command(options: AdapterCommandOptions): AdapterCommand;
  version?: (options?: { agent?: Engine; cwd?: string }) => Promise<string | undefined>;
  /** Usage an engine reports outside its stdout stream; `stderr` is the tail of the run's stderr. */
  usage?: (output?: { stderr?: string }) => Usage | undefined;
  createRenderer?: () => Renderer;
  /**
   * The agent cannot commit in a linked worktree (Codex's Windows sandbox
   * denies writes to the worktree's git dir), so the runner commits a
   * successful commit-producing phase's dirty tree on its behalf. Other
   * engines that leave changes uncommitted still stall.
   */
  runnerCommits?: boolean;
}

export interface Renderer {
  agentInvoked?: (agent: string) => boolean | undefined;
  write(text: string): string;
  end(): string;
  usage?: () => Usage | undefined;
  /** Remaining account quota the engine reported during the run. */
  quota?: () => Quota | null;
  /** Condensed final result event of a failed engine run (see `src/failure.mjs`). */
  failure?: () => Record<string, unknown> | null;
}

export interface Engine extends Agent {
  /**
   * Engines tried in order when an attempt fails on a usage quota or a model
   * or provider outage. Each inherits omitted fields like any phase entry.
   */
  fallbacks?: Engine[];
}

/** A normalized phase entry can inherit any omitted fields from its base. */
export type EngineEntry = string | Partial<Engine>;

type EngineFields = Partial<Omit<Engine, 'fallbacks'>>;

/**
 * A phase entry as written in a config file. A list reads as the primary
 * engine followed by its fallbacks; config normalization turns it into
 * an EngineEntry with `fallbacks`.
 */
export type EngineEntryInput =
  | string
  | (EngineFields & { fallbacks?: Array<string | EngineFields> })
  | [string | EngineFields, ...Array<string | EngineFields>];

export interface Budget {
  tokens?: number;
  usd?: number;
  wallClockMs?: number;
}

export interface JudgeConfig {
  name?: string;
  kind: 'systemone' | 'command';
  baseUrl?: string;
  command?: string[];
  apiKeyEnv?: string;
  judge?: (request: JudgeRequest) => Promise<unknown> | unknown;
  onRepeat?: 'stall' | 'continue';
  minProbability?: number;
  timeoutMs?: number;
}

export interface JudgeRequest {
  version?: number;
  phase: string;
  round: number;
  previous: Finding[];
  current: Finding[];
  response: string | null;
}
export interface JudgeDecision {
  repeated: boolean;
  matches: Array<Record<string, unknown>>;
  unmatched: Array<string | number>;
  durationMs: number;
  judge: Record<string, unknown>;
}

export interface ReviewRouting {
  maxFiles: number;
  maxChangedLines: number;
  sensitivePaths: string[];
  lowReviewers: number;
  highReviewers: number;
  aggregation: 'unanimous';
}

export interface EvidenceScenario {
  description: string;
  command: NormalizedCommand;
}

export interface EvidenceConfig {
  dir: string | null;
  resources: Record<string, string>;
  timeoutMs: number;
  scenarios: Record<string, EvidenceScenario>;
}

export type EvidenceOutcome = 'passed' | 'failed' | 'blocked' | 'skipped';

export interface EvidenceSummary {
  scenario: string;
  startedAt: string;
  finishedAt: string;
  commit: string;
  dirty: false;
  outcome: EvidenceOutcome;
  checks: Array<{ name: string; outcome: EvidenceOutcome; detail?: string }>;
  schemaVersion?: 1;
  artifacts?: string[];
  [key: string]: unknown;
}

export interface EvidencePlan {
  selected: Array<{ name: string; reason: string }>;
  skipped: Array<{ name: string; reason: string }>;
  reason?: string;
}

export interface EvidenceReceipt {
  scenario: string;
  outcome: EvidenceOutcome | 'invalid';
  valid: boolean;
  problems: string[];
  summaryPath: string | null;
  summaryPaths?: string[];
  durationMs: number;
}

export interface EvidenceResult {
  plan: EvidencePlan | null;
  receipts: EvidenceReceipt[];
  committed: boolean;
  dir: string | null;
  outcome: 'passed' | 'none-selected' | 'attention' | 'skipped';
  reason?: string;
  replacesSha?: string;
}

export interface DecisionHookConfig {
  enabled: true;
  spool: string;
  bin: string;
  timeoutMs: number;
  repo?: string;
}

export interface Config {
  baseBranch: string;
  branchPrefix: string;
  remote: string | null;
  adapters: Record<string, Adapter>;
  decisionHook?: DecisionHookConfig | null;
  judge: JudgeConfig | null;
  judges: Record<string, JudgeConfig>;
  engines: Record<string, EngineEntry> & { default: Engine };
  phases: Array<string | Partial<PhaseDescriptor>>;
  resolvedPhases: PhaseDescriptor[];
  reviewRouting: ReviewRouting | null;
  publish: { backend?: string | object; draft?: boolean };
  gate: CommandEntry[];
  evidence: EvidenceConfig | null;
  setup: CommandEntry[];
  shell: string | null;
  maxRounds: number;
  timeoutMs: number;
  budget: Budget;
  worktrees: boolean;
  worktreeRoot: string | null;
  promptDir: string;
  preset: string | null;
  runsDir: string;
  hermetic: HermeticConfig;
  quiet: boolean;
  heartbeatMinutes: number;
}

export interface Finding {
  issue?: string;
  summary?: string;
  file?: string;
  line?: number;
  [key: string]: any;
}

export interface Verdict {
  verdict: 'APPROVED' | 'CHANGES_REQUESTED';
  blocking: Finding[];
  nits: Finding[];
  summary: string;
}

/** An account's remaining-quota report, as far as an engine exposes one. */
export interface Quota {
  windows: Array<{ name: string; usedPercent: number; resetsAt: string | null }>;
}

export interface Usage {
  tokens?: number;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  [key: string]: unknown;
}

export interface ManifestEntry {
  engineInvoked?: boolean;
  agentStatus?: 'native' | 'confirmed' | 'unconfirmed' | 'inline' | 'unresolved' | 'unsupported';
  agentSource?: { path: string; hash: string };
  phase: string;
  status?: 'completed' | 'failed' | 'skipped' | 'stalled';
  startedAt?: string;
  completedAt?: string;
  inputSha?: string;
  outputSha?: string;
  approvedSha?: string;
  /** Why the run stalled on this attempt, set when `status` is `stalled`. */
  stallReason?: string;
  /** Set on an attempt that hit a usage limit and handed the phase to a fallback engine. */
  fallback?: { name: string; model?: string; effort?: string; agent?: string };
  evidence?: EvidenceResult;
  runnerCommit?: {
    message: string;
    sha: string;
  };
  usage?: Usage;
  promptInput?: {
    agentPrefix?: string;
    wrappedPrompt?: string;
    template?: string;
    templateBody?: string;
    variables?: Record<string, unknown>;
    operatorNote?: string | null;
  };
  [key: string]: unknown;
}

export interface RunData {
  schemaVersion: number;
  runId: string;
  completed: string[];
  rounds: Record<string, number>;
  reviewedShas: Record<string, string>;
  phaseBaselines?: Record<string, string>;
  currentPhase?: string | null;
  phaseStartedAt?: string | null;
  worktreeCreated?: boolean;
  phases?: Record<string, Record<string, any>>;
  pendingRepairs?: Record<string, any>;
  [key: string]: any;
}

export interface RunState {
  dir: string;
  data: RunData;
  readOnly: boolean;
  manifest: { entries: ManifestEntry[] };
  manifestMetadata: Record<string, any>;
  hasSnapshot(): Promise<boolean>;
  saveSnapshot(snapshot: Record<string, unknown>): Promise<void>;
  logPath(name: string): string;
  verdictPath(round: number): string;
  isComplete(name: string): boolean;
  enterPhase(name: string): Promise<void>;
  markComplete(name: string, details?: Record<string, unknown>): Promise<void>;
  baselineFor(name: string, compute: () => Promise<string>): Promise<string>;
  clearBaseline(name: string): Promise<void>;
  record(patch: Record<string, unknown>): Promise<void>;
  saveManifest(manifest: Record<string, unknown>): Promise<void>;
}

export interface Summary {
  phases: Array<Record<string, unknown>>;
  stalled?: { phase: string; reason: string; [key: string]: any } | null;
  branch?: string;
  baseBranch?: string;
  remote?: string;
  worktree?: string;
  runDir?: string;
  task?: string;
  taskFile?: string | null;
  prUrl?: string | null;
  pullRequest?: Record<string, unknown> | null;
}

export interface OperationalOutput {
  log(...data: any[]): void;
  error?: (...data: any[]) => void;
}

export interface OperationalResult {
  timeline?: Array<Record<string, any>>;
  [key: string]: any;
}

export interface Operations {
  budgetStatus(ctx: unknown): any;
  markBudgetExhaustedComplete(
    state: RunState,
    phase: PhaseDescriptor,
    details?: Record<string, unknown>,
  ): Promise<void>;
  manifestEntry(phase: PhaseDescriptor, ctx: unknown, values?: Partial<ManifestEntry>): ManifestEntry;
  markStalledManifest(ctx: unknown, phase: PhaseDescriptor, result: unknown, startIndex: number): Promise<void>;
  recordBudgetStall(ctx: unknown, phase: PhaseDescriptor, budget: unknown): Promise<Summary['stalled']>;
  recordManifest(ctx: unknown, entry: ManifestEntry): Promise<void>;
  runAgent(phase: AgentPhase, ctx: unknown, variables: Record<string, unknown>): Promise<any>;
  runGate(phase: GatePhase, ctx: unknown): Promise<any>;
  runEvidence(
    phase: EvidencePhase,
    ctx: unknown,
    variables: Record<string, unknown>,
    options: {
      disabled: boolean;
      rerun: boolean;
    },
  ): Promise<{ stalled?: string }>;
  runPublish(phase: PublishPhase, ctx: unknown, values: any): Promise<any>;
  withRetries(phase: PhaseDescriptor, operation: () => Promise<any>, options?: Record<string, unknown>): Promise<any>;
}

declare global {
  interface Error {
    code?: string | number;
    command?: unknown;
    stdout?: string;
    stderr?: string;
    output?: string;
    signal?: string | null;
    timedOut?: boolean;
  }
}

declare module 'node:events' {
  interface EventEmitter {
    pid?: number;
    stdout?: any;
    stderr?: any;
    stdin?: any;
    directlyKilled?: boolean;
    kill?: (...args: any[]) => any;
  }
}

declare module 'node:stream' {
  interface Readable {
    isTTY?: boolean;
  }
  interface PassThrough {
    isTTY?: boolean;
  }
}
