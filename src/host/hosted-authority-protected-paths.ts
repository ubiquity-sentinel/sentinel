/** Private gate authority paths that only Sentinel's own owner may land. */
const PRIVATE_GATE_OWNER_LANDING_PATHS: readonly string[] = Object.freeze([
  "ops/hosted-autonomy-private-gate-train.ts",
  "ops/hosted-autonomy-private-gate.ts",
  "ops/private-gate-minutes-finalize-host.ts",
  "ops/private-gate-minutes-finalize.ts",
  "ops/private-gate-minutes-main.ts",
  "ops/private-gate-minutes.ts",
  "ops/private-gate-token.ts",
  "src/contracts/private-gate-enrollment.ts",
  "src/contracts/private-gate.ts",
  "src/github/port-merge-private-gate.ts",
  "src/github/private-gate-comment.ts",
  "src/github/private-gate-native.ts",
  "src/github/private-gate-read.ts",
  "src/github/private-gate-rest.ts",
  "src/github/private-gate-verification.ts",
  "src/host/private-gate-candidate-lane.ts",
  "src/host/private-gate-controller-comment.ts",
  "src/host/private-gate-controller.ts",
  "src/host/private-gate-generations.ts",
  "src/host/private-gate-git-objects.ts",
  "src/host/private-gate-git-workflows.ts",
  "src/host/private-gate-git.ts",
  "src/host/private-gate-host.ts",
  "src/host/private-gate-observation.ts",
  "src/host/private-gate-settlement.ts",
  "src/host/private-gate-token.ts",
  "src/repair/private-gate-delivery-queue.ts",
  "src/repair/private-gate-delivery.ts",
  "src/repair/private-gate-landing.ts",
  "src/repair/private-gate-target-checks.ts",
  "src/state/private-gate-candidate-index.ts",
  "src/state/private-gate-landing.ts",
  "src/state/private-gate-send-transition.ts",
  "src/state/private-gate-store.ts",
]);

/** Add the exact gate authority paths to Sentinel's own protection policy. */
export function withPrivateGateOwnerLandingPaths(
  paths: readonly string[],
): string[] {
  return [
    ...paths,
    ...PRIVATE_GATE_OWNER_LANDING_PATHS.filter((path) => !paths.includes(path)),
  ];
}

/**
 * Host-owned authority source; model candidates may not rewrite these boundaries.
 *
 * Owner directive 2026-10-30: keep only the files that mint or select
 * credentials, dispatch with write tokens, evaluate the merge gate, or promote.
 * Review parsing, queue plumbing, retention, notification and base-review files
 * are ordinary candidate work.
 */
