import { parse } from "@std/yaml";
import { expressionBodies } from "../../ops/backup-ci-expressions.ts";
import {
  BACKUP_CI_MAX_WORKFLOW_NODES,
  BACKUP_CI_RUNS_ON,
  BACKUP_CI_WORKFLOW_PATH_RE,
} from "../../ops/backup-ci-workflow-map.ts";
import { BACKUP_CI_MAX_FILE_BYTES } from "../contracts/backup-ci.ts";

export type PrivateGateWorkflowSafetyV1 =
  | { ok: true; expectedJobs: readonly string[] }
  | {
    ok: false;
    reason:
      | "gate_workflow_unreadable"
      | "gate_workflow_trigger"
      | "gate_workflow_privilege"
      | "gate_workflow_jobs";
  };

type Mapping = Record<string, unknown>;
type WorkflowFile = { path: string; bytes: Uint8Array };

const PINNED_ACTION =
  /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)*@[0-9a-f]{40}$/i;
const CHECKOUT = /^actions\/checkout@[0-9a-f]{40}$/i;
const CHECKOUT_INPUTS = new Set([
  "clean",
  "fetch-depth",
  "filter",
  "persist-credentials",
  "show-progress",
]);
const INERT_EVENTS = new Set([
  "pull_request",
  "schedule",
  "workflow_call",
  "workflow_dispatch",
]);

function mapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * GitHub workflows can share path filters with YAML aliases. Use the same core
 * schema and bounds as backup CI, allowing acyclic shared nodes. Walk each
 * anchored object once, without expanding it at every alias.
 */
function parseWorkflow(file: WorkflowFile): Mapping | null {
  if (
    !BACKUP_CI_WORKFLOW_PATH_RE.test(file.path) ||
    file.bytes.length > BACKUP_CI_MAX_FILE_BYTES
  ) return null;
  let value: unknown;
  try {
    value = parse(
      new TextDecoder("utf-8", { fatal: true }).decode(file.bytes),
      {
        schema: "core",
      },
    );
  } catch {
    return null;
  }
  if (!mapping(value)) return null;
  const pending: { value: unknown; leave?: true }[] = [{ value }];
  const active = new Set<object>();
  const visited = new Set<object>();
  let nodes = 0;
  while (pending.length > 0) {
    const node = pending.pop()!;
    const item = node.value;
    if (typeof item === "object" && item !== null) {
      if (node.leave) {
        active.delete(item);
        visited.add(item);
        continue;
      }
      if (active.has(item)) return null;
      if (visited.has(item)) continue;
      active.add(item);
      pending.push({ value: item, leave: true });
      for (const child of Object.values(item)) pending.push({ value: child });
    }
    if (++nodes > BACKUP_CI_MAX_WORKFLOW_NODES) return null;
  }
  return value;
}

function events(value: unknown): Map<string, unknown> | null {
  if (typeof value === "string") return new Map([[value, null]]);
  if (mapping(value)) return new Map(Object.entries(value));
  if (
    Array.isArray(value) && value.every((event) => typeof event === "string")
  ) {
    if (new Set(value).size !== value.length) return null;
    return new Map(value.map((event) => [event, null]));
  }
  return null;
}

/** A positive literal branch allowlist (or a tag-only push) excludes this ref. */
function inertPush(value: unknown, branchNamespace: string): boolean {
  if (!mapping(value)) return false;
  if (Object.hasOwn(value, "branches-ignore")) return false;
  if (!Object.hasOwn(value, "branches")) {
    return Object.hasOwn(value, "tags") || Object.hasOwn(value, "tags-ignore");
  }
  const branches = value.branches;
  return Array.isArray(branches) && branches.length > 0 &&
    branches.every((name) =>
      typeof name === "string" && /^[A-Za-z0-9._/-]+$/.test(name) &&
      !name.startsWith(branchNamespace)
    );
}

function safeTriggers(
  workflow: Mapping,
  branchNamespace: string,
): Map<string, unknown> | null {
  const triggers = events(workflow.on);
  return triggers !== null && triggers.size > 0 &&
      [...triggers].every(([event, value]) =>
        event === "push"
          ? inertPush(value, branchNamespace)
          : INERT_EVENTS.has(event)
      )
    ? triggers
    : null;
}

/** The default ref can also define triggers such as create or workflow_run. */
export function privateGateDefaultTriggersV1(
  files: readonly WorkflowFile[],
  workflowPath: string,
  branchNamespace: string,
  defaultBranch: string,
): boolean {
  let registered = false;
  for (const file of files) {
    const workflow = parseWorkflow(file);
    const triggers = workflow === null
      ? null
      : safeTriggers(workflow, branchNamespace);
    if (triggers === null || triggers.has("schedule")) return false;
    const push = triggers.get("push");
    if (
      mapping(push) && Array.isArray(push.branches) &&
      push.branches.includes(defaultBranch)
    ) return false;
    if (file.path === workflowPath) {
      registered = triggers.has("workflow_dispatch") &&
        allowsDispatch(triggers.get("workflow_dispatch"));
    }
  }
  return registered;
}

