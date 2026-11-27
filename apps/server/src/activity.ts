/**
 * App-server activity wrappers.
 *
 * The activity log and the undo engine now live in `@morrow/domain`. Existing
 * routes use these names; the package itself never imports the global DB.
 */
export {
  ActivityError,
  activityToJson,
  getActivity,
  listActivity,
  parseActivityJson,
  pruneActivity,
  recordActivity,
  undoActivity,
  writeActivityTx,
} from "@morrow/domain";
export type {
  ActivityDb,
  ActivityDbStatement,
  ActivityRow,
  ListActivityOptions,
  ListActivityResult,
  RecordActivityInput,
  UndoOptions,
  UndoResult,
} from "@morrow/domain";