export const HOSTED_AUTHORITY_PROTECTED_PATHS: readonly string[] = Object
  .freeze([
    "src/host/hosted-authority-protected-paths.ts",
    // Trusted controller placement: a candidate must never retarget the
    // controller repository, branches or workflows.
    "src/contracts/hosted-controller-deployment.ts",
    // The operator lane's workflow entrypoints are covered by the local
    // workflows prefix below. Its request directories can start a job or a
    // cleanup when merged into development. The exact source paths control
    // request admission, token-bearing steps, review decisions and writes.
    "jobs/inbox/",
    "jobs/cleanup/",
    "ops/agent-jobs-admission.ts",
    "ops/agent-jobs-app-access.ts",
    "ops/agent-jobs-base-stage.ts",
    "ops/agent-jobs-cell.ts",
    "ops/agent-jobs-cleanup.ts",
    "ops/agent-jobs-correct.ts",
    "ops/agent-jobs-git.ts",
    "ops/agent-jobs-intake.ts",
    "ops/agent-jobs-launcher.ts",
    "ops/agent-jobs-minutes.ts",
    "ops/private-actions-rates.json",
    "ops/agent-jobs-native-review.ts",
    "ops/agent-jobs-plan.ts",
    "ops/agent-jobs-prepare.ts",
    "ops/agent-jobs-progress.mjs",
    "ops/agent-jobs-publish-github.ts",
    "ops/agent-jobs-publish.ts",
    "ops/agent-jobs-review-contract.ts",
    "ops/agent-jobs-review-git.ts",
    "ops/agent-jobs-review.ts",
    "ops/agent-jobs-trace-proxy.ts",
    "ops/private-actions-minutes.sh",
    // Private gate enrollment and credential binding, cross-repository Git
    // and Actions writes, and the evidence that authorizes enrolled delivery.
    ...PRIVATE_GATE_OWNER_LANDING_PATHS,
    "src/repair/review-disposition.ts",
    "src/repair/review-feedback.ts",
    // Token-bearing scheduled entrypoint (`supervisor-dispatch.yml` runs the
    // default branch every five minutes with `actions: write` and
    // `contents: write`) and the pre-merge CI dispatch on the target token.
    "src/host/supervisor-dispatch.ts",
    // Its fast-failure backoff: whether the supervisor is dispatched now, and
    // the dispatcher's own successor dispatch on the same token.
    "src/host/supervisor-dispatch-backoff.ts",
    "src/host/actions-premerge-ci.ts",
    // Native-token auto-follow: the launcher SHA choice, the exact-head CI and
    // ancestry proof, the `actions: write` dispatch that advances
    // `sentinel-supervisor`, the API bearer token and `updateRefs` mutation,
    // the installed/failed revision state and the adapter that reads
    // `GITHUB_TOKEN` and writes the dispatch outputs.
    "src/host/hosted-runtime-follow.ts",
    "src/host/hosted-runtime-follow-ci.ts",
    "src/host/hosted-runtime-follow-dispatch.ts",
    "src/host/hosted-runtime-follow-api.ts",
    "src/host/hosted-runtime-follow-state.ts",
    "src/host/hosted-runtime-follow-main.ts",
    ".github/actions/hosted-runtime-control/",
    // Expected-head merge gate: effective protections, their evaluation, the
    // merge itself and the CI dependencies that decide a green conclusion.
    "src/github/port-evidence.ts",
    "src/github/port-merge-policy.ts",
    "src/github/port-merge.ts",
    "src/repair/loop-checks.ts",
    "src/repair/merge-gate-checks.ts",
    "src/repair/ci-rejection.ts",
    // The policy half split out of that CI verdict dependency: editing
    // it alone must not weaken the exact-head check verdict.
    "src/repair/ci-correction-policy.ts",
    // Owner-landing merge refusal: the protected-touch classification, the
    // publication protected set and the delivery that never merges a
    // protected change. A candidate weakening them could auto-merge itself.
    "src/repair/owner-landing.ts",
    "src/repair/loop-owner-landing.ts",
    // The 2026-11-17 safeguards: each decision, the inputs its verdict
    // depends on, and every executor that applies it whatever its caller
    // does. Issue admission (owner and App only) and the workflow-trust
    // decision with what they read (the App identity and base-repair shape,
    // the author id parse); the push backstop, the push executor that runs
    // it on the local tree diff and the candidate preserver that runs it on
    // every hosted model candidate; the CI integrity rule; the merge
    // executors' content gate and the native self merge; the launcher's file
    // gates and the train that calls them. The repair loop files that call
    // these, and the target policy lists (2026-10-30), stay ordinary work:
    // no one of them is the only barrier to a push or a merge.
    "src/repair/issue-admission.ts",
    "src/repair/workflow-trust.ts",
    // 2026-11-18 ("no private repos"): the one predicate that decides which
    // target repositories Sentinel works, and how GitHub's answer is read;
    // the launcher's gate that applies it to every maintenance pass, and the
    // launcher surface's repository read that answers it.
    "src/repair/target-visibility.ts",
    "ops/hosted-autonomy-private-targets.ts",
    "ops/hosted-autonomy-github-repository.ts",
    "src/repair/base-repair.ts",
    "src/github/wire.ts",
    "src/github/wire-issue-author.ts",
    "src/repair/push-guard.ts",
    "src/github/push-content-guard.ts",
    "src/github/port-publication.ts",
    "src/github/git-executor.ts",
    "src/host/actions-candidates-preserve.ts",
    "src/repair/ci-success-rule.ts",
    // 2026-11-18: the small modules that define the rules' remaining inputs
    // (the capability notice's trust markers, the CI rule's merged-head
    // listing and the change-set reader). The large files that call them
    // (`target-capability.ts`, `client-reads.ts`, `port-base.ts`) and the
    // admission callers in the repair loop stay ordinary: the merge executor
    // (`port-merge.ts`) re-checks admission on its own issue read.
    "src/repair/trust-markers.ts",
    "src/github/merged-pull-heads.ts",
    "src/github/changed-paths-read.ts",
    // The launcher admission gate's author parse (the gate itself lives in
    // the owner-merged `ops/hosted-autonomy-pull-file-gates.ts`).
    "ops/hosted-autonomy-issue-facts.ts",
    "src/github/merge-content-gate.ts",
    "src/github/port-self-merge.ts",
    "ops/hosted-autonomy-pull-file-gates.ts",
    "ops/hosted-autonomy-train-members.ts",
    // Per-run credential selection and per-target token binding: the mint
    // action, self-versus-target token selection, grant parsing, target cycle
    // selection, the host composition that chooses the write tokens and
    // admits model starts, the App-principal capture and the hosted admission
    // predicate they trust.
    "src/host/hosted-app-credentials.ts",
    ".github/actions/sentinel-app-token/",
    "src/host/actions-target-bindings.ts",
    "src/host/hosted-app-grant.ts",
    "src/host/actions-target-cycles.ts",
    "src/host/actions-repair-host.ts",
    // Which committed targets the run's minted token covers (the tolerant
    // mint's dropped names are excluded before any read).
    "src/host/target-token-scope.ts",
    // Its per-target mirror preparation: which remote each foreign mirror is
    // seeded and fetched from with the selected write credential.
    "src/host/actions-target-preparation.ts",
    "src/host/actions-supervisor-host.ts",
    "src/host/hosted-app-principal.ts",
    "src/contracts/hosted-supervisor-verification.ts",
  ]);

