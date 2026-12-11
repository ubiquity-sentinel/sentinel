/** Persist intake as one CAS batch, including the reopened-cold issue race. */
import type { RepairStateSnapshotV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { COLD_REPAIR_COLLISION } from "../state/state-repair-tier.ts";
import type { RepairTierStore } from "../state/state-repair-tier-store.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { persistTransition } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { createStepLog } from "./step-line.ts";

export async function persistIntakeBatch(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  { newWork, newSummaries, updatedWork }: {
    newWork: readonly WorkRecordV1[];
    newSummaries: ReadonlyMap<
      string,
      RepairStateSnapshotV1["incidents"][number]
    >;
    updatedWork: ReadonlyMap<string, WorkRecordV1>;
  },
): Promise<{ result: StepResultV1; changed: boolean }> {
  const persistIntake = (work: readonly WorkRecordV1[]) =>
    persistTransition(
      deps,
      context,
      (draft) => {
        for (const summary of newSummaries.values()) {
          const index = draft.incidents.findIndex(
            (incident) => incident.id === summary.id,
          );
          if (index === -1) draft.incidents.push(summary);
          else draft.incidents[index] = summary;
        }
        for (const row of work) {
          if (!draft.work.some((record) => record.id === row.id)) {
            draft.work.push(row);
          }
        }
        for (const [id, work] of updatedWork) {
          const index = draft.work.findIndex((record) => record.id === id);
          if (index !== -1) draft.work[index] = work;
        }
      },
    );
  const result = await persistIntake(newWork);
  const first = { result, changed: newWork.length > 0 || updatedWork.size > 0 };
  if (
    result.kind !== "state_error" || result.detail !== COLD_REPAIR_COLLISION
  ) return first;
  // This deterministic refusal precedes the commit. Only on this path read
  // the cold tier, matching the attempted write's head before retrying.
  const store:
    & RepairCycleDepsV1["state"]
    & Partial<Pick<RepairTierStore, "readRepairTiered">> = deps.state;
  if (!store.readRepairTiered) return first;
  const ledger = await store.readRepairTiered();
  if (
    !ledger.ok || ledger.value.status !== "found" ||
    ledger.value.head !== context.head
  ) return first;
  const cold = new Map(ledger.value.view.cold.work.map((row) => [row.id, row]));
  const log = createStepLog();
  const remaining = newWork.filter((row) => {
    const old = cold.get(row.id);
    if (
      row.source.kind !== "issue" || old?.source.kind !== "issue" ||
      old.source.id !== row.source.id ||
      !sameRepositoryIdentity(row.repository, old.repository)
    ) return true;
    log(old, "deferred", 0, undefined, "cold_repair_record");
    return false;
  });
  if (remaining.length === newWork.length) return first;
  if (!remaining.length && !newSummaries.size && !updatedWork.size) {
    return { result: { kind: "progress" }, changed: false };
  }
  return {
    result: await persistIntake(remaining),
    changed: remaining.length > 0 || updatedWork.size > 0,
  };
}