function allowsDispatch(value: unknown): boolean {
  if (value === null) return true;
  if (!mapping(value)) return false;
  if (Object.keys(value).length === 0) return true;
  return Object.keys(value).length === 1 && mapping(value.inputs) &&
    Object.values(value.inputs).every((input) =>
      mapping(input) &&
      (input.required !== true || Object.hasOwn(input, "default"))
    );
}

function readOnly(permissions: unknown): boolean {
  return permissions === "read-all" || (mapping(permissions) &&
    Object.values(permissions).every((v) => v === "read" || v === "none"));
}

function refersToSecrets(workflow: Mapping): boolean {
  const seen = new Set<object>();
  const pending = [workflow];
  while (pending.length > 0) {
    const obj = pending.pop()!;
    if (seen.has(obj)) continue;
    seen.add(obj);
    for (const [key, value] of Object.entries(obj)) {
      if (key.toLowerCase() === "secrets") return true;
      if (typeof value === "string") {
        const expressions = expressionBodies(value);
        if (
          expressions === null || expressions.some((v) =>
            /\bsecrets\b/i.test(v)
          ) ||
          (key === "if" && /\bsecrets\b/i.test(value))
        ) return true;
      } else if (typeof value === "object" && value !== null) {
        pending.push(value as Mapping);
      }
    }
  }
  return false;
}

function safeJob(job: unknown): job is Mapping {
  return mapping(job) && !Object.hasOwn(job, "uses") &&
    !Object.hasOwn(job, "environment") &&
    (!Object.hasOwn(job, "permissions") || readOnly(job.permissions));
}

/** Checkout the dispatched repository and commit using the built-in read token. */
function safeCheckout(step: Mapping): boolean {
  return mapping(step.with) && step.with["persist-credentials"] === false &&
    Object.keys(step.with).every((k) => CHECKOUT_INPUTS.has(k)) &&
    !Object.hasOwn(step, "if") && !Object.hasOwn(step, "continue-on-error");
}

function safeDispatchJob(job: Mapping): boolean {
  if (
    !BACKUP_CI_RUNS_ON.some((runner) => runner === job["runs-on"]) ||
    Object.hasOwn(job, "continue-on-error") || !Array.isArray(job.steps)
  ) return false;
  const [first] = job.steps;
  if (
    !mapping(first) || typeof first.uses !== "string" ||
    !CHECKOUT.test(first.uses)
  ) {
    return false;
  }
  return job.steps.every((step) =>
    mapping(step) && (!Object.hasOwn(step, "uses") ||
      (typeof step.uses === "string" && PINNED_ACTION.test(step.uses) &&
        (!CHECKOUT.test(step.uses) || safeCheckout(step))))
  );
}

function expectedDispatchJobs(
  jobs: [string, Mapping][],
  asserted: readonly string[] | undefined,
): readonly string[] | null {
  const names = jobs.map(([key, job]) => job.name ?? key);
  const derivable = !jobs.some(([, job]) =>
    mapping(job.strategy) &&
    Object.hasOwn(job.strategy, "matrix")
  ) &&
    names.every((name) => typeof name === "string" && !name.includes("${{")) &&
    new Set(names).size === names.length;
  const expected = asserted ?? (derivable ? names as string[] : []);
  if (
    expected.length === 0 || new Set(expected).size !== expected.length ||
    expected.some((name) => name.length === 0 || name.trim() !== name) ||
    (derivable && (names.length !== expected.length ||
      !expected.every((name) => names.includes(name))))
  ) return null;
  return [...expected].sort();
}

/**
 * Preflight the exact bytes on the staged branch. Do not interpret a target's
 * PR selector or grant dispatch coverage here. That assertion belongs to the
 * enrollment and is tied to the selected workflow's Git blob.
 */
export function privateGateWorkflowSafetyV1(
  files: readonly WorkflowFile[],
  workflowPath: string,
  branchNamespace: string,
  expectedJobs?: readonly string[],
): PrivateGateWorkflowSafetyV1 {
  let selected: readonly string[] | null = null;
  for (const file of files) {
    const workflow = parseWorkflow(file);
    if (workflow === null) {
      return { ok: false, reason: "gate_workflow_unreadable" };
    }
    const triggers = safeTriggers(workflow, branchNamespace);
    if (triggers === null) {
      return { ok: false, reason: "gate_workflow_trigger" };
    }
    if (file.path !== workflowPath) continue;
    if (
      !readOnly(workflow.permissions) || refersToSecrets(workflow) ||
      !mapping(workflow.jobs) ||
      !Object.values(workflow.jobs).every(safeJob)
    ) return { ok: false, reason: "gate_workflow_privilege" };
    if (
      !triggers.has("workflow_dispatch") ||
      !allowsDispatch(triggers.get("workflow_dispatch"))
    ) {
      return { ok: false, reason: "gate_workflow_trigger" };
    }
    const jobs = Object.entries(workflow.jobs) as [string, Mapping][];
    if (!jobs.every(([, job]) => safeDispatchJob(job))) {
      return { ok: false, reason: "gate_workflow_privilege" };
    }
    selected = expectedDispatchJobs(jobs, expectedJobs);
    if (selected === null) return { ok: false, reason: "gate_workflow_jobs" };
  }
  return selected === null
    ? { ok: false, reason: "gate_workflow_unreadable" }
    : { ok: true, expectedJobs: selected };
}