/**
 * The Sentinel template's remaining authority entries, protected after the
 * hosted set (`createLocalRepositoryConfig`).
 */
export const LOCAL_AUTHORITY_PROTECTED_PATHS: readonly string[] = Object
  .freeze([
    // Sentinel's own workflows: on this repository a `.github/` change is
    // never published (a pushed workflow would run with Sentinel's secrets
    // and a writable token before the owner saw it; `owner-landing.ts`). On
    // a target, a workflow change publishes only on a trusted source and
    // merges only under the CI integrity rule (2026-11-17).
    ".github/workflows/",
    // The unchanged `touchesProtected` predicate itself: a candidate edit
    // could make the whole boundary return false after merge.
    "src/repair/loop-records.ts",
    // This file decides the protected set itself.
    "src/host/local-config.ts",
    // The trusted supervisor's exact-revision promotion boundary: the
    // pointer writer (`active-runtime.json`, compare-and-set under the
    // supervisor lock), the callers that decide promotion and the receipt
    // parser they rely on.
    "src/host/local-release.ts",
    "src/host/local-supervisor-release.ts",
    "src/host/actions-supervisor-installation.ts",
    "src/host/local-supervisor.ts",
    "src/host/actions-supervisor-source.ts",
    "src/host/actions-supervisor-controller.ts",
    "src/host/actions-supervisor-install-api.ts",
    "src/contracts/local-release.ts",
  ]);

/**
 * Sentinel's own authority: the configured protected paths that use
 * owner landing, including the workflows held before publication.
 */
export const SENTINEL_AUTHORITY_PATHS: readonly string[] = Object.freeze([
  ...HOSTED_AUTHORITY_PROTECTED_PATHS,
  ...LOCAL_AUTHORITY_PROTECTED_PATHS,
]);

/** Configured paths shared by the local template, its model and derived targets. */
export const SENTINEL_CONFIGURED_PROTECTED_PATHS: readonly string[] = Object
  .freeze(
    SENTINEL_AUTHORITY_PATHS.filter((path) =>
      !PRIVATE_GATE_OWNER_LANDING_PATHS.includes(path)
    ),
  );
